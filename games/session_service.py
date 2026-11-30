import uuid
from datetime import timedelta
from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.db import transaction, IntegrityError
from django.utils import timezone
from accounts.models import Conversation
from .models import GameSession, GameMove
from .config import GAME_TYPES, INVITATION_EXPIRY_SECONDS
from .rules import initialize_game_state, apply_move, GameRuleError
from .rewards import award_game_rewards
from .serializers import GameSessionSerializer

VALID_GAME_TYPES = {k for k, _ in GAME_TYPES}


class SessionError(Exception):
    def __init__(self, message, status_code=400):
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def _serialize_for_both(session):
    return {
        str(session.initiator_id): GameSessionSerializer(session, context={'viewer_id': session.initiator_id}).data,
        str(session.opponent_id): GameSessionSerializer(session, context={'viewer_id': session.opponent_id}).data,
    }


def build_game_room_payload(event_type, session, rewards_map=None, rematch_session=None, per_user=None):
    per_user = per_user or _serialize_for_both(session)
    payload = {
        'type': 'game_room_update',
        'event': event_type,
        'per_user_sessions': per_user,
        'rewards_map': {str(k): v for k, v in (rewards_map or {}).items()},
    }
    if rematch_session is not None:
        payload['rematch_sessions'] = _serialize_for_both(rematch_session)
    return payload


def build_chat_game_payloads(event_type, session, extra=None, per_user=None):
    per_user = per_user or _serialize_for_both(session)
    out = []
    for uid in (session.initiator_id, session.opponent_id):
        payload = {
            'type': 'broadcast_game_event',
            'event': event_type,
            'session': per_user[str(uid)],
        }
        if extra and uid in extra:
            payload.update(extra[uid])
        out.append((f"user_{uid}", payload))
    return out


def broadcast_chat_game_event(event_type, session, extra=None, per_user=None):
    channel_layer = get_channel_layer()
    if not channel_layer:
        return
    for group_name, payload in build_chat_game_payloads(event_type, session, extra=extra, per_user=per_user):
        async_to_sync(channel_layer.group_send)(group_name, payload)


def broadcast_game_room_event(event_type, session, rewards_map=None, rematch_session=None, per_user=None):
    channel_layer = get_channel_layer()
    if not channel_layer:
        return
    async_to_sync(channel_layer.group_send)(
        f"game_{session.id}",
        build_game_room_payload(
            event_type,
            session,
            rewards_map=rewards_map,
            rematch_session=rematch_session,
            per_user=per_user,
        ),
    )


def expire_stale_sessions(conversation_id=None):
    now = timezone.now()
    qs = GameSession.objects.filter(
        status=GameSession.STATUS_PENDING,
        expires_at__lte=now,
    )
    if conversation_id is not None:
        qs = qs.filter(conversation_id=conversation_id)
    expired = list(qs.select_related('initiator__profile', 'opponent__profile'))
    if not expired:
        return []
    ids = [s.id for s in expired]
    GameSession.objects.filter(id__in=ids, status=GameSession.STATUS_PENDING).update(
        status=GameSession.STATUS_EXPIRED,
        updated_at=now,
    )
    for s in expired:
        s.status = GameSession.STATUS_EXPIRED
        broadcast_chat_game_event('game.expired', s)
    return expired


def create_invitation(conversation_id, initiator, game_type):
    if game_type not in VALID_GAME_TYPES:
        raise SessionError("Invalid game type.", 400)

    expire_stale_sessions(conversation_id=conversation_id)

    with transaction.atomic():
        try:
            conv = Conversation.objects.select_for_update().get(id=conversation_id)
        except Conversation.DoesNotExist:
            raise SessionError("Conversation not found.", 404)

        if initiator.id not in (conv.participant_1_id, conv.participant_2_id):
            raise SessionError("You are not a participant in this conversation.", 403)

        opponent = conv.get_other_participant(initiator)

        existing_live = GameSession.objects.select_for_update().filter(
            conversation=conv,
            status__in=GameSession.LIVE_STATUSES,
        ).first()
        if existing_live:
            if existing_live.is_expired_pending():
                existing_live.status = GameSession.STATUS_EXPIRED
                existing_live.save(update_fields=['status', 'updated_at'])
            else:
                raise SessionError(
                    "An active game or pending invitation already exists in this conversation.",
                    409,
                )

        session = GameSession.objects.create(
            conversation=conv,
            game_type=game_type,
            status=GameSession.STATUS_PENDING,
            initiator=initiator,
            opponent=opponent,
            expires_at=timezone.now() + timedelta(seconds=INVITATION_EXPIRY_SECONDS),
        )

    session = GameSession.objects.select_related(
        'initiator__profile', 'opponent__profile'
    ).get(id=session.id)
    transaction.on_commit(lambda: broadcast_chat_game_event('game.invite', session))
    return session


def accept_invitation(session_id, user):
    with transaction.atomic():
        try:
            session = GameSession.objects.select_for_update(of=('self',)).select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=session_id)
        except GameSession.DoesNotExist:
            raise SessionError("Game session not found.", 404)

        if user.id != session.opponent_id:
            raise SessionError("Only the invited player can accept this invitation.", 403)

        if session.is_expired_pending():
            session.status = GameSession.STATUS_EXPIRED
            session.save(update_fields=['status', 'updated_at'])
            raise SessionError("This game invitation has expired.", 410)

        if session.status != GameSession.STATUS_PENDING:
            raise SessionError(f"Cannot accept invitation in {session.status} state.", 409)

        state, first_turn = initialize_game_state(
            session.game_type, session.initiator_id, session.opponent_id
        )
        now = timezone.now()
        session.status = GameSession.STATUS_ACTIVE
        session.state = state
        session.current_turn_user_id = first_turn
        session.started_at = now
        session.version += 1
        session.save(update_fields=[
            'status', 'state', 'current_turn_user_id', 'started_at', 'version', 'updated_at'
        ])

    def _emit():
        per_user = _serialize_for_both(session)
        broadcast_chat_game_event('game.start', session, per_user=per_user)
        broadcast_game_room_event('game.start', session, per_user=per_user)

    transaction.on_commit(_emit)
    return session


def decline_invitation(session_id, user):
    with transaction.atomic():
        try:
            session = GameSession.objects.select_for_update(of=('self',)).select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=session_id)
        except GameSession.DoesNotExist:
            raise SessionError("Game session not found.", 404)

        if user.id != session.opponent_id:
            raise SessionError("Only the invited player can decline this invitation.", 403)

        if session.status != GameSession.STATUS_PENDING:
            raise SessionError(f"Cannot decline invitation in {session.status} state.", 409)

        session.status = GameSession.STATUS_DECLINED
        session.version += 1
        session.save(update_fields=['status', 'version', 'updated_at'])

    transaction.on_commit(lambda: broadcast_chat_game_event('game.decline', session))
    return session


def cancel_invitation(session_id, user):
    with transaction.atomic():
        try:
            session = GameSession.objects.select_for_update(of=('self',)).select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=session_id)
        except GameSession.DoesNotExist:
            raise SessionError("Game session not found.", 404)

        if user.id != session.initiator_id:
            raise SessionError("Only the sender can cancel this invitation.", 403)

        if session.status != GameSession.STATUS_PENDING:
            raise SessionError(f"Cannot cancel invitation in {session.status} state.", 409)

        session.status = GameSession.STATUS_CANCELLED
        session.version += 1
        session.save(update_fields=['status', 'version', 'updated_at'])

    transaction.on_commit(lambda: broadcast_chat_game_event('game.cancel', session))
    return session


def abandon_session(session_id, user, emit=True):
    with transaction.atomic():
        try:
            session = GameSession.objects.select_for_update(of=('self',)).select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=session_id)
        except GameSession.DoesNotExist:
            raise SessionError("Game session not found.", 404)

        if not session.is_participant(user.id):
            raise SessionError("Unauthorized.", 403)

        if session.status == GameSession.STATUS_PENDING:
            if user.id == session.initiator_id:
                session.status = GameSession.STATUS_CANCELLED
            else:
                session.status = GameSession.STATUS_DECLINED
        elif session.status in (GameSession.STATUS_ACCEPTED, GameSession.STATUS_ACTIVE):
            session.status = GameSession.STATUS_ABANDONED
            session.completed_at = timezone.now()
        else:
            return session

        session.version += 1
        session.save(update_fields=['status', 'completed_at', 'version', 'updated_at'])

    if emit:
        def _emit_abandon():
            broadcast_chat_game_event('game.abandon', session)
            broadcast_game_room_event('game.abandon', session)

        transaction.on_commit(_emit_abandon)
    return session


def submit_move(session_id, user, payload, event_id=None, emit=True):
    event_id = str(event_id or uuid.uuid4())[:64]
    rewards_map = {}

    with transaction.atomic():
        try:
            session = GameSession.objects.select_for_update(of=('self',)).select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=session_id)
        except GameSession.DoesNotExist:
            raise SessionError("Game session not found.", 404)

        if not session.is_participant(user.id):
            raise SessionError("You are not a participant in this game.", 403)

        if session.status != GameSession.STATUS_ACTIVE:
            raise SessionError("This game is not currently active.", 409)

        # Idempotent check for duplicate event_id
        if GameMove.objects.filter(session=session, event_id=event_id).exists():
            return session, {}

        try:
            new_state, next_turn, is_completed, winner_id, is_draw = apply_move(
                session, user.id, payload or {}
            )
        except GameRuleError as exc:
            raise SessionError(str(exc), 400)

        move_number = session.version
        try:
            GameMove.objects.create(
                session=session,
                player=user,
                move_number=move_number,
                event_id=event_id,
                payload=payload or {},
            )
        except IntegrityError:
            return session, {}

        session.state = new_state
        session.current_turn_user_id = next_turn
        session.version += 1

        if is_completed:
            session.status = GameSession.STATUS_COMPLETED
            session.winner_id = winner_id
            session.is_draw = is_draw
            session.completed_at = timezone.now()

        session.save(update_fields=[
            'state', 'current_turn_user_id', 'version', 'status',
            'winner', 'is_draw', 'completed_at', 'updated_at'
        ])

    if session.status == GameSession.STATUS_COMPLETED:
        rewards_map = award_game_rewards(session.id)
        if emit:
            def _emit_complete():
                broadcast_game_room_event('game.complete', session, rewards_map=rewards_map)
                extra = {
                    uid: {'reward': rewards_map.get(uid)}
                    for uid in (session.initiator_id, session.opponent_id)
                }
                broadcast_chat_game_event('game.complete', session, extra=extra)
            transaction.on_commit(_emit_complete)
    else:
        if emit:
            transaction.on_commit(lambda: broadcast_game_room_event('game.state', session))

    return session, rewards_map


def request_rematch(session_id, user, emit=True):
    new_session = None
    with transaction.atomic():
        try:
            session = GameSession.objects.select_for_update(of=('self',)).select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=session_id)
        except GameSession.DoesNotExist:
            raise SessionError("Game session not found.", 404)

        if not session.is_participant(user.id):
            raise SessionError("Unauthorized.", 403)

        if session.status != GameSession.STATUS_COMPLETED:
            raise SessionError("Rematch is only available after a completed game.", 409)

        if session.rematch_session_id:
            new_session = GameSession.objects.select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=session.rematch_session_id)
            return session, new_session

        requested = list(session.rematch_requested_by or [])
        if user.id not in requested:
            requested.append(user.id)
            session.rematch_requested_by = requested
            session.version += 1

        if session.initiator_id in requested and session.opponent_id in requested:
            # Both agreed! Swap initiator/opponent so turn order alternates fairly
            new_init = session.opponent
            new_opp = session.initiator
            state, first_turn = initialize_game_state(session.game_type, new_init.id, new_opp.id)
            now = timezone.now()
            new_session = GameSession.objects.create(
                conversation_id=session.conversation_id,
                game_type=session.game_type,
                status=GameSession.STATUS_ACTIVE,
                initiator=new_init,
                opponent=new_opp,
                state=state,
                current_turn_user_id=first_turn,
                started_at=now,
                expires_at=now + timedelta(seconds=INVITATION_EXPIRY_SECONDS),
            )
            session.rematch_session_id = new_session.id

        session.save(update_fields=['rematch_requested_by', 'rematch_session_id', 'version', 'updated_at'])

    if new_session:
        new_session = GameSession.objects.select_related(
            'initiator__profile', 'opponent__profile'
        ).get(id=new_session.id)
        if emit:
            def _emit_rematch():
                new_per_user = _serialize_for_both(new_session)
                broadcast_game_room_event('game.rematch', session, rematch_session=new_session)
                broadcast_chat_game_event('game.start', new_session, per_user=new_per_user)
            transaction.on_commit(_emit_rematch)
    else:
        if emit:
            transaction.on_commit(lambda: broadcast_game_room_event('game.rematch', session))

    return session, new_session

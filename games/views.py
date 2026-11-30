import asyncio
import uuid
from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.db import transaction
from django.utils import timezone
from rest_framework import status
from rest_framework.views import APIView
from rest_framework.response import Response
from rest_framework.permissions import IsAuthenticated

from accounts.models import Conversation
from accounts.serializers import MessageSerializer
from .models import GameSession, UserCosmeticPreference
from .config import (
    GAMES_ENABLED,
    GIFT_CATALOG,
    COSMETIC_THEMES,
    COSMETIC_EFFECTS,
    COSMETIC_BUBBLES,
    ACHIEVEMENT_BADGES,
    REWARD_CONFIG,
)
from .serializers import (
    GameSessionSerializer,
    RewardWalletSerializer,
    RewardTransactionSerializer,
)
from .session_service import (
    create_invitation,
    accept_invitation,
    decline_invitation,
    cancel_invitation,
    abandon_session,
    submit_move,
    request_rematch,
    expire_stale_sessions,
    SessionError,
)
from .rewards import (
    get_or_create_wallet,
    get_or_create_prefs,
    get_unlocked_by_cat,
    get_prefs_dict,
    _sync_prefs_caches,
    unlock_cosmetic_with_details,
    equip_cosmetic_item,
    send_virtual_gift_by_conv_id,
)


async def _gather_group_sends(channel_layer, sends):
    await asyncio.gather(*(channel_layer.group_send(g, p) for g, p in sends))


def emit_gift_broadcast(conversation_id, sender_id, recipient_id, msg_data):
    channel_layer = get_channel_layer()
    if not channel_layer:
        return
    sends = [
        (f"conv_{conversation_id}", {'type': 'broadcast_new_message', 'message': msg_data}),
        (f"user_{recipient_id}", {'type': 'broadcast_new_message', 'message': msg_data}),
        (f"user_{sender_id}", {'type': 'broadcast_new_message', 'message': msg_data}),
        (f"user_{recipient_id}", {'type': 'broadcast_conversation_update', 'conversation_id': conversation_id, 'message': msg_data}),
        (f"user_{sender_id}", {'type': 'broadcast_conversation_update', 'conversation_id': conversation_id, 'message': msg_data}),
    ]
    async_to_sync(_gather_group_sends)(channel_layer, sends)


def _session_error_response(exc):
    return Response({'success': False, 'message': exc.message}, status=exc.status_code)


class GameInviteView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not GAMES_ENABLED:
            return Response(
                {'success': False, 'message': 'Games are temporarily disabled.'},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        conversation_id = request.data.get('conversation_id')
        game_type = request.data.get('game_type')
        if not conversation_id or not game_type:
            return Response(
                {'success': False, 'message': 'conversation_id and game_type are required.'},
                status=status.HTTP_400_BAD_REQUEST,
            )
        try:
            session = create_invitation(conversation_id, request.user, game_type)
        except SessionError as exc:
            return _session_error_response(exc)

        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data,
        }, status=status.HTTP_201_CREATED)


class ConversationActiveGameView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request, conversation_id):
        if not GAMES_ENABLED:
            return Response({'success': True, 'session': None})
        try:
            conv = Conversation.objects.get(id=conversation_id)
        except Conversation.DoesNotExist:
            return Response({'success': False, 'message': 'Conversation not found.'}, status=status.HTTP_404_NOT_FOUND)

        if request.user.id not in (conv.participant_1_id, conv.participant_2_id):
            return Response({'success': False, 'message': 'Unauthorized.'}, status=status.HTTP_403_FORBIDDEN)

        expire_stale_sessions(conversation_id=conversation_id)

        session = GameSession.objects.select_related(
            'initiator__profile', 'opponent__profile'
        ).filter(
            conversation=conv,
            status__in=GameSession.LIVE_STATUSES,
        ).first()

        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data if session else None,
        })


class GameSessionDetailView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request, session_id):
        try:
            session = GameSession.objects.select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=session_id)
        except GameSession.DoesNotExist:
            return Response({'success': False, 'message': 'Game session not found.'}, status=status.HTTP_404_NOT_FOUND)

        if not session.is_participant(request.user.id):
            return Response({'success': False, 'message': 'Unauthorized.'}, status=status.HTTP_403_FORBIDDEN)

        if session.is_expired_pending():
            expire_stale_sessions(conversation_id=session.conversation_id)
            session.refresh_from_db()

        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data,
        })


class GameAcceptView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, session_id):
        try:
            session = accept_invitation(session_id, request.user)
        except SessionError as exc:
            return _session_error_response(exc)
        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data,
        })


class GameDeclineView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, session_id):
        try:
            session = decline_invitation(session_id, request.user)
        except SessionError as exc:
            return _session_error_response(exc)
        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data,
        })


class GameCancelView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, session_id):
        try:
            session = cancel_invitation(session_id, request.user)
        except SessionError as exc:
            return _session_error_response(exc)
        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data,
        })


class GameAbandonView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, session_id):
        try:
            session = abandon_session(session_id, request.user)
        except SessionError as exc:
            return _session_error_response(exc)
        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data,
        })


class GameMoveView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, session_id):
        payload = request.data.get('payload') or {}
        event_id = request.data.get('event_id')
        try:
            session, rewards_map = submit_move(session_id, request.user, payload, event_id=event_id)
        except SessionError as exc:
            return _session_error_response(exc)
        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data,
            'reward': rewards_map.get(request.user.id),
        })


class GameRematchView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, session_id):
        try:
            session, new_session = request_rematch(session_id, request.user)
        except SessionError as exc:
            return _session_error_response(exc)
        return Response({
            'success': True,
            'session': GameSessionSerializer(session, context={'viewer_id': request.user.id}).data,
            'rematch_session': GameSessionSerializer(new_session, context={'viewer_id': request.user.id}).data if new_session else None,
        })


class RewardWalletView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        uid = request.user.id
        wallet = get_or_create_wallet(uid)
        prefs_dict = get_prefs_dict(uid)
        unlocked_by_cat = get_unlocked_by_cat(uid)
        transactions = wallet.transactions.all()[:30]
        include_catalogs = request.query_params.get('include_catalogs', '1') != '0'

        payload = {
            'success': True,
            'wallet': RewardWalletSerializer(wallet).data,
            'preferences': prefs_dict,
            'unlocked': unlocked_by_cat,
            'transactions': RewardTransactionSerializer(transactions, many=True).data,
        }
        if include_catalogs:
            payload['catalogs'] = {
                'gifts': GIFT_CATALOG,
                'themes': COSMETIC_THEMES,
                'effects': COSMETIC_EFFECTS,
                'bubbles': COSMETIC_BUBBLES,
                'badges': ACHIEVEMENT_BADGES,
                'reward_config': REWARD_CONFIG,
            }
        return Response(payload)


class CosmeticUnlockView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        category = request.data.get('category')
        item_key = request.data.get('item_key')
        auto_equip = bool(request.data.get('auto_equip', False))
        try:
            wallet, newly_unlocked, tx, prefs_dict = unlock_cosmetic_with_details(
                request.user, category, item_key, auto_equip=auto_equip
            )
        except ValueError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except PermissionError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_402_PAYMENT_REQUIRED)

        resp = {
            'success': True,
            'newly_unlocked': newly_unlocked,
            'wallet': RewardWalletSerializer(wallet).data,
            'unlocked': get_unlocked_by_cat(request.user.id),
        }
        if tx is not None:
            resp['transaction'] = RewardTransactionSerializer(tx).data
        if prefs_dict is not None:
            resp['preferences'] = prefs_dict
        return Response(resp)


class CosmeticEquipView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        category = request.data.get('category')
        item_key = request.data.get('item_key', '')
        try:
            prefs = equip_cosmetic_item(request.user, category, item_key)
        except ValueError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except PermissionError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_403_FORBIDDEN)

        return Response({
            'success': True,
            'preferences': {
                'equipped_theme': prefs.equipped_theme,
                'equipped_effect': prefs.equipped_effect,
                'equipped_bubble': prefs.equipped_bubble,
                'equipped_badge': prefs.equipped_badge,
                'effects_enabled': prefs.effects_enabled,
            },
        })


class EffectsToggleView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        uid = request.user.id
        enabled = bool(request.data.get('effects_enabled', True))
        updated = UserCosmeticPreference.objects.filter(user_id=uid).update(
            effects_enabled=enabled,
            updated_at=timezone.now(),
        )
        if updated == 0:
            prefs = get_or_create_prefs(uid)
            prefs.effects_enabled = enabled
            prefs.save(update_fields=['effects_enabled', 'updated_at'])
        prefs_dict = get_prefs_dict(uid)
        prefs_dict['effects_enabled'] = enabled
        _sync_prefs_caches(uid, prefs_dict)
        return Response({'success': True, 'effects_enabled': enabled})


class SendGiftView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not GAMES_ENABLED:
            return Response(
                {'success': False, 'message': 'Gifts are temporarily disabled.'},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        conversation_id = request.data.get('conversation_id')
        gift_key = request.data.get('gift_key')
        idempotency_key = request.data.get('idempotency_key') or str(uuid.uuid4())

        if not conversation_id or not gift_key:
            return Response(
                {'success': False, 'message': 'conversation_id and gift_key are required.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            conv = Conversation.objects.only('id', 'participant_1_id', 'participant_2_id').get(id=conversation_id)
        except Conversation.DoesNotExist:
            return Response({'success': False, 'message': 'Conversation not found.'}, status=status.HTTP_404_NOT_FOUND)

        if request.user.id not in (conv.participant_1_id, conv.participant_2_id):
            return Response({'success': False, 'message': 'Unauthorized.'}, status=status.HTTP_403_FORBIDDEN)

        recipient_id = (
            conv.participant_2_id
            if conv.participant_1_id == request.user.id
            else conv.participant_1_id
        )

        try:
            record, msg, wallet, created, badge_unlocked = send_virtual_gift_by_conv_id(
                request.user, conv.id, recipient_id, gift_key, str(idempotency_key)
            )
        except ValueError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except PermissionError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_402_PAYMENT_REQUIRED)

        msg_data = MessageSerializer(msg).data
        if created:
            transaction.on_commit(
                lambda: emit_gift_broadcast(conv.id, request.user.id, recipient_id, msg_data)
            )

        return Response({
            'success': True,
            'message': msg_data,
            'wallet': RewardWalletSerializer(wallet).data,
            'created': created,
            'newly_unlocked_badges': ['gift_master'] if badge_unlocked else [],
        }, status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

import uuid
from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.db import transaction
from rest_framework import status
from rest_framework.views import APIView
from rest_framework.response import Response
from rest_framework.permissions import IsAuthenticated

from accounts.models import Conversation
from accounts.serializers import MessageSerializer
from .models import GameSession, CosmeticUnlock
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
    unlock_cosmetic_item,
    equip_cosmetic_item,
    send_virtual_gift,
)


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
        wallet = get_or_create_wallet(request.user.id)
        prefs = get_or_create_prefs(request.user.id)
        unlocks = CosmeticUnlock.objects.filter(user_id=request.user.id).values('category', 'item_key')
        unlocked_by_cat = {'theme': ['original'], 'effect': [], 'bubble': [], 'badge': []}
        for u in unlocks:
            cat = u['category']
            if cat in unlocked_by_cat and u['item_key'] not in unlocked_by_cat[cat]:
                unlocked_by_cat[cat].append(u['item_key'])

        transactions = wallet.transactions.all()[:30]

        return Response({
            'success': True,
            'wallet': RewardWalletSerializer(wallet).data,
            'preferences': {
                'equipped_theme': prefs.equipped_theme,
                'equipped_effect': prefs.equipped_effect,
                'equipped_bubble': prefs.equipped_bubble,
                'equipped_badge': prefs.equipped_badge,
                'effects_enabled': prefs.effects_enabled,
            },
            'unlocked': unlocked_by_cat,
            'transactions': RewardTransactionSerializer(transactions, many=True).data,
            'catalogs': {
                'gifts': GIFT_CATALOG,
                'themes': COSMETIC_THEMES,
                'effects': COSMETIC_EFFECTS,
                'bubbles': COSMETIC_BUBBLES,
                'badges': ACHIEVEMENT_BADGES,
                'reward_config': REWARD_CONFIG,
            },
        })


class CosmeticUnlockView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        category = request.data.get('category')
        item_key = request.data.get('item_key')
        try:
            wallet, newly_unlocked = unlock_cosmetic_item(request.user, category, item_key)
        except ValueError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except PermissionError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_402_PAYMENT_REQUIRED)

        return Response({
            'success': True,
            'newly_unlocked': newly_unlocked,
            'wallet': RewardWalletSerializer(wallet).data,
        })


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
        enabled = bool(request.data.get('effects_enabled', True))
        prefs = get_or_create_prefs(request.user.id)
        prefs.effects_enabled = enabled
        prefs.save(update_fields=['effects_enabled', 'updated_at'])
        return Response({'success': True, 'effects_enabled': prefs.effects_enabled})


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
            conv = Conversation.objects.get(id=conversation_id)
        except Conversation.DoesNotExist:
            return Response({'success': False, 'message': 'Conversation not found.'}, status=status.HTTP_404_NOT_FOUND)

        if request.user.id not in (conv.participant_1_id, conv.participant_2_id):
            return Response({'success': False, 'message': 'Unauthorized.'}, status=status.HTTP_403_FORBIDDEN)

        try:
            record, msg, wallet, created = send_virtual_gift(request.user, conv, gift_key, str(idempotency_key))
        except ValueError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except PermissionError as exc:
            return Response({'success': False, 'message': str(exc)}, status=status.HTTP_402_PAYMENT_REQUIRED)

        msg_data = MessageSerializer(msg).data
        if created:
            def _emit_gift():
                channel_layer = get_channel_layer()
                if channel_layer:
                    recipient = conv.get_other_participant(request.user)
                    async_to_sync(channel_layer.group_send)(
                        f"conv_{conv.id}",
                        {'type': 'broadcast_new_message', 'message': msg_data}
                    )
                    for uid in (recipient.id, request.user.id):
                        async_to_sync(channel_layer.group_send)(
                            f"user_{uid}",
                            {'type': 'broadcast_new_message', 'message': msg_data}
                        )
                        async_to_sync(channel_layer.group_send)(
                            f"user_{uid}",
                            {'type': 'broadcast_conversation_update', 'conversation_id': conv.id, 'message': msg_data}
                        )
            transaction.on_commit(_emit_gift)

        return Response({
            'success': True,
            'message': msg_data,
            'wallet': RewardWalletSerializer(wallet).data,
            'created': created,
        }, status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

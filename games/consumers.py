import asyncio
import time
from urllib.parse import parse_qs
from channels.generic.websocket import AsyncJsonWebsocketConsumer
from channels.db import database_sync_to_async
from accounts.models import ProfileSession
from .models import GameSession
from .serializers import GameSessionSerializer
from .session_service import (
    submit_move,
    abandon_session,
    request_rematch,
    build_game_room_payload,
    build_chat_game_payloads,
    SessionError,
)


class GameConsumer(AsyncJsonWebsocketConsumer):
    """
    Dedicated WebSocket consumer for active multiplayer game sessions.
    Opened only when a game is active/in-progress; keeps game traffic isolated from ChatConsumer.
    """

    async def connect(self):
        self.session_id = self.scope['url_route']['kwargs']['session_id']
        self.room_group = f"game_{self.session_id}"
        self.user = await self.authenticate_connection()
        if not self.user:
            await self.close(code=4001)
            return

        session_data = await self.get_authorized_session_data()
        if not session_data:
            await self.close(code=4003)
            return

        await self.channel_layer.group_add(self.room_group, self.channel_name)
        await self.accept()

        # Send authoritative state immediately on connect/reconnect
        await self.send_json({
            'type': 'game.state',
            'event': 'game.reconnect',
            'session': session_data,
        })

        # Notify opponent that player connected/reconnected
        await self.channel_layer.group_send(
            self.room_group,
            {
                'type': 'game_presence',
                'user_id': self.user.id,
                'online': True,
                'sender_channel': self.channel_name,
            }
        )

    async def disconnect(self, close_code):
        if hasattr(self, 'user') and self.user and hasattr(self, 'room_group'):
            try:
                await self.channel_layer.group_send(
                    self.room_group,
                    {
                        'type': 'game_presence',
                        'user_id': self.user.id,
                        'online': False,
                        'sender_channel': self.channel_name,
                    }
                )
                await self.channel_layer.group_discard(self.room_group, self.channel_name)
            except Exception:
                pass

    async def receive_json(self, content):
        msg_type = content.get('type')

        if msg_type == 'ping':
            await self.send_json({'type': 'pong'})
            return

        # Simple per-connection rate limit (max 20 game actions per 5s)
        now = time.monotonic()
        history = getattr(self, '_rate_hist', [])
        history = [t for t in history if now - t < 5.0]
        if len(history) >= 20:
            await self.send_json({'type': 'game.error', 'message': 'Too many requests. Slow down.'})
            return
        history.append(now)
        self._rate_hist = history

        if msg_type == 'game.move':
            payload = content.get('payload') or {}
            event_id = content.get('event_id')
            try:
                session, rewards_map = await database_sync_to_async(submit_move)(
                    self.session_id, self.user, payload, event_id=event_id, emit=False
                )
                if session.status == GameSession.STATUS_COMPLETED:
                    room_payload = await database_sync_to_async(build_game_room_payload)(
                        'game.complete', session, rewards_map=rewards_map
                    )
                    extra = {
                        uid: {'reward': rewards_map.get(uid)}
                        for uid in (session.initiator_id, session.opponent_id)
                    }
                    chat_payloads = await database_sync_to_async(build_chat_game_payloads)(
                        'game.complete', session, extra=extra
                    )
                    await asyncio.gather(
                        self.channel_layer.group_send(self.room_group, room_payload),
                        *[self.channel_layer.group_send(grp, p) for grp, p in chat_payloads],
                    )
                else:
                    room_payload = await database_sync_to_async(build_game_room_payload)(
                        'game.state', session
                    )
                    await self.channel_layer.group_send(self.room_group, room_payload)
            except SessionError as exc:
                await self.send_json({'type': 'game.error', 'message': exc.message})

        elif msg_type == 'game.reconnect':
            session_data = await self.get_authorized_session_data()
            if session_data:
                await self.send_json({
                    'type': 'game.state',
                    'event': 'game.reconnect',
                    'session': session_data,
                })

        elif msg_type == 'game.abandon':
            try:
                session = await database_sync_to_async(abandon_session)(
                    self.session_id, self.user, emit=False
                )
                room_payload = await database_sync_to_async(build_game_room_payload)(
                    'game.abandon', session
                )
                await self.channel_layer.group_send(self.room_group, room_payload)
                chat_payloads = await database_sync_to_async(build_chat_game_payloads)(
                    'game.abandon', session
                )
                for grp, p in chat_payloads:
                    await self.channel_layer.group_send(grp, p)
            except SessionError as exc:
                await self.send_json({'type': 'game.error', 'message': exc.message})

        elif msg_type == 'game.rematch':
            try:
                session, new_session = await database_sync_to_async(request_rematch)(
                    self.session_id, self.user, emit=False
                )
                room_payload = await database_sync_to_async(build_game_room_payload)(
                    'game.rematch', session, rematch_session=new_session
                )
                await self.channel_layer.group_send(self.room_group, room_payload)
                if new_session:
                    chat_payloads = await database_sync_to_async(build_chat_game_payloads)(
                        'game.start', new_session
                    )
                    for grp, p in chat_payloads:
                        await self.channel_layer.group_send(grp, p)
            except SessionError as exc:
                await self.send_json({'type': 'game.error', 'message': exc.message})

    async def game_room_update(self, event):
        per_user = event.get('per_user_sessions', {})
        session_data = per_user.get(str(self.user.id))
        if not session_data:
            return
        rewards_map = event.get('rewards_map') or {}
        reward = rewards_map.get(str(self.user.id))
        rematch_sessions = event.get('rematch_sessions') or {}
        rematch_session = rematch_sessions.get(str(self.user.id))
        payload = {
            'type': event.get('event', 'game.state'),
            'event': event.get('event', 'game.state'),
            'session': session_data,
        }
        if reward is not None:
            payload['reward'] = reward
        if rematch_session is not None:
            payload['rematch_session'] = rematch_session
        await self.send_json(payload)

    async def game_presence(self, event):
        if event.get('sender_channel') == self.channel_name:
            return
        await self.send_json({
            'type': 'game.presence',
            'user_id': event.get('user_id'),
            'online': event.get('online', False),
        })

    @database_sync_to_async
    def authenticate_connection(self):
        query_string = self.scope.get('query_string', b'').decode()
        token = parse_qs(query_string).get('token', [None])[0]
        if not token:
            headers = dict(self.scope.get('headers', []))
            auth_header = headers.get(b'authorization', b'').decode()
            if auth_header.startswith('Bearer '):
                token = auth_header[7:]
        if not token:
            return None
        try:
            session = ProfileSession.objects.select_related('user').get(token=token, is_active=True)
            return session.user
        except ProfileSession.DoesNotExist:
            return None

    @database_sync_to_async
    def get_authorized_session_data(self):
        try:
            session = GameSession.objects.select_related(
                'initiator__profile', 'opponent__profile'
            ).get(id=self.session_id)
        except GameSession.DoesNotExist:
            return None
        if not session.is_participant(self.user.id):
            return None
        return GameSessionSerializer(session, context={'viewer_id': self.user.id}).data

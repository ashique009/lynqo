import asyncio
import json
import time
from collections import deque
from urllib.parse import parse_qs
from channels.generic.websocket import AsyncJsonWebsocketConsumer
from channels.db import database_sync_to_async
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from django.core.cache import cache
from .models import ProfileSession, Conversation, Message, ConnectRequest, User, get_message_retention_cutoff, is_retention_filtering_enabled


def add_user_channel(user_id, channel_name):
    key = f"ws_user_channels:{user_id}"
    channels = cache.get(key)
    if not isinstance(channels, set):
        channels = set()
    channels.add(channel_name)
    cache.set(key, channels, timeout=3600)
    return len(channels)


def remove_user_channel(user_id, channel_name):
    key = f"ws_user_channels:{user_id}"
    channels = cache.get(key)
    if not isinstance(channels, set):
        return 0
    channels.discard(channel_name)
    if channels:
        cache.set(key, channels, timeout=3600)
        return len(channels)
    else:
        cache.delete(key)
        return 0


def is_user_online(user_id):
    key = f"ws_user_channels:{user_id}"
    channels = cache.get(key)
    return bool(isinstance(channels, set) and len(channels) > 0)


MAX_CHAT_QUEUE = 64
MAX_GAME_QUEUE = 16
MAX_BG_TASKS = 32


class ChatConsumer(AsyncJsonWebsocketConsumer):
    async def connect(self):
        self.joined_groups = set()
        self._conv_participants = {}
        self._delivered_msg_ids = deque(maxlen=128)
        self._profile_id = None
        self._disconnected = False
        self._bg_tasks = set()
        self._cosmetic_seq = {}
        self._cosmetic_lock = asyncio.Lock()
        self._chat_queue = asyncio.Queue(maxsize=MAX_CHAT_QUEUE)
        self._chat_worker_task = None
        self._game_queue = asyncio.Queue(maxsize=MAX_GAME_QUEUE)
        self._game_worker_task = None
        self._gift_queue = asyncio.Queue(maxsize=MAX_GAME_QUEUE)
        self._gift_worker_task = None
        self.user = await self.authenticate_connection()
        if not self.user:
            await self.close(code=4001)
            return

        self.user_group = f"user_{self.user.id}"
        await self.channel_layer.group_add(self.user_group, self.channel_name)
        self.joined_groups.add(self.user_group)
        await self.accept()

        # Track active connection count per user
        active_count = await database_sync_to_async(add_user_channel)(self.user.id, self.channel_name)
        if active_count == 1:
            await self.set_online_status(True)
            await self.broadcast_presence(True)

        # Send current online status of all contacts to this newly connected user
        await self.send_contacts_presence()

    async def _safe_send_json(self, content):
        if getattr(self, '_disconnected', False):
            return
        try:
            await self.send_json(content)
        except Exception:
            pass

    def _spawn_bg_task(self, coro, *, essential=False):
        """Run a handler asynchronously with a strict per-connection ceiling."""
        if not essential and len(self._bg_tasks) >= MAX_BG_TASKS:
            coro.close()
            return None
        task = asyncio.create_task(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)
        return task

    async def _chat_worker(self):
        """Process chat_message frames strictly FIFO without blocking gameplay or pings."""
        while True:
            item = await self._chat_queue.get()
            try:
                if item is None:
                    return
                await self.handle_chat_message(item)
            except Exception:
                pass
            finally:
                self._chat_queue.task_done()

    async def _game_worker(self):
        """Process game.* frames strictly FIFO without blocking chat messages, gifts, or pings."""
        while True:
            item = await self._game_queue.get()
            try:
                if item is None:
                    return
                await self.handle_game_action(item)
            except Exception:
                pass
            finally:
                self._game_queue.task_done()

    async def _gift_worker(self):
        """Process gift.send frames FIFO without delaying messaging or gameplay."""
        while True:
            item = await self._gift_queue.get()
            try:
                if item is None:
                    return
                await self.handle_gift_send(item)
            except Exception:
                pass
            finally:
                self._gift_queue.task_done()

    def _enqueue_chat(self, data):
        if self._chat_worker_task is None or self._chat_worker_task.done():
            self._chat_worker_task = self._spawn_bg_task(self._chat_worker(), essential=True)
        try:
            self._chat_queue.put_nowait(data)
        except asyncio.QueueFull:
            self._spawn_bg_task(
                self._safe_send_json({'type': 'error', 'message': 'Too many pending messages. Slow down.'}),
                essential=True,
            )

    def _enqueue_game(self, data):
        if self._game_worker_task is None or self._game_worker_task.done():
            self._game_worker_task = self._spawn_bg_task(self._game_worker(), essential=True)
        try:
            self._game_queue.put_nowait(data)
        except asyncio.QueueFull:
            self._spawn_bg_task(
                self._safe_send_json({'type': 'game.error', 'message': 'Too many pending game actions.'}),
                essential=True,
            )

    def _enqueue_gift(self, data):
        if self._gift_worker_task is None or self._gift_worker_task.done():
            self._gift_worker_task = self._spawn_bg_task(self._gift_worker(), essential=True)
        try:
            self._gift_queue.put_nowait(data)
        except asyncio.QueueFull:
            self._spawn_bg_task(
                self._safe_send_json({
                    'type': 'gift.error',
                    'idempotency_key': str(data.get('idempotency_key') or ''),
                    'message': 'Too many pending gifts. Please wait a moment.',
                    'status': 429,
                }),
                essential=True,
            )

    async def disconnect(self, close_code):
        self._disconnected = True
        for q in (
            getattr(self, '_chat_queue', None),
            getattr(self, '_game_queue', None),
            getattr(self, '_gift_queue', None),
        ):
            if q is not None:
                while not q.empty():
                    try:
                        q.get_nowait()
                        q.task_done()
                    except Exception:
                        break
                try:
                    q.put_nowait(None)
                except Exception:
                    pass
        try:
            pending = [t for t in getattr(self, '_bg_tasks', ()) if not t.done()]
            if pending:
                _, still_pending = await asyncio.wait(pending, timeout=2.0)
                if still_pending:
                    for t in still_pending:
                        t.cancel()
                    await asyncio.gather(*still_pending, return_exceptions=True)
        except Exception:
            pass
        self._bg_tasks.clear()
        try:
            if hasattr(self, 'user') and self.user:
                active_count = await database_sync_to_async(remove_user_channel)(self.user.id, self.channel_name)
                if active_count <= 0:
                    await self.set_online_status(False)
                    await self.broadcast_presence(False)
                if hasattr(self, 'joined_groups'):
                    for group_name in list(self.joined_groups):
                        await self.channel_layer.group_discard(group_name, self.channel_name)
                    self.joined_groups.clear()
        except Exception:
            pass

    async def receive_json(self, content):
        msg_type = content.get('type')

        if msg_type == 'ping':
            if hasattr(self, 'user') and self.user:
                key = f"ws_user_channels:{self.user.id}"
                try:
                    cache.touch(key, 3600)
                except Exception:
                    pass
            await self._safe_send_json({'type': 'pong'})
            return

        if msg_type == 'join_conversation':
            conv_id = content.get('conversation_id')
            if await self.is_participant(conv_id):
                group_name = f"conv_{conv_id}"
                await self.channel_layer.group_add(group_name, self.channel_name)
                self.joined_groups.add(group_name)
                await self._safe_send_json({
                    'type': 'joined_conversation',
                    'conversation_id': conv_id,
                    'capabilities': ['game_actions', 'gift_actions', 'cosmetic_actions'],
                })

        elif msg_type == 'leave_conversation':
            conv_id = content.get('conversation_id')
            if conv_id:
                group_name = f"conv_{conv_id}"
                await self.channel_layer.group_discard(group_name, self.channel_name)
                self.joined_groups.discard(group_name)
                self._conv_participants.pop(str(conv_id), None)

        elif msg_type == 'chat_message':
            self._enqueue_chat(content)

        elif msg_type == 'typing':
            self._spawn_bg_task(self.handle_typing(content))

        elif msg_type == 'mark_delivered':
            self._spawn_bg_task(self.handle_mark_delivered(content))

        elif msg_type == 'mark_seen':
            self._spawn_bg_task(self.handle_mark_seen(content))

        elif msg_type in ('game.move', 'game.rematch', 'game.abandon'):
            self._enqueue_game(content)

        elif msg_type == 'gift.send':
            self._enqueue_gift(content)

        elif msg_type == 'cosmetic.equip':
            cat = content.get('category')
            seq = content.get('seq')
            if cat and seq is not None:
                self._cosmetic_seq[cat] = seq
            self._spawn_bg_task(self.handle_cosmetic_equip(content))

    async def handle_game_action(self, content):
        from games.models import GameSession
        from games.session_service import (
            submit_move, request_rematch, abandon_session,
            build_chat_game_payloads, SessionError,
        )
        msg_type = content.get('type')
        session_id = content.get('session_id')
        if not session_id:
            await self._safe_send_json({'type': 'game.error', 'message': 'Missing session_id'})
            return
        try:
            if msg_type == 'game.move':
                session, rewards_map = await database_sync_to_async(submit_move)(
                    session_id, self.user, content.get('payload') or {},
                    event_id=content.get('event_id'), emit=False,
                )
                if session.status == GameSession.STATUS_COMPLETED:
                    extra = {
                        uid: {'reward': rewards_map.get(uid)}
                        for uid in (session.initiator_id, session.opponent_id)
                    }
                    payloads = await database_sync_to_async(build_chat_game_payloads)(
                        'game.complete', session, extra=extra
                    )
                else:
                    payloads = await database_sync_to_async(build_chat_game_payloads)('game.state', session)
                await asyncio.gather(*[self.channel_layer.group_send(g, p) for g, p in payloads])
            elif msg_type == 'game.rematch':
                session, new_session = await database_sync_to_async(request_rematch)(
                    session_id, self.user, emit=False
                )
                if new_session:
                    payloads = await database_sync_to_async(build_chat_game_payloads)('game.start', new_session)
                else:
                    payloads = await database_sync_to_async(build_chat_game_payloads)('game.rematch', session)
                await asyncio.gather(*[self.channel_layer.group_send(g, p) for g, p in payloads])
            elif msg_type == 'game.abandon':
                session = await database_sync_to_async(abandon_session)(session_id, self.user, emit=False)
                payloads = await database_sync_to_async(build_chat_game_payloads)('game.abandon', session)
                await asyncio.gather(*[self.channel_layer.group_send(g, p) for g, p in payloads])
        except SessionError as exc:
            await self._safe_send_json({'type': 'game.error', 'session_id': str(session_id), 'message': exc.message})
        except Exception:
            await self._safe_send_json({'type': 'game.error', 'session_id': str(session_id), 'message': 'Game action failed.'})

    async def handle_gift_send(self, content):
        import uuid
        from games.config import GAMES_ENABLED
        from games.rewards import send_virtual_gift_by_conv_id
        from games.serializers import RewardWalletSerializer

        conv_id = content.get('conversation_id')
        gift_key = content.get('gift_key')
        idempotency_key = str(content.get('idempotency_key') or uuid.uuid4())

        if not GAMES_ENABLED:
            await self._safe_send_json({'type': 'gift.error', 'idempotency_key': idempotency_key, 'message': 'Gifts are temporarily disabled.', 'status': 503})
            return
        if not conv_id or not gift_key:
            await self._safe_send_json({'type': 'gift.error', 'idempotency_key': idempotency_key, 'message': 'conversation_id and gift_key are required.', 'status': 400})
            return

        authorized, other_user_id = await self.get_conv_auth(conv_id)
        if not authorized or not other_user_id:
            await self._safe_send_json({'type': 'gift.error', 'idempotency_key': idempotency_key, 'message': 'Unauthorized.', 'status': 403})
            return

        def _exec_gift():
            record, msg, wallet, created, badge_unlocked = send_virtual_gift_by_conv_id(
                self.user, conv_id, other_user_id, gift_key, idempotency_key
            )
            return self._format_message(msg), RewardWalletSerializer(wallet).data, created, badge_unlocked

        try:
            msg_data, wallet_data, created, badge_unlocked = await database_sync_to_async(_exec_gift)()
        except ValueError as exc:
            await self._safe_send_json({'type': 'gift.error', 'idempotency_key': idempotency_key, 'message': str(exc), 'status': 400})
            return
        except PermissionError as exc:
            await self._safe_send_json({'type': 'gift.error', 'idempotency_key': idempotency_key, 'message': str(exc), 'status': 402})
            return
        except Exception:
            await self._safe_send_json({'type': 'gift.error', 'idempotency_key': idempotency_key, 'message': 'Could not send gift.', 'status': 500})
            return

        sends = [
            self._safe_send_json({
                'type': 'gift.confirmed',
                'idempotency_key': idempotency_key,
                'created': created,
                'message': msg_data,
                'wallet': wallet_data,
                'newly_unlocked_badges': ['gift_master'] if badge_unlocked else [],
            })
        ]
        if created:
            sends.extend([
                self.channel_layer.group_send(
                    f"conv_{conv_id}",
                    {'type': 'broadcast_new_message', 'message': msg_data, 'sender_channel': self.channel_name},
                ),
                self.channel_layer.group_send(
                    f"user_{other_user_id}",
                    {'type': 'broadcast_new_message', 'message': msg_data, 'sender_channel': self.channel_name},
                ),
                self.channel_layer.group_send(
                    f"user_{self.user.id}",
                    {'type': 'broadcast_new_message', 'message': msg_data, 'sender_channel': self.channel_name},
                ),
                self.channel_layer.group_send(
                    f"user_{other_user_id}",
                    {'type': 'broadcast_conversation_update', 'conversation_id': conv_id, 'message': msg_data},
                ),
                self.channel_layer.group_send(
                    f"user_{self.user.id}",
                    {'type': 'broadcast_conversation_update', 'conversation_id': conv_id, 'message': msg_data},
                ),
            ])
        await asyncio.gather(*sends)

    async def handle_cosmetic_equip(self, content):
        from games.rewards import equip_cosmetic_item_dict

        category = content.get('category')
        item_key = content.get('item_key', '')
        seq = content.get('seq')
        lock = getattr(self, '_cosmetic_lock', None)
        if lock is None:
            lock = asyncio.Lock()
            self._cosmetic_lock = lock
        async with lock:
            if category and seq is not None and self._cosmetic_seq.get(category) != seq:
                return
            try:
                prefs_dict = await database_sync_to_async(equip_cosmetic_item_dict)(self.user.id, category, item_key)
            except ValueError as exc:
                await self._safe_send_json({'type': 'cosmetic.error', 'category': category, 'item_key': item_key, 'seq': seq, 'message': str(exc)})
                return
            except PermissionError as exc:
                await self._safe_send_json({'type': 'cosmetic.error', 'category': category, 'item_key': item_key, 'seq': seq, 'message': str(exc)})
                return
            except Exception:
                await self._safe_send_json({'type': 'cosmetic.error', 'category': category, 'item_key': item_key, 'seq': seq, 'message': 'Could not update cosmetic.'})
                return

            if category and seq is not None and self._cosmetic_seq.get(category) != seq:
                return
            await self._safe_send_json({
                'type': 'cosmetic.equipped',
                'category': category,
                'item_key': item_key,
                'seq': seq,
                'preferences': prefs_dict,
            })

    async def handle_chat_message(self, data):
        conv_id = data.get('conversation_id')
        text = (data.get('content') or '').strip()
        client_msg_id = data.get('client_message_id')
        reply_to_id = data.get('reply_to_id') or data.get('reply_to')

        if not conv_id or not text:
            await self.send_json({'type': 'error', 'message': 'Missing conversation_id or content'})
            return

        msg_data, recipient_id, is_new, error_reason = await self.process_and_save_chat_message(
            conv_id, text, client_msg_id, reply_to_id
        )
        if error_reason:
            await self.send_json({'type': 'error', 'message': error_reason})
            return

        # Broadcast to conversation room, recipient personal group, multi-device tabs, and ACK concurrently
        tasks = [
            self.channel_layer.group_send(
                f"conv_{conv_id}",
                {
                    'type': 'broadcast_new_message',
                    'message': msg_data,
                    'sender_channel': self.channel_name,
                }
            ),
            self.channel_layer.group_send(
                f"user_{self.user.id}",
                {
                    'type': 'broadcast_new_message',
                    'message': msg_data,
                    'sender_channel': self.channel_name,
                }
            ),
            self.send_json({
                'type': 'message_ack',
                'client_message_id': client_msg_id,
                'message_id': msg_data['id'],
                'status': msg_data['status'],
                'created_at': msg_data['created_at'],
            }),
        ]
        if recipient_id:
            tasks.append(self.channel_layer.group_send(
                f"user_{recipient_id}",
                {
                    'type': 'broadcast_new_message',
                    'message': msg_data,
                }
            ))
            tasks.append(self.channel_layer.group_send(
                f"user_{recipient_id}",
                {
                    'type': 'broadcast_conversation_update',
                    'conversation_id': conv_id,
                    'message': msg_data,
                }
            ))
        await asyncio.gather(*tasks)

    async def handle_typing(self, data):
        conv_id = data.get('conversation_id')
        is_typing = bool(data.get('is_typing'))
        authorized, other_user_id = await self.get_conv_auth(conv_id)
        if authorized:
            profile_id = await self.get_profile_id()
            event = {
                'type': 'broadcast_typing',
                'conversation_id': conv_id,
                'profile_id': profile_id,
                'is_typing': is_typing,
                'sender_channel': self.channel_name,
            }
            tasks = [self.channel_layer.group_send(f"conv_{conv_id}", event)]
            if other_user_id:
                tasks.append(self.channel_layer.group_send(f"user_{other_user_id}", event))
            await asyncio.gather(*tasks)

    async def handle_mark_delivered(self, data):
        conv_id = data.get('conversation_id')
        raw_ids = data.get('message_ids') or ([data.get('message_id')] if data.get('message_id') else [])
        authorized, cached_other_id = await self.get_conv_auth(conv_id)
        if authorized and raw_ids:
            delivered_ids, other_user_id = await self.mark_messages_as_delivered(
                conv_id, raw_ids, other_user_id=cached_other_id
            )
            if delivered_ids:
                event = {
                    'type': 'broadcast_messages_delivered',
                    'conversation_id': conv_id,
                    'message_ids': delivered_ids,
                }
                tasks = [self.channel_layer.group_send(f"conv_{conv_id}", event)]
                if other_user_id:
                    tasks.append(self.channel_layer.group_send(f"user_{other_user_id}", event))
                await asyncio.gather(*tasks)

    async def handle_mark_seen(self, data):
        conv_id = data.get('conversation_id')
        authorized, cached_other_id = await self.get_conv_auth(conv_id)
        if authorized:
            updated_count, other_user_id = await self.mark_messages_as_seen(
                conv_id, other_user_id=cached_other_id
            )
            if updated_count > 0:
                profile_id = await self.get_profile_id()
                event = {
                    'type': 'broadcast_messages_seen',
                    'conversation_id': conv_id,
                    'seen_by_profile_id': profile_id,
                }
                tasks = [self.channel_layer.group_send(f"conv_{conv_id}", event)]
                if other_user_id:
                    tasks.append(self.channel_layer.group_send(f"user_{other_user_id}", event))
                await asyncio.gather(*tasks)

    # Channel layer group handlers
    async def broadcast_new_message(self, event):
        if event.get('sender_channel') == self.channel_name:
            return
        msg = event.get('message') or {}
        msg_id = msg.get('id')
        if msg_id is not None:
            if msg_id in self._delivered_msg_ids:
                return
            self._delivered_msg_ids.append(msg_id)
        await self.send_json({
            'type': 'new_message',
            'message': msg,
        })

    async def broadcast_message_edited(self, event):
        await self.send_json({
            'type': 'message_edited',
            'message': event['message'],
        })

    async def broadcast_message_deleted(self, event):
        await self.send_json({
            'type': 'message_deleted',
            'message_id': event['message_id'],
            'conversation_id': event['conversation_id'],
            'delete_type': event.get('delete_type', 'everyone'),
        })

    async def broadcast_conversation_update(self, event):
        await self.send_json({
            'type': 'conversation_update',
            'conversation_id': event['conversation_id'],
            'message': event['message'],
        })

    async def broadcast_typing(self, event):
        if self.channel_name != event.get('sender_channel'):
            await self.send_json({
                'type': 'typing_indicator',
                'conversation_id': event['conversation_id'],
                'profile_id': event['profile_id'],
                'is_typing': event['is_typing'],
            })

    async def broadcast_messages_seen(self, event):
        await self.send_json({
            'type': 'messages_seen',
            'conversation_id': event['conversation_id'],
            'seen_by_profile_id': event['seen_by_profile_id'],
        })

    async def broadcast_messages_delivered(self, event):
        await self.send_json({
            'type': 'messages_delivered',
            'conversation_id': event['conversation_id'],
            'message_ids': event['message_ids'],
        })

    async def broadcast_messages_expired(self, event):
        await self.send_json({
            'type': 'messages_expired',
            'conversation_id': event['conversation_id'],
            'expired_before': event['expired_before'],
            'expired_message_ids': event.get('expired_message_ids', []),
        })

    async def user_presence_update(self, event):
        await self.send_json({
            'type': 'presence_update',
            'profile_id': event['profile_id'],
            'is_online': event['is_online'],
            'last_seen': event.get('last_seen'),
        })

    async def connection_event(self, event):
        await self.send_json({
            'type': event['event_type'],
            'data': event.get('data'),
        })

    async def broadcast_game_event(self, event):
        payload = {
            'type': event.get('event', 'game.state'),
            'session': event.get('session'),
        }
        if 'reward' in event and event['reward'] is not None:
            payload['reward'] = event['reward']
        await self.send_json(payload)

    async def send_contacts_presence(self):
        contact_ids = await self.get_contact_ids()
        if not contact_ids:
            return
        contacts_info = await self.get_contacts_profile_info_batch(contact_ids)
        for cid, profile_id, last_seen_str in contacts_info:
            online = is_user_online(cid)
            if profile_id:
                await self.send_json({
                    'type': 'presence_update',
                    'profile_id': profile_id,
                    'is_online': online,
                    'last_seen': last_seen_str,
                })

    @database_sync_to_async
    def get_contacts_profile_info_batch(self, contact_ids):
        users = User.objects.filter(id__in=contact_ids).select_related('profile').only(
            'id', 'username', 'last_seen', 'profile__profile_id'
        )
        results = []
        for user in users:
            profile = getattr(user, 'profile', None)
            profile_id = profile.profile_id if profile else user.username
            last_seen_str = user.last_seen.isoformat() if user.last_seen else None
            results.append((user.id, profile_id, last_seen_str))
        return results

    @database_sync_to_async
    def get_user_profile_info(self, user_id):
        try:
            user = User.objects.select_related('profile').get(id=user_id)
            profile = getattr(user, 'profile', None)
            profile_id = profile.profile_id if profile else user.username
            last_seen_str = user.last_seen.isoformat() if user.last_seen else None
            return profile_id, last_seen_str
        except User.DoesNotExist:
            return None, None

    # Database helpers
    @database_sync_to_async
    def authenticate_connection(self):
        token = None
        # 1. Check query string: ?token=...
        query_string = self.scope.get('query_string', b'').decode('utf-8')
        if query_string:
            params = parse_qs(query_string)
            if 'token' in params:
                token = params['token'][0]

        # 2. Check cookies
        if not token:
            headers = dict(self.scope.get('headers', []))
            cookie_header = headers.get(b'cookie', b'').decode('utf-8')
            if cookie_header:
                from http.cookies import SimpleCookie
                cookie = SimpleCookie()
                cookie.load(cookie_header)
                if 'lynqo_session' in cookie:
                    token = cookie['lynqo_session'].value

        if not token:
            return None

        # Check session cache first to eliminate DB lookup on WS handshake
        cache_key = f"auth_session:{token}"
        cached_data = cache.get(cache_key)
        if cached_data is not None:
            user, session = cached_data
            if not getattr(user, 'is_banned', False):
                return user

        try:
            session = ProfileSession.objects.select_related('user', 'user__profile').get(
                token=token,
                is_active=True
            )
            if session.user.is_banned:
                return None
            cache.set(cache_key, (session.user, session), 60)
            return session.user
        except ProfileSession.DoesNotExist:
            return None

    @database_sync_to_async
    def set_online_status(self, is_online):
        now = timezone.now()
        User.objects.filter(id=self.user.id).update(last_seen=now)

    async def get_profile_id(self):
        if self._profile_id:
            return self._profile_id
        self._profile_id = await self._fetch_profile_id()
        return self._profile_id

    @database_sync_to_async
    def _fetch_profile_id(self):
        return getattr(self.user.profile, 'profile_id', self.user.username)

    @database_sync_to_async
    def get_contact_ids(self):
        # Contacts are users sharing active conversations with self.user (and any legacy accepted requests)
        conv_pairs = Conversation.objects.filter(
            Q(participant_1=self.user) | Q(participant_2=self.user)
        ).values_list('participant_1_id', 'participant_2_id')
        req_pairs = ConnectRequest.objects.filter(
            Q(sender=self.user) | Q(receiver=self.user),
            status='accepted'
        ).values_list('sender_id', 'receiver_id')

        contact_ids = set()
        for p1, p2 in conv_pairs:
            contact_ids.add(p2 if p1 == self.user.id else p1)
        for s_id, r_id in req_pairs:
            contact_ids.add(r_id if s_id == self.user.id else s_id)
        contact_ids.discard(self.user.id)
        return list(contact_ids)

    async def broadcast_presence(self, is_online):
        contact_ids = await self.get_contact_ids()
        if not contact_ids:
            return
        profile_id = await self.get_profile_id()
        now_str = timezone.now().isoformat()
        payload = {
            'type': 'user_presence_update',
            'profile_id': profile_id,
            'is_online': is_online,
            'last_seen': now_str,
        }
        await asyncio.gather(*[self.channel_layer.group_send(f"user_{cid}", payload) for cid in contact_ids])

    async def get_conv_auth(self, conv_id):
        if not conv_id:
            return False, None
        key = str(conv_id)
        cached = self._conv_participants.get(key)
        if cached is not None:
            authorized, other_id, cached_at = cached
            if (time.monotonic() - cached_at) < 30.0:
                return authorized, other_id
            self._conv_participants.pop(key, None)
        authorized, other_id = await self._fetch_conv_auth(conv_id)
        if authorized:
            self._conv_participants[key] = (True, other_id, time.monotonic())
        return authorized, other_id

    @database_sync_to_async
    def _fetch_conv_auth(self, conv_id):
        try:
            conv = Conversation.objects.select_related('participant_1', 'participant_2').only(
                'id', 'participant_1_id', 'participant_2_id',
                'participant_1__is_banned', 'participant_2__is_banned'
            ).get(id=conv_id)
            if conv.participant_1_id == self.user.id:
                if conv.participant_1.is_banned or conv.participant_2.is_banned:
                    return False, None
                return True, conv.participant_2_id
            if conv.participant_2_id == self.user.id:
                if conv.participant_1.is_banned or conv.participant_2.is_banned:
                    return False, None
                return True, conv.participant_1_id
            return False, None
        except (Conversation.DoesNotExist, ValueError):
            return False, None

    async def is_participant(self, conv_id):
        authorized, _ = await self.get_conv_auth(conv_id)
        return authorized

    @database_sync_to_async
    def can_user_message(self, conv_id):
        try:
            conv = Conversation.objects.get(id=conv_id)
        except (Conversation.DoesNotExist, ValueError):
            return False, None, "Conversation not found"

        if conv.participant_1_id != self.user.id and conv.participant_2_id != self.user.id:
            return False, None, "Unauthorized: Not a participant in this conversation"

        other_user = conv.get_other_participant(self.user)

        if getattr(self.user, 'is_banned', False) or getattr(other_user, 'is_banned', False):
            return False, None, "Account restricted."

        return True, other_user.id, None

    @database_sync_to_async
    def process_and_save_chat_message(self, conv_id, content, client_msg_id, reply_to_id=None):
        """
        Unified authorization, deduplication, and persistence in a single DB transaction.
        Uses cached conversation authorization and fast-path deduplication to minimize DB RTTs.
        """
        cached_auth = self._conv_participants.get(str(conv_id))
        other_user_id = None
        if cached_auth is not None and (time.monotonic() - cached_auth[2]) < 30.0:
            if not cached_auth[0]:
                return None, None, False, "Unauthorized: Not a participant in this conversation"
            other_user_id = cached_auth[1]
        else:
            try:
                conv = Conversation.objects.select_related('participant_1', 'participant_2').only(
                    'id', 'participant_1_id', 'participant_2_id',
                    'participant_1__is_banned', 'participant_2__is_banned'
                ).get(id=conv_id)
            except (Conversation.DoesNotExist, ValueError):
                return None, None, False, "Conversation not found"

            if conv.participant_1_id != self.user.id and conv.participant_2_id != self.user.id:
                return None, None, False, "Unauthorized: Not a participant in this conversation"

            other_user = conv.get_other_participant(self.user)
            if getattr(self.user, 'is_banned', False) or getattr(other_user, 'is_banned', False):
                return None, None, False, "Account restricted."
            other_user_id = other_user.id
            self._conv_participants[str(conv_id)] = (True, other_user_id, time.monotonic())

        reply_to_msg = None
        if reply_to_id:
            try:
                reply_to_msg = Message.objects.select_related('sender', 'sender__profile').get(
                    id=reply_to_id,
                    conversation_id=conv_id
                )
            except Message.DoesNotExist:
                return None, None, False, "Replied message not found in this conversation."

        # Fast-path deduplication: only query DB if client_msg_id was seen recently in cache
        if client_msg_id:
            dedup_key = f"msg_dedup:{conv_id}:{self.user.id}:{client_msg_id}"
            is_first_attempt = cache.add(dedup_key, 1, timeout=60)
            if not is_first_attempt:
                existing = Message.objects.select_related(
                    'sender', 'sender__profile', 'reply_to', 'reply_to__sender', 'reply_to__sender__profile'
                ).filter(
                    conversation_id=conv_id,
                    sender=self.user,
                    client_message_id=client_msg_id
                ).first()
                if existing:
                    return self._format_message(existing), other_user_id, False, None

        cosmetic_meta = cache.get(f"user_cosmetic_meta:{self.user.id}") or {}
        with transaction.atomic():
            msg = Message.objects.create(
                conversation_id=conv_id,
                sender=self.user,
                content=content,
                client_message_id=client_msg_id,
                reply_to=reply_to_msg,
                metadata=cosmetic_meta,
                status='sent'
            )
            Conversation.objects.filter(id=conv_id).update(updated_at=msg.created_at)
        return self._format_message(msg), other_user_id, True, None

    @database_sync_to_async
    def save_message(self, conv_id, content, client_msg_id, reply_to_id=None):
        msg_data, _, is_new, _ = self.process_and_save_chat_message(conv_id, content, client_msg_id, reply_to_id)
        return msg_data, is_new

    @database_sync_to_async
    def mark_messages_as_delivered(self, conv_id, message_ids, other_user_id=None):
        if other_user_id is None:
            try:
                conv = Conversation.objects.only('id', 'participant_1_id', 'participant_2_id').get(id=conv_id)
                other_user_id = conv.participant_2_id if conv.participant_1_id == self.user.id else conv.participant_1_id
            except (Conversation.DoesNotExist, ValueError):
                return [], None
        qs = Message.objects.filter(
            conversation_id=conv_id,
            id__in=message_ids,
            status='sent',
        ).exclude(sender=self.user)
        if is_retention_filtering_enabled():
            qs = qs.filter(created_at__gt=get_message_retention_cutoff())
        delivered_ids = list(qs.values_list('id', flat=True))
        if delivered_ids:
            qs.update(status='delivered')
        return delivered_ids, other_user_id

    @database_sync_to_async
    def mark_messages_as_seen(self, conv_id, other_user_id=None):
        if other_user_id is None:
            try:
                conv = Conversation.objects.only('id', 'participant_1_id', 'participant_2_id').get(id=conv_id)
                other_user_id = conv.participant_2_id if conv.participant_1_id == self.user.id else conv.participant_1_id
            except (Conversation.DoesNotExist, ValueError):
                return 0, None
        qs = Message.objects.filter(
            conversation_id=conv_id,
            status__in=['sent', 'delivered'],
        ).exclude(sender=self.user)
        if is_retention_filtering_enabled():
            qs = qs.filter(created_at__gt=get_message_retention_cutoff())
        count = qs.update(status='seen', is_read=True)
        return count, other_user_id

    @database_sync_to_async
    def get_other_participant_id(self, conv_id):
        try:
            conv = Conversation.objects.get(id=conv_id)
            other = conv.get_other_participant(self.user)
            return getattr(other, 'id', None)
        except (Conversation.DoesNotExist, ValueError):
            return None

    def _format_message(self, msg):
        sender_profile = getattr(msg.sender, 'profile', None)
        from .serializers import format_reply_to_details
        reply_to_details = format_reply_to_details(getattr(msg, 'reply_to', None), user=getattr(self, 'user', None))
        msg_type = getattr(msg, 'message_type', 'text')
        thumb_url = None
        if msg_type == 'image':
            thumb_url = f"/api/auth/conversations/{msg.conversation_id}/messages/{msg.id}/image/?thumb=1"
        elif msg_type == 'video':
            thumb_url = f"/api/auth/conversations/{msg.conversation_id}/messages/{msg.id}/video/?thumb=1"
        return {
            'id': msg.id,
            'client_message_id': msg.client_message_id,
            'conversation_id': msg.conversation_id,
            'sender_profile_id': sender_profile.profile_id if sender_profile else msg.sender.username,
            'sender_display_name': sender_profile.display_name if sender_profile else msg.sender.username,
            'content': msg.content,
            'message_type': msg_type,
            'metadata': getattr(msg, 'metadata', None) or {},
            'audio_url': f"/api/auth/conversations/{msg.conversation_id}/messages/{msg.id}/audio/" if msg_type == 'voice' else None,
            'image_url': f"/api/auth/conversations/{msg.conversation_id}/messages/{msg.id}/image/" if msg_type == 'image' else None,
            'video_url': f"/api/auth/conversations/{msg.conversation_id}/messages/{msg.id}/video/" if msg_type == 'video' else None,
            'thumbnail_url': thumb_url,
            'reply_to_id': getattr(msg, 'reply_to_id', None),
            'reply_to_details': reply_to_details,
            'image_width': getattr(msg, 'image_width', None),
            'image_height': getattr(msg, 'image_height', None),
            'video_width': getattr(msg, 'video_width', None),
            'video_height': getattr(msg, 'video_height', None),
            'video_format': getattr(msg, 'video_format', None),
            'duration_seconds': getattr(msg, 'duration_seconds', None),
            'file_size': getattr(msg, 'file_size', None),
            'audio_format': getattr(msg, 'audio_format', None),
            'status': msg.status,
            'is_read': msg.is_read,
            'is_edited': getattr(msg, 'is_edited', False),
            'is_deleted': getattr(msg, 'is_deleted', False),
            'created_at': msg.created_at.isoformat(),
        }


def models_q(**kwargs):
    from django.db.models import Q
    return Q(**kwargs)

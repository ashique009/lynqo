import uuid
from datetime import timedelta
from asgiref.sync import async_to_sync
from channels.testing import WebsocketCommunicator
from django.test import TransactionTestCase, override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from config.asgi import application
from accounts.models import User, Profile, ProfileSession, Conversation, Message
from games.models import GameSession, RewardWallet, RewardTransaction, CosmeticUnlock, GiftRecord
from games.rewards import award_game_rewards


class GamesAndRewardsTestCase(TransactionTestCase):
    def setUp(self):
        self.user_a = User.objects.create_user(username='alice_g', password='pass1234', full_name='Alice')
        self.prof_a = Profile.objects.create(user=self.user_a, profile_id='LYNQ-GAMEA', display_name='Alice')
        self.sess_a = ProfileSession.create_session(self.user_a)

        self.user_b = User.objects.create_user(username='bob_g', password='pass1234', full_name='Bob')
        self.prof_b = Profile.objects.create(user=self.user_b, profile_id='LYNQ-GAMEB', display_name='Bob')
        self.sess_b = ProfileSession.create_session(self.user_b)

        self.user_c = User.objects.create_user(username='charlie_g', password='pass1234', full_name='Charlie')
        self.prof_c = Profile.objects.create(user=self.user_c, profile_id='LYNQ-GAMEC', display_name='Charlie')
        self.sess_c = ProfileSession.create_session(self.user_c)

        self.conv, _ = Conversation.get_or_create_between(self.user_a, self.user_b)

        self.client_a = APIClient()
        self.client_a.credentials(HTTP_AUTHORIZATION=f'Bearer {self.sess_a.token}')
        self.client_b = APIClient()
        self.client_b.credentials(HTTP_AUTHORIZATION=f'Bearer {self.sess_b.token}')
        self.client_c = APIClient()
        self.client_c.credentials(HTTP_AUTHORIZATION=f'Bearer {self.sess_c.token}')

    def _invite_and_accept(self, game_type):
        res = self.client_a.post('/api/games/invite/', {
            'conversation_id': self.conv.id,
            'game_type': game_type,
        }, format='json')
        self.assertEqual(res.status_code, 201)
        sid = res.data['session']['id']

        res_acc = self.client_b.post(f'/api/games/{sid}/accept/', {}, format='json')
        self.assertEqual(res_acc.status_code, 200)
        self.assertEqual(res_acc.data['session']['status'], 'ACTIVE')
        return sid, res_acc.data['session']

    def test_invitation_lifecycle_accept_decline_cancel_expiry_and_auth(self):
        # Unauthorized user C cannot invite to A-B conversation
        res_unauth = self.client_c.post('/api/games/invite/', {
            'conversation_id': self.conv.id,
            'game_type': 'tic_tac_toe',
        }, format='json')
        self.assertEqual(res_unauth.status_code, 403)

        # A invites B
        res = self.client_a.post('/api/games/invite/', {
            'conversation_id': self.conv.id,
            'game_type': 'tic_tac_toe',
        }, format='json')
        self.assertEqual(res.status_code, 201)
        sid = res.data['session']['id']
        self.assertEqual(res.data['session']['status'], 'PENDING')

        # Duplicate invitation prevented
        dup = self.client_b.post('/api/games/invite/', {
            'conversation_id': self.conv.id,
            'game_type': 'rock_paper_scissors',
        }, format='json')
        self.assertEqual(dup.status_code, 409)

        # Sender cannot accept own invitation
        self_acc = self.client_a.post(f'/api/games/{sid}/accept/', {}, format='json')
        self.assertEqual(self_acc.status_code, 403)

        # Recipient cannot cancel sender's invitation
        opp_cancel = self.client_b.post(f'/api/games/{sid}/cancel/', {}, format='json')
        self.assertEqual(opp_cancel.status_code, 403)

        # Sender cancels
        cancel_res = self.client_a.post(f'/api/games/{sid}/cancel/', {}, format='json')
        self.assertEqual(cancel_res.status_code, 200)
        self.assertEqual(cancel_res.data['session']['status'], 'CANCELLED')

        # New invite, recipient declines
        res2 = self.client_a.post('/api/games/invite/', {
            'conversation_id': self.conv.id,
            'game_type': 'tic_tac_toe',
        }, format='json')
        sid2 = res2.data['session']['id']
        dec_res = self.client_b.post(f'/api/games/{sid2}/decline/', {}, format='json')
        self.assertEqual(dec_res.status_code, 200)
        self.assertEqual(dec_res.data['session']['status'], 'DECLINED')

        # New invite, simulate expiry after 120s
        res3 = self.client_a.post('/api/games/invite/', {
            'conversation_id': self.conv.id,
            'game_type': 'tic_tac_toe',
        }, format='json')
        sid3 = res3.data['session']['id']
        GameSession.objects.filter(id=sid3).update(expires_at=timezone.now() - timedelta(seconds=5))

        # Active check expires it and returns None
        act = self.client_b.get(f'/api/games/conversations/{self.conv.id}/active/')
        self.assertEqual(act.status_code, 200)
        self.assertIsNone(act.data['session'])
        self.assertEqual(GameSession.objects.get(id=sid3).status, 'EXPIRED')

    def test_tic_tac_toe_win_draw_invalid_moves_and_rematch(self):
        sid, _ = self._invite_and_accept('tic_tac_toe')
        # Backdate started_at slightly so anti-abuse duration passes
        GameSession.objects.filter(id=sid).update(started_at=timezone.now() - timedelta(seconds=10))

        # Wrong turn (B tries to move first)
        r_wrong = self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'cell': 0}}, format='json')
        self.assertEqual(r_wrong.status_code, 400)

        # A: 0, B: 3, A: 1, B: 4, A: 2 -> A wins top row [0,1,2]
        self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'cell': 0}, 'event_id': 'm1'}, format='json')
        # Duplicate cell rejected
        r_dup_cell = self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'cell': 0}}, format='json')
        self.assertEqual(r_dup_cell.status_code, 400)

        self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'cell': 3}, 'event_id': 'm2'}, format='json')
        self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'cell': 1}, 'event_id': 'm3'}, format='json')
        self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'cell': 4}, 'event_id': 'm4'}, format='json')
        r_win = self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'cell': 2}, 'event_id': 'm5'}, format='json')

        self.assertEqual(r_win.status_code, 200)
        self.assertEqual(r_win.data['session']['status'], 'COMPLETED')
        self.assertEqual(r_win.data['session']['winner_id'], self.user_a.id)
        self.assertEqual(r_win.data['session']['state']['winning_line'], [0, 1, 2])

        # Verify rewards: A got 10, B got 2
        self.assertEqual(RewardWallet.objects.get(user=self.user_a).balance, 10)
        self.assertEqual(RewardWallet.objects.get(user=self.user_b).balance, 2)
        self.assertTrue(CosmeticUnlock.objects.filter(user=self.user_a, category='badge', item_key='first_victory').exists())

        # Duplicate reward prevention
        dup_rewards = award_game_rewards(sid)
        self.assertEqual(dup_rewards, {})
        self.assertEqual(RewardWallet.objects.get(user=self.user_a).balance, 10)

        # Rematch requires both players
        rem1 = self.client_a.post(f'/api/games/{sid}/rematch/', {}, format='json')
        self.assertIsNone(rem1.data['rematch_session'])
        rem2 = self.client_b.post(f'/api/games/{sid}/rematch/', {}, format='json')
        self.assertIsNotNone(rem2.data['rematch_session'])
        self.assertEqual(rem2.data['rematch_session']['status'], 'ACTIVE')

    def test_would_you_rather_coop_privacy_and_completion(self):
        sid, session = self._invite_and_accept('would_you_rather')
        GameSession.objects.filter(id=sid).update(started_at=timezone.now() - timedelta(seconds=10))
        self.assertEqual(session['state']['total_rounds'], 10)
        # Questions list must not be leaked in full
        self.assertNotIn('questions', session['state'])

        for r in range(10):
            r_a = self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'choice': 'A'}}, format='json')
            self.assertEqual(r_a.status_code, 200)
            # B should not see A's choice before submitting
            b_state = self.client_b.get(f'/api/games/{sid}/').data['session']['state']
            self.assertTrue(b_state['opponent_submitted'])
            self.assertFalse(b_state['my_submitted'])
            self.assertNotIn('submissions', b_state)

            choice_b = 'A' if r % 2 == 0 else 'B'
            r_b = self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'choice': choice_b}}, format='json')
            self.assertEqual(r_b.status_code, 200)

        final = self.client_a.get(f'/api/games/{sid}/').data['session']
        self.assertEqual(final['status'], 'COMPLETED')
        self.assertIsNone(final['winner_id'])
        self.assertEqual(final['state']['match_count'], 5)
        self.assertEqual(final['state']['match_percentage'], 50)
        self.assertEqual(RewardWallet.objects.get(user=self.user_a).balance, 5)
        self.assertEqual(RewardWallet.objects.get(user=self.user_b).balance, 5)

    def test_word_guessing_secret_protection_and_role_swap(self):
        sid, _ = self._invite_and_accept('word_guessing')
        GameSession.objects.filter(id=sid).update(started_at=timezone.now() - timedelta(seconds=10))

        # Invalid word rejected
        bad_word = self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'word': 'a1'}}, format='json')
        self.assertEqual(bad_word.status_code, 400)

        # A sets word CAT
        set_res = self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'word': 'cat'}}, format='json')
        self.assertEqual(set_res.status_code, 200)
        self.assertNotIn('secret_word', set_res.data['session']['state'])

        # B checks state: secret_word MUST NOT be exposed!
        b_view = self.client_b.get(f'/api/games/{sid}/').data['session']['state']
        self.assertNotIn('secret_word', b_view)
        self.assertEqual(b_view['masked_word'], ['_', '_', '_'])

        # B guesses C, A, T
        self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'letter': 'c'}}, format='json')
        self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'letter': 'a'}}, format='json')
        r_solve = self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'letter': 't'}}, format='json')
        self.assertEqual(r_solve.status_code, 200)
        # Round 2: roles swapped! B is now setter
        st2 = r_solve.data['session']['state']
        self.assertEqual(st2['round_index'], 1)
        self.assertEqual(st2['setter_id'], self.user_b.id)
        self.assertEqual(st2['history'][0]['secret_word'], 'CAT')

        # Round 2: B sets DOG, A fails 6 wrong guesses
        self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'word': 'dog'}}, format='json')
        for letter in ['z', 'x', 'q', 'w', 'v', 'k']:
            r_fail = self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'letter': letter}}, format='json')
        self.assertEqual(r_fail.data['session']['status'], 'COMPLETED')
        self.assertEqual(r_fail.data['session']['winner_id'], self.user_b.id)
        self.assertTrue(CosmeticUnlock.objects.filter(user=self.user_b, category='badge', item_key='word_wizard').exists())

    def test_rock_paper_scissors_privacy_and_5_rounds(self):
        sid, _ = self._invite_and_accept('rock_paper_scissors')
        GameSession.objects.filter(id=sid).update(started_at=timezone.now() - timedelta(seconds=10))

        for _ in range(5):
            self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'choice': 'rock'}}, format='json')
            b_view = self.client_b.get(f'/api/games/{sid}/').data['session']['state']
            self.assertTrue(b_view['opponent_submitted'])
            self.assertIsNone(b_view['my_choice'])
            r_b = self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'choice': 'scissors'}}, format='json')

        self.assertEqual(r_b.data['session']['status'], 'COMPLETED')
        self.assertEqual(r_b.data['session']['winner_id'], self.user_a.id)
        self.assertEqual(r_b.data['session']['state']['scores'][str(self.user_a.id)], 5)

    def test_know_me_alternating_roles_and_perfect_bonus(self):
        sid, _ = self._invite_and_accept('know_me')
        GameSession.objects.filter(id=sid).update(started_at=timezone.now() - timedelta(seconds=10))

        for _ in range(10):
            # Both submit index 0 -> 100% accuracy for both!
            self.client_a.post(f'/api/games/{sid}/move/', {'payload': {'answer_index': 0}}, format='json')
            r_b = self.client_b.post(f'/api/games/{sid}/move/', {'payload': {'answer_index': 0}}, format='json')

        self.assertEqual(r_b.data['session']['status'], 'COMPLETED')
        self.assertTrue(r_b.data['session']['is_draw'])
        # Draw (5) + Perfect Knowledge Bonus (20) = 25 coins each!
        self.assertEqual(RewardWallet.objects.get(user=self.user_a).balance, 25)
        self.assertEqual(RewardWallet.objects.get(user=self.user_b).balance, 25)
        self.assertTrue(CosmeticUnlock.objects.filter(user=self.user_a, category='badge', item_key='perfect_match').exists())

    def test_gifts_insufficient_balance_idempotency_and_cosmetics(self):
        # Insufficient balance
        res_poor = self.client_a.post('/api/games/rewards/gifts/send/', {
            'conversation_id': self.conv.id,
            'gift_key': 'rose',
            'idempotency_key': 'gift-1',
        }, format='json')
        self.assertEqual(res_poor.status_code, 402)

        # Give A 50 coins
        RewardWallet.objects.create(user=self.user_a, balance=50, total_earned=50)

        # Send Rose (5 coins) twice with same idempotency_key -> only 1 deduction!
        res1 = self.client_a.post('/api/games/rewards/gifts/send/', {
            'conversation_id': self.conv.id,
            'gift_key': 'rose',
            'idempotency_key': 'gift-idem-1',
        }, format='json')
        self.assertEqual(res1.status_code, 201)
        self.assertEqual(res1.data['wallet']['balance'], 45)

        res2 = self.client_a.post('/api/games/rewards/gifts/send/', {
            'conversation_id': self.conv.id,
            'gift_key': 'rose',
            'idempotency_key': 'gift-idem-1',
        }, format='json')
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(res2.data['wallet']['balance'], 45)
        self.assertEqual(Message.objects.filter(conversation=self.conv, message_type='gift').count(), 1)

        # Unlock & equip theme
        res_un = self.client_a.post('/api/games/rewards/cosmetics/unlock/', {
            'category': 'theme',
            'item_key': 'midnight_blue',
        }, format='json')
        self.assertEqual(res_un.status_code, 200)
        self.assertEqual(res_un.data['wallet']['balance'], 25)

        res_eq = self.client_a.post('/api/games/rewards/cosmetics/equip/', {
            'category': 'theme',
            'item_key': 'midnight_blue',
        }, format='json')
        self.assertEqual(res_eq.status_code, 200)
        self.assertEqual(res_eq.data['preferences']['equipped_theme'], 'midnight_blue')

    def test_game_websocket_consumer_connect_and_move(self):
        sid, _ = self._invite_and_accept('tic_tac_toe')

        async def run_ws():
            comm_a = WebsocketCommunicator(application, f"/ws/game/{sid}/?token={self.sess_a.token}")
            comm_b = WebsocketCommunicator(application, f"/ws/game/{sid}/?token={self.sess_b.token}")
            comm_c = WebsocketCommunicator(application, f"/ws/game/{sid}/?token={self.sess_c.token}")

            ok_c, _ = await comm_c.connect()
            self.assertFalse(ok_c)

            ok_a, _ = await comm_a.connect()
            ok_b, _ = await comm_b.connect()
            self.assertTrue(ok_a)
            self.assertTrue(ok_b)

            init_a = await comm_a.receive_json_from()
            init_b = await comm_b.receive_json_from()
            self.assertEqual(init_a['event'], 'game.reconnect')
            self.assertEqual(init_b['event'], 'game.reconnect')

            # Drain presence message on A
            pres = await comm_a.receive_json_from()
            self.assertEqual(pres['type'], 'game.presence')

            # A makes a move over WebSocket
            await comm_a.send_json_to({
                'type': 'game.move',
                'event_id': 'ws-m1',
                'payload': {'cell': 4},
            })
            upd_a = await comm_a.receive_json_from()
            upd_b = await comm_b.receive_json_from()
            self.assertEqual(upd_a['session']['state']['board'][4], 'X')
            self.assertEqual(upd_b['session']['state']['board'][4], 'X')

            await comm_a.disconnect()
            await comm_b.disconnect()

        async_to_sync(run_ws)()

    @override_settings(CHANNEL_LAYERS={'default': {'BACKEND': 'channels.layers.InMemoryChannelLayer'}})
    def test_rematch_synchronizes_both_clients_over_websocket_across_5_cycles(self):
        sid, _ = self._invite_and_accept('tic_tac_toe')

        async def run_rematch_cycles():
            current_sid = sid
            for cycle in range(5):
                comm_a = WebsocketCommunicator(application, f"/ws/game/{current_sid}/?token={self.sess_a.token}")
                comm_b = WebsocketCommunicator(application, f"/ws/game/{current_sid}/?token={self.sess_b.token}")
                ok_a, _ = await comm_a.connect()
                ok_b, _ = await comm_b.connect()
                self.assertTrue(ok_a and ok_b)

                init_a = await comm_a.receive_json_from()
                await comm_b.receive_json_from()
                pres_a = await comm_a.receive_json_from()
                self.assertEqual(pres_a['type'], 'game.presence')
                first_turn = init_a['session']['current_turn_user_id']
                first_comm, second_comm = (comm_a, comm_b) if first_turn == self.user_a.id else (comm_b, comm_a)

                for idx, cell in enumerate([0, 3, 1, 4, 2]):
                    mover = first_comm if idx % 2 == 0 else second_comm
                    await mover.send_json_to({'type': 'game.move', 'event_id': f'c{cycle}-m{idx}', 'payload': {'cell': cell}})
                    await comm_a.receive_json_from()
                    await comm_b.receive_json_from()

                await first_comm.send_json_to({'type': 'game.rematch'})
                r1_a = await comm_a.receive_json_from()
                r1_b = await comm_b.receive_json_from()
                self.assertIsNone(r1_a.get('rematch_session'))
                self.assertIsNone(r1_b.get('rematch_session'))

                await second_comm.send_json_to({'type': 'game.rematch'})
                r2_a = await comm_a.receive_json_from()
                r2_b = await comm_b.receive_json_from()
                self.assertIsNotNone(r2_a.get('rematch_session'))
                self.assertIsNotNone(r2_b.get('rematch_session'))
                self.assertEqual(r2_a['rematch_session']['id'], r2_b['rematch_session']['id'])
                self.assertEqual(r2_a['rematch_session']['status'], 'ACTIVE')
                self.assertNotEqual(r2_a['rematch_session']['id'], current_sid)
                current_sid = r2_a['rematch_session']['id']

                await comm_a.disconnect()
                await comm_b.disconnect()

        async_to_sync(run_rematch_cycles)()

    @override_settings(CHANNEL_LAYERS={'default': {'BACKEND': 'channels.layers.InMemoryChannelLayer'}})
    def test_chat_ws_shared_gameplay_no_head_of_line_blocking_and_error_reconcile(self):
        import time
        from unittest.mock import patch
        from games import session_service

        sid, session_data = self._invite_and_accept('tic_tac_toe')
        first_turn = session_data['current_turn_user_id']
        first_token = self.sess_a.token if first_turn == self.user_a.id else self.sess_b.token
        second_token = self.sess_b.token if first_turn == self.user_a.id else self.sess_a.token

        orig_submit = session_service.submit_move

        def slow_submit(*args, **kwargs):
            time.sleep(0.15)
            return orig_submit(*args, **kwargs)

        async def run_shared_ws():
            comm_first = WebsocketCommunicator(application, f"/ws/chat/?token={first_token}")
            comm_second = WebsocketCommunicator(application, f"/ws/chat/?token={second_token}")
            ok1, _ = await comm_first.connect()
            ok2, _ = await comm_second.connect()
            self.assertTrue(ok1 and ok2)

            # Drain presence messages
            while not await comm_first.receive_nothing(timeout=0.05):
                await comm_first.receive_json_from()
            while not await comm_second.receive_nothing(timeout=0.05):
                await comm_second.receive_json_from()

            # Send a slow game.move immediately followed by chat_message and ping on the same socket
            with patch('games.session_service.submit_move', side_effect=slow_submit):
                await comm_first.send_json_to({
                    'type': 'game.move',
                    'session_id': sid,
                    'event_id': 'shared-m1',
                    'payload': {'cell': 4},
                })
                await comm_first.send_json_to({
                    'type': 'chat_message',
                    'conversation_id': self.conv.id,
                    'content': 'msg during move',
                    'client_message_id': 'c-hol-1',
                })
                await comm_first.send_json_to({'type': 'ping'})

                # pong must arrive BEFORE the delayed game.state (no head-of-line blocking)
                seen_types_first = []
                for _ in range(3):
                    msg = await comm_first.receive_json_from(timeout=3)
                    seen_types_first.append(msg.get('type'))
                self.assertIn('pong', seen_types_first)
                self.assertIn('message_ack', seen_types_first)
                self.assertIn('game.state', seen_types_first)
                self.assertLess(
                    seen_types_first.index('pong'),
                    seen_types_first.index('game.state'),
                    f"Expected pong before slow game.state, got {seen_types_first}",
                )

            # Second player should receive both chat message and game.state
            seen_second = []
            for _ in range(3):
                if await comm_second.receive_nothing(timeout=0.5):
                    break
                seen_second.append(await comm_second.receive_json_from())
            self.assertTrue(any(m.get('type') == 'new_message' and m['message']['content'] == 'msg during move' for m in seen_second))
            self.assertTrue(any(m.get('type') == 'game.state' and m['session']['state']['board'][4] == 'X' for m in seen_second))

            # Rejected move over shared /ws/chat/ must emit game.error with session_id so UI clears optimisticMove
            await comm_first.send_json_to({
                'type': 'game.move',
                'session_id': sid,
                'event_id': 'shared-bad',
                'payload': {'cell': 4},
            })
            err_msg = await comm_first.receive_json_from(timeout=3)
            self.assertEqual(err_msg.get('type'), 'game.error')
            self.assertEqual(err_msg.get('session_id'), str(sid))

            await comm_first.disconnect()
            await comm_second.disconnect()

        async_to_sync(run_shared_ws)()

    def test_health_endpoint_restricts_diagnostics_to_staff(self):
        # Anonymous public request gets minimal non-sensitive status only
        pub_resp = self.client_a.get('/health/') if hasattr(self, 'client_a') else self.client.get('/health/')
        anon = APIClient()
        pub_data = anon.get('/health/').json()
        self.assertEqual(set(pub_data.keys()), {'status', 'app', 'database', 'cache'})

        # Staff bearer token receives full timing & locality diagnostics
        staff_user = User.objects.create_user(username='staff_health', password='pass1234', is_staff=True)
        staff_sess = ProfileSession.create_session(staff_user)
        staff_client = APIClient()
        staff_client.credentials(HTTP_AUTHORIZATION=f'Bearer {staff_sess.token}')
        staff_data = staff_client.get('/health/').json()
        self.assertIn('db_ms', staff_data)
        self.assertIn('redis_ms', staff_data)
        self.assertIn('db_location', staff_data)
        self.assertIn('redis_location', staff_data)
        self.assertIn('channel_layer', staff_data)

    @override_settings(CHANNEL_LAYERS={'default': {'BACKEND': 'channels.layers.InMemoryChannelLayer'}})
    def test_ws_gift_send_and_cosmetic_equip_and_unlock_auto_equip(self):
        # Unlock with auto_equip=True returns wallet, unlocked, transaction, and preferences in 1 request
        RewardWallet.objects.create(user=self.user_a, balance=100)
        unlock_res = self.client_a.post('/api/games/rewards/cosmetics/unlock/', {
            'category': 'theme',
            'item_key': 'midnight_blue',
            'auto_equip': True,
        }, format='json')
        self.assertEqual(unlock_res.status_code, 200)
        self.assertEqual(unlock_res.data['wallet']['balance'], 80)
        self.assertIn('midnight_blue', unlock_res.data['unlocked']['theme'])
        self.assertEqual(unlock_res.data['preferences']['equipped_theme'], 'midnight_blue')
        self.assertEqual(unlock_res.data['transaction']['reason'], 'cosmetic_unlock')

        async def run_ws_gift_and_cosmetic():
            comm_a = WebsocketCommunicator(application, f"/ws/chat/?token={self.sess_a.token}")
            comm_b = WebsocketCommunicator(application, f"/ws/chat/?token={self.sess_b.token}")
            ok_a, _ = await comm_a.connect()
            ok_b, _ = await comm_b.connect()
            self.assertTrue(ok_a and ok_b)

            # Drain initial presence updates
            for c in (comm_a, comm_b):
                while not await c.receive_nothing(timeout=0.1):
                    await c.receive_json_from()

            await comm_a.send_json_to({'type': 'join_conversation', 'conversation_id': self.conv.id})
            await comm_b.send_json_to({'type': 'join_conversation', 'conversation_id': self.conv.id})
            joined_a = await comm_a.receive_json_from(timeout=3)
            self.assertIn('gift_actions', joined_a.get('capabilities', []))
            self.assertIn('cosmetic_actions', joined_a.get('capabilities', []))
            await comm_b.receive_json_from(timeout=3)

            # 1. Rapid cosmetic equip over WS (unlocked theme + locked theme error)
            await comm_a.send_json_to({'type': 'cosmetic.equip', 'category': 'theme', 'item_key': 'original', 'seq': 1})
            eq_ok = await comm_a.receive_json_from(timeout=3)
            self.assertEqual(eq_ok.get('type'), 'cosmetic.equipped')
            self.assertEqual(eq_ok['preferences']['equipped_theme'], 'original')

            await comm_a.send_json_to({'type': 'cosmetic.equip', 'category': 'theme', 'item_key': 'aurora', 'seq': 2})
            eq_err = await comm_a.receive_json_from(timeout=3)
            self.assertEqual(eq_err.get('type'), 'cosmetic.error')
            self.assertEqual(eq_err.get('seq'), 2)

            # 2. Gift send over WS + idempotent duplicate retry + insufficient balance rejection
            await comm_a.send_json_to({
                'type': 'gift.send',
                'conversation_id': self.conv.id,
                'gift_key': 'rose',
                'idempotency_key': 'ws-gift-idem-1',
            })
            seen_a = []
            for _ in range(3):
                if await comm_a.receive_nothing(timeout=0.4):
                    break
                seen_a.append(await comm_a.receive_json_from())
            confirmed = next((m for m in seen_a if m.get('type') == 'gift.confirmed'), None)
            self.assertIsNotNone(confirmed)
            self.assertTrue(confirmed['created'])
            self.assertEqual(confirmed['wallet']['balance'], 75)

            seen_b = []
            for _ in range(2):
                if await comm_b.receive_nothing(timeout=0.4):
                    break
                seen_b.append(await comm_b.receive_json_from())
            self.assertTrue(any(m.get('type') == 'new_message' and m['message']['message_type'] == 'gift' for m in seen_b))

            # Duplicate idempotency key does NOT deduct coins twice
            await comm_a.send_json_to({
                'type': 'gift.send',
                'conversation_id': self.conv.id,
                'gift_key': 'rose',
                'idempotency_key': 'ws-gift-idem-1',
            })
            dup_ev = await comm_a.receive_json_from(timeout=3)
            self.assertEqual(dup_ev.get('type'), 'gift.confirmed')
            self.assertFalse(dup_ev['created'])
            self.assertEqual(dup_ev['wallet']['balance'], 75)

            # Insufficient balance emits gift.error without deducting
            await comm_a.send_json_to({
                'type': 'gift.send',
                'conversation_id': self.conv.id,
                'gift_key': 'galaxy_gift',
                'idempotency_key': 'ws-gift-insuff-1',
            })
            insuff_ev = await comm_a.receive_json_from(timeout=3)
            self.assertEqual(insuff_ev.get('type'), 'gift.error')
            self.assertEqual(insuff_ev.get('status'), 402)

            await comm_a.disconnect()
            await comm_b.disconnect()

        async_to_sync(run_ws_gift_and_cosmetic)()
        self.assertEqual(GiftRecord.objects.filter(idempotency_key='ws-gift-idem-1').count(), 1)
        self.assertEqual(RewardWallet.objects.get(user=self.user_a).balance, 75)

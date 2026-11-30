from datetime import timedelta
from django.db import transaction, IntegrityError
from django.db.models import Q
from django.utils import timezone
from django.core.cache import cache
from accounts.models import Message
from .models import (
    GameSession,
    RewardWallet,
    RewardTransaction,
    CosmeticUnlock,
    UserCosmeticPreference,
    GiftRecord,
)
from .config import (
    REWARD_CONFIG,
    COMPETITIVE_GAMES,
    COOPERATIVE_GAMES,
    GIFT_MAP,
    COSMETIC_CATALOGS,
)


def get_or_create_wallet(user_id):
    wallet, _ = RewardWallet.objects.get_or_create(user_id=user_id)
    return wallet


def get_or_create_prefs(user_id):
    prefs, _ = UserCosmeticPreference.objects.get_or_create(user_id=user_id)
    return prefs


def _grant_badge_if_missing(user_id, badge_key, newly_unlocked):
    _, created = CosmeticUnlock.objects.get_or_create(
        user_id=user_id,
        category='badge',
        item_key=badge_key,
    )
    if created:
        newly_unlocked.append({'category': 'badge', 'key': badge_key})


def _credit_wallet(wallet, amount, reason, idempotency_key, reference_id='', metadata=None):
    if amount <= 0:
        return None
    if RewardTransaction.objects.filter(idempotency_key=idempotency_key).exists():
        return None
    wallet.balance += amount
    wallet.total_earned += amount
    wallet.save(update_fields=['balance', 'total_earned', 'updated_at'])
    try:
        tx = RewardTransaction.objects.create(
            wallet=wallet,
            tx_type=RewardTransaction.TX_EARN,
            reason=reason,
            amount=amount,
            balance_after=wallet.balance,
            idempotency_key=idempotency_key,
            reference_id=str(reference_id),
            metadata=metadata or {},
        )
        return tx
    except IntegrityError:
        return None


def _is_reward_eligible(session):
    """Anti-abuse check to prevent instant-forfeit or automated reward farming."""
    if session.status != GameSession.STATUS_COMPLETED:
        return False
    if session.rewards_processed:
        return False
    if session.started_at and session.completed_at:
        duration = (session.completed_at - session.started_at).total_seconds()
        if duration < REWARD_CONFIG['min_game_duration_seconds']:
            # Allow quick legit Tic Tac Toe / RPS games if >= 2s, but block sub-second scripts
            if duration < 2:
                return False
    # Check hourly cap per pair
    one_hour_ago = timezone.now() - timedelta(hours=1)
    recent_pair_count = GameSession.objects.filter(
        conversation_id=session.conversation_id,
        status=GameSession.STATUS_COMPLETED,
        rewards_processed=True,
        completed_at__gte=one_hour_ago,
    ).count()
    if recent_pair_count >= REWARD_CONFIG['max_rewarded_games_per_pair_per_hour']:
        return False
    return True


def award_game_rewards(session_id):
    """
    Atomically calculate and award coins, stats, streaks, and achievement badges
    for a completed GameSession. Returns dict mapping user_id -> reward summary.
    """
    with transaction.atomic():
        session = GameSession.objects.select_for_update().get(id=session_id)
        if session.rewards_processed or session.status != GameSession.STATUS_COMPLETED:
            return {}

        p1_id = session.initiator_id
        p2_id = session.opponent_id
        # Lock wallets in deterministic order to prevent deadlocks
        ordered_ids = sorted([p1_id, p2_id])
        for uid in ordered_ids:
            RewardWallet.objects.get_or_create(user_id=uid)
        wallets = {
            w.user_id: w
            for w in RewardWallet.objects.select_for_update().filter(user_id__in=ordered_ids)
        }

        eligible = _is_reward_eligible(session)
        results = {
            p1_id: {'coins_earned': 0, 'breakdown': [], 'new_badges': [], 'balance': wallets[p1_id].balance},
            p2_id: {'coins_earned': 0, 'breakdown': [], 'new_badges': [], 'balance': wallets[p2_id].balance},
        }

        if session.game_type in COOPERATIVE_GAMES:
            for uid in ordered_ids:
                w = wallets[uid]
                w.games_played += 1
                w.save(update_fields=['games_played', 'updated_at'])
                if eligible:
                    amt = REWARD_CONFIG['would_you_rather_complete']
                    tx = _credit_wallet(
                        w, amt, 'coop_complete',
                        f"game:{session.id}:coop:{uid}",
                        reference_id=str(session.id),
                        metadata={'game_type': session.game_type},
                    )
                    if tx:
                        results[uid]['coins_earned'] += amt
                        results[uid]['breakdown'].append({'reason': 'Session Completed', 'amount': amt})
                results[uid]['balance'] = w.balance

        elif session.game_type in COMPETITIVE_GAMES:
            for uid in ordered_ids:
                w = wallets[uid]
                w.games_played += 1

                if session.is_draw:
                    w.draws += 1
                    w.current_win_streak = 0
                    w.save(update_fields=['games_played', 'draws', 'current_win_streak', 'updated_at'])
                    if eligible:
                        amt = REWARD_CONFIG['competitive_draw']
                        tx = _credit_wallet(
                            w, amt, 'game_draw',
                            f"game:{session.id}:draw:{uid}",
                            reference_id=str(session.id),
                            metadata={'game_type': session.game_type},
                        )
                        if tx:
                            results[uid]['coins_earned'] += amt
                            results[uid]['breakdown'].append({'reason': 'Draw', 'amount': amt})

                elif session.winner_id == uid:
                    w.wins += 1
                    w.current_win_streak += 1
                    if w.current_win_streak > w.best_win_streak:
                        w.best_win_streak = w.current_win_streak
                    w.save(update_fields=[
                        'games_played', 'wins', 'current_win_streak', 'best_win_streak', 'updated_at'
                    ])

                    if eligible:
                        amt = REWARD_CONFIG['competitive_win']
                        tx = _credit_wallet(
                            w, amt, 'game_win',
                            f"game:{session.id}:win:{uid}",
                            reference_id=str(session.id),
                            metadata={'game_type': session.game_type},
                        )
                        if tx:
                            results[uid]['coins_earned'] += amt
                            results[uid]['breakdown'].append({'reason': 'Victory', 'amount': amt})

                        # 5 consecutive wins bonus
                        if w.current_win_streak > 0 and w.current_win_streak % 5 == 0:
                            bonus = REWARD_CONFIG['streak_5_bonus']
                            btx = _credit_wallet(
                                w, bonus, 'streak_bonus',
                                f"game:{session.id}:streak5:{uid}:{w.current_win_streak}",
                                reference_id=str(session.id),
                                metadata={'streak': w.current_win_streak},
                            )
                            if btx:
                                results[uid]['coins_earned'] += bonus
                                results[uid]['breakdown'].append({'reason': '5-Win Streak Bonus', 'amount': bonus})
                            _grant_badge_if_missing(uid, 'winning_streak', results[uid]['new_badges'])

                    # Achievement badges for winner
                    _grant_badge_if_missing(uid, 'first_victory', results[uid]['new_badges'])
                    if w.wins >= 10:
                        _grant_badge_if_missing(uid, 'game_master', results[uid]['new_badges'])
                    if session.game_type == 'word_guessing':
                        _grant_badge_if_missing(uid, 'word_wizard', results[uid]['new_badges'])

                else:
                    w.losses += 1
                    w.current_win_streak = 0
                    w.save(update_fields=['games_played', 'losses', 'current_win_streak', 'updated_at'])
                    if eligible:
                        amt = REWARD_CONFIG['competitive_loss']
                        tx = _credit_wallet(
                            w, amt, 'game_loss',
                            f"game:{session.id}:loss:{uid}",
                            reference_id=str(session.id),
                            metadata={'game_type': session.game_type},
                        )
                        if tx:
                            results[uid]['coins_earned'] += amt
                            results[uid]['breakdown'].append({'reason': 'Participation', 'amount': amt})

                # Perfect Knowledge Quiz bonus (if player scored 100% of their guesses)
                if session.game_type == 'know_me' and eligible:
                    attempts = (session.state or {}).get('attempts_by_guesser', {}).get(str(uid), 0)
                    score = (session.state or {}).get('scores', {}).get(str(uid), 0)
                    if attempts > 0 and score == attempts:
                        bonus = REWARD_CONFIG['perfect_know_me_bonus']
                        ptx = _credit_wallet(
                            w, bonus, 'perfect_quiz',
                            f"game:{session.id}:perfect_km:{uid}",
                            reference_id=str(session.id),
                            metadata={'score': score, 'attempts': attempts},
                        )
                        if ptx:
                            results[uid]['coins_earned'] += bonus
                            results[uid]['breakdown'].append({'reason': 'Perfect Knowledge Bonus', 'amount': bonus})
                        _grant_badge_if_missing(uid, 'perfect_match', results[uid]['new_badges'])

                results[uid]['balance'] = w.balance

        session.rewards_processed = True
        session.save(update_fields=['rewards_processed', 'updated_at'])
        return results


def unlock_cosmetic_item(user, category, item_key):
    catalog = COSMETIC_CATALOGS.get(category)
    if not catalog or item_key not in catalog:
        raise ValueError("Invalid cosmetic item.")
    if category == 'badge':
        raise ValueError("Achievement badges cannot be purchased.")
    item = catalog[item_key]
    cost = item['cost']

    with transaction.atomic():
        RewardWallet.objects.get_or_create(user_id=user.id)
        wallet = RewardWallet.objects.select_for_update().get(user_id=user.id)

        if CosmeticUnlock.objects.filter(user_id=user.id, category=category, item_key=item_key).exists() or cost == 0:
            CosmeticUnlock.objects.get_or_create(user_id=user.id, category=category, item_key=item_key)
            return wallet, False

        if wallet.balance < cost:
            raise PermissionError(f"Insufficient coins. You need {cost} coins (balance: {wallet.balance}).")

        wallet.balance -= cost
        wallet.total_spent += cost
        wallet.save(update_fields=['balance', 'total_spent', 'updated_at'])

        RewardTransaction.objects.create(
            wallet=wallet,
            tx_type=RewardTransaction.TX_SPEND,
            reason='cosmetic_unlock',
            amount=cost,
            balance_after=wallet.balance,
            idempotency_key=f"unlock:{user.id}:{category}:{item_key}",
            reference_id=item_key,
            metadata={'category': category, 'name': item['name']},
        )
        CosmeticUnlock.objects.create(user_id=user.id, category=category, item_key=item_key)
        return wallet, True


def equip_cosmetic_item(user, category, item_key):
    if category not in ('theme', 'effect', 'bubble', 'badge'):
        raise ValueError("Invalid cosmetic category.")

    if item_key:
        catalog = COSMETIC_CATALOGS.get(category, {})
        if item_key not in catalog:
            raise ValueError("Unknown cosmetic item.")
        is_free_default = (category == 'theme' and item_key == 'original')
        if not is_free_default:
            if not CosmeticUnlock.objects.filter(user_id=user.id, category=category, item_key=item_key).exists():
                raise PermissionError("You have not unlocked this item yet.")

    prefs = get_or_create_prefs(user.id)
    if category == 'theme':
        prefs.equipped_theme = item_key or 'original'
        prefs.save(update_fields=['equipped_theme', 'updated_at'])
    elif category == 'effect':
        prefs.equipped_effect = item_key or ''
        prefs.save(update_fields=['equipped_effect', 'updated_at'])
    elif category == 'bubble':
        prefs.equipped_bubble = item_key or ''
        prefs.save(update_fields=['equipped_bubble', 'updated_at'])
    elif category == 'badge':
        prefs.equipped_badge = item_key or ''
        prefs.save(update_fields=['equipped_badge', 'updated_at'])
        cache.set(f"user_badge:{user.id}", prefs.equipped_badge, 3600)

    meta = {}
    if prefs.equipped_effect:
        meta['effect'] = prefs.equipped_effect
    if prefs.equipped_bubble:
        meta['bubble'] = prefs.equipped_bubble
    cache.set(f"user_cosmetic_meta:{user.id}", meta, 3600)
    return prefs


def send_virtual_gift(sender, conversation, gift_key, idempotency_key):
    gift = GIFT_MAP.get(gift_key)
    if not gift or not gift.get('available', True):
        raise ValueError("Invalid or unavailable gift.")
    cost = gift['cost']
    recipient = conversation.get_other_participant(sender)

    with transaction.atomic():
        existing = GiftRecord.objects.filter(idempotency_key=idempotency_key).select_related('message').first()
        if existing:
            wallet = get_or_create_wallet(sender.id)
            return existing, existing.message, wallet, False

        RewardWallet.objects.get_or_create(user_id=sender.id)
        wallet = RewardWallet.objects.select_for_update().get(user_id=sender.id)
        if wallet.balance < cost:
            raise PermissionError(
                f"You need {cost} coins to send {gift['name']}. Play games to earn more coins!"
            )

        wallet.balance -= cost
        wallet.total_spent += cost
        wallet.gifts_sent_count += 1
        wallet.save(update_fields=['balance', 'total_spent', 'gifts_sent_count', 'updated_at'])

        RewardTransaction.objects.create(
            wallet=wallet,
            tx_type=RewardTransaction.TX_SPEND,
            reason='gift_sent',
            amount=cost,
            balance_after=wallet.balance,
            idempotency_key=f"gift:{idempotency_key}",
            reference_id=gift_key,
            metadata={'gift_name': gift['name'], 'recipient_id': recipient.id, 'conversation_id': conversation.id},
        )

        msg = Message.objects.create(
            conversation=conversation,
            sender=sender,
            content=f"Sent a {gift['name']} {gift['emoji']}",
            message_type='gift',
            client_message_id=idempotency_key[:64],
            metadata={
                'gift_key': gift_key,
                'gift_name': gift['name'],
                'gift_emoji': gift['emoji'],
                'coin_cost': cost,
                'animation': gift['animation'],
            },
            status='sent',
        )
        conversation.save(update_fields=['updated_at'])

        record = GiftRecord.objects.create(
            sender=sender,
            recipient=recipient,
            conversation=conversation,
            message=msg,
            gift_key=gift_key,
            coin_cost=cost,
            idempotency_key=idempotency_key,
        )

        if wallet.gifts_sent_count >= 5:
            CosmeticUnlock.objects.get_or_create(
                user_id=sender.id,
                category='badge',
                item_key='gift_master',
            )

        return record, msg, wallet, True

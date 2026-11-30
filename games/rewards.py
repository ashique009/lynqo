from datetime import timedelta
from django.db import transaction, IntegrityError
from django.db.models import Q
from django.utils import timezone
from django.core.cache import cache
from accounts.models import Conversation, Message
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


def _unlocked_cache_key(user_id):
    return f"cosmetics_unlocked:{user_id}"


def _prefs_cache_key(user_id):
    return f"cosmetics_prefs:{user_id}"


def _delete_unlocked_cache(user_id):
    try:
        cache.delete(_unlocked_cache_key(user_id))
    except Exception:
        pass


def invalidate_unlocked_cache(user_id):
    try:
        if transaction.get_connection().in_atomic_block:
            transaction.on_commit(lambda uid=user_id: _delete_unlocked_cache(uid))
            return
    except Exception:
        pass
    _delete_unlocked_cache(user_id)


def get_unlocked_by_cat(user_id):
    key = _unlocked_cache_key(user_id)
    try:
        cached = cache.get(key)
        if cached is not None:
            return cached
    except Exception:
        pass
    unlocked_by_cat = {'theme': ['original'], 'effect': [], 'bubble': [], 'badge': []}
    for cat, item_key in CosmeticUnlock.objects.filter(user_id=user_id).values_list('category', 'item_key'):
        if cat in unlocked_by_cat and item_key not in unlocked_by_cat[cat]:
            unlocked_by_cat[cat].append(item_key)
    try:
        cache.set(key, unlocked_by_cat, 3600)
    except Exception:
        pass
    return unlocked_by_cat


def _prefs_to_dict(prefs):
    return {
        'equipped_theme': prefs.equipped_theme,
        'equipped_effect': prefs.equipped_effect,
        'equipped_bubble': prefs.equipped_bubble,
        'equipped_badge': prefs.equipped_badge,
        'effects_enabled': prefs.effects_enabled,
    }


def _write_prefs_caches(user_id, prefs_dict):
    meta = {}
    if prefs_dict.get('equipped_effect'):
        meta['effect'] = prefs_dict['equipped_effect']
    if prefs_dict.get('equipped_bubble'):
        meta['bubble'] = prefs_dict['equipped_bubble']
    try:
        cache.set(_prefs_cache_key(user_id), prefs_dict, 3600)
        cache.set(f"user_badge:{user_id}", prefs_dict.get('equipped_badge', ''), 3600)
        cache.set(f"user_cosmetic_meta:{user_id}", meta, 3600)
    except Exception:
        pass


def _sync_prefs_caches(user_id, prefs_dict):
    snapshot = dict(prefs_dict)
    try:
        if transaction.get_connection().in_atomic_block:
            transaction.on_commit(lambda uid=user_id, data=snapshot: _write_prefs_caches(uid, data))
            return
    except Exception:
        pass
    _write_prefs_caches(user_id, snapshot)


def get_prefs_dict(user_id):
    key = _prefs_cache_key(user_id)
    try:
        cached = cache.get(key)
        if cached is not None:
            return dict(cached)
    except Exception:
        pass
    prefs = get_or_create_prefs(user_id)
    data = _prefs_to_dict(prefs)
    _sync_prefs_caches(user_id, data)
    return data


def _lock_or_create_wallet(user_id):
    wallet = RewardWallet.objects.select_for_update().filter(user_id=user_id).first()
    if wallet is None:
        RewardWallet.objects.get_or_create(user_id=user_id)
        wallet = RewardWallet.objects.select_for_update().get(user_id=user_id)
    return wallet


def get_or_create_wallet(user_id):
    wallet = RewardWallet.objects.filter(user_id=user_id).first()
    if wallet is None:
        wallet, _ = RewardWallet.objects.get_or_create(user_id=user_id)
    return wallet


def get_or_create_prefs(user_id):
    prefs = UserCosmeticPreference.objects.filter(user_id=user_id).first()
    if prefs is None:
        prefs, _ = UserCosmeticPreference.objects.get_or_create(user_id=user_id)
    return prefs


def _grant_badge_if_missing(user_id, badge_key, newly_unlocked):
    _, created = CosmeticUnlock.objects.get_or_create(
        user_id=user_id,
        category='badge',
        item_key=badge_key,
    )
    if created:
        invalidate_unlocked_cache(user_id)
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


def unlock_cosmetic_with_details(user, category, item_key, auto_equip=False):
    catalog = COSMETIC_CATALOGS.get(category)
    if not catalog or item_key not in catalog:
        raise ValueError("Invalid cosmetic item.")
    if category == 'badge':
        raise ValueError("Achievement badges cannot be purchased.")
    item = catalog[item_key]
    cost = item['cost']

    tx = None
    with transaction.atomic():
        wallet = _lock_or_create_wallet(user.id)

        already_unlocked = CosmeticUnlock.objects.filter(
            user_id=user.id, category=category, item_key=item_key
        ).exists()
        if already_unlocked or cost == 0:
            if not already_unlocked:
                CosmeticUnlock.objects.get_or_create(user_id=user.id, category=category, item_key=item_key)
                invalidate_unlocked_cache(user.id)
            newly_unlocked = False
        else:
            if wallet.balance < cost:
                raise PermissionError(f"Insufficient coins. You need {cost} coins (balance: {wallet.balance}).")

            wallet.balance -= cost
            wallet.total_spent += cost
            wallet.save(update_fields=['balance', 'total_spent', 'updated_at'])

            tx = RewardTransaction.objects.create(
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
            invalidate_unlocked_cache(user.id)
            newly_unlocked = True

    prefs_dict = None
    if auto_equip:
        prefs_dict = equip_cosmetic_item_dict(user.id, category, item_key, skip_unlock_check=True)
    return wallet, newly_unlocked, tx, prefs_dict


def unlock_cosmetic_item(user, category, item_key):
    wallet, newly_unlocked, _, _ = unlock_cosmetic_with_details(user, category, item_key, auto_equip=False)
    return wallet, newly_unlocked


_CATEGORY_FIELD_MAP = {
    'theme': ('equipped_theme', 'original'),
    'effect': ('equipped_effect', ''),
    'bubble': ('equipped_bubble', ''),
    'badge': ('equipped_badge', ''),
}


def equip_cosmetic_item_dict(user_id, category, item_key, *, skip_unlock_check=False):
    if category not in _CATEGORY_FIELD_MAP:
        raise ValueError("Invalid cosmetic category.")

    if item_key:
        catalog = COSMETIC_CATALOGS.get(category, {})
        if item_key not in catalog:
            raise ValueError("Unknown cosmetic item.")
        is_free_default = (category == 'theme' and item_key == 'original')
        if not is_free_default and not skip_unlock_check:
            unlocked = get_unlocked_by_cat(user_id)
            if item_key not in unlocked.get(category, []):
                # Double-check DB once in case cache was stale across processes
                if not CosmeticUnlock.objects.filter(user_id=user_id, category=category, item_key=item_key).exists():
                    raise PermissionError("You have not unlocked this item yet.")
                invalidate_unlocked_cache(user_id)

    field, default_val = _CATEGORY_FIELD_MAP[category]
    val = item_key or default_val
    now = timezone.now()
    updated = UserCosmeticPreference.objects.filter(user_id=user_id).update(**{
        field: val,
        'updated_at': now,
    })
    if updated == 0:
        prefs = get_or_create_prefs(user_id)
        setattr(prefs, field, val)
        prefs.save(update_fields=[field, 'updated_at'])
        prefs_dict = _prefs_to_dict(prefs)
    else:
        prefs_dict = get_prefs_dict(user_id)
        prefs_dict[field] = val
    _sync_prefs_caches(user_id, prefs_dict)
    return prefs_dict


def equip_cosmetic_item(user, category, item_key):
    prefs_dict = equip_cosmetic_item_dict(user.id, category, item_key)
    return UserCosmeticPreference(user_id=user.id, **prefs_dict)


def send_virtual_gift_by_conv_id(sender, conversation_id, recipient_id, gift_key, idempotency_key):
    gift = GIFT_MAP.get(gift_key)
    if not gift or not gift.get('available', True):
        raise ValueError("Invalid or unavailable gift.")
    cost = gift['cost']

    badge_unlocked = False
    with transaction.atomic():
        existing = GiftRecord.objects.filter(idempotency_key=idempotency_key).select_related('message').first()
        if existing:
            wallet = get_or_create_wallet(sender.id)
            return existing, existing.message, wallet, False, False

        wallet = _lock_or_create_wallet(sender.id)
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
            metadata={'gift_name': gift['name'], 'recipient_id': recipient_id, 'conversation_id': conversation_id},
        )

        msg = Message.objects.create(
            conversation_id=conversation_id,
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
        Conversation.objects.filter(id=conversation_id).update(updated_at=msg.created_at)

        record = GiftRecord.objects.create(
            sender=sender,
            recipient_id=recipient_id,
            conversation_id=conversation_id,
            message=msg,
            gift_key=gift_key,
            coin_cost=cost,
            idempotency_key=idempotency_key,
        )

        if wallet.gifts_sent_count == 5 or (
            wallet.gifts_sent_count > 5 and 'gift_master' not in get_unlocked_by_cat(sender.id).get('badge', [])
        ):
            _, badge_created = CosmeticUnlock.objects.get_or_create(
                user_id=sender.id,
                category='badge',
                item_key='gift_master',
            )
            if badge_created:
                invalidate_unlocked_cache(sender.id)
                badge_unlocked = True

        return record, msg, wallet, True, badge_unlocked


def send_virtual_gift(sender, conversation, gift_key, idempotency_key):
    recipient_id = (
        conversation.participant_2_id
        if conversation.participant_1_id == sender.id
        else conversation.participant_1_id
    )
    record, msg, wallet, created, _ = send_virtual_gift_by_conv_id(
        sender, conversation.id, recipient_id, gift_key, idempotency_key
    )
    return record, msg, wallet, created

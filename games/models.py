import uuid
from datetime import timedelta
from django.db import models
from django.conf import settings
from django.utils import timezone
from accounts.models import Conversation, Message
from .config import GAME_TYPES, INVITATION_EXPIRY_SECONDS


class GameSession(models.Model):
    STATUS_PENDING = 'PENDING'
    STATUS_ACCEPTED = 'ACCEPTED'
    STATUS_ACTIVE = 'ACTIVE'
    STATUS_COMPLETED = 'COMPLETED'
    STATUS_DECLINED = 'DECLINED'
    STATUS_CANCELLED = 'CANCELLED'
    STATUS_EXPIRED = 'EXPIRED'
    STATUS_ABANDONED = 'ABANDONED'

    STATUS_CHOICES = (
        (STATUS_PENDING, 'Pending'),
        (STATUS_ACCEPTED, 'Accepted'),
        (STATUS_ACTIVE, 'Active'),
        (STATUS_COMPLETED, 'Completed'),
        (STATUS_DECLINED, 'Declined'),
        (STATUS_CANCELLED, 'Cancelled'),
        (STATUS_EXPIRED, 'Expired'),
        (STATUS_ABANDONED, 'Abandoned'),
    )

    TERMINAL_STATUSES = {
        STATUS_COMPLETED,
        STATUS_DECLINED,
        STATUS_CANCELLED,
        STATUS_EXPIRED,
        STATUS_ABANDONED,
    }
    LIVE_STATUSES = {STATUS_PENDING, STATUS_ACCEPTED, STATUS_ACTIVE}

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    conversation = models.ForeignKey(Conversation, on_delete=models.CASCADE, related_name='game_sessions')
    game_type = models.CharField(max_length=32, choices=GAME_TYPES, db_index=True)
    status = models.CharField(max_length=16, choices=STATUS_CHOICES, default=STATUS_PENDING, db_index=True)

    initiator = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='initiated_games')
    opponent = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='invited_games')
    winner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True, related_name='won_games')
    is_draw = models.BooleanField(default=False)

    state = models.JSONField(default=dict)
    version = models.PositiveIntegerField(default=1)
    current_turn_user_id = models.BigIntegerField(null=True, blank=True)

    expires_at = models.DateTimeField(db_index=True)
    started_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    rematch_requested_by = models.JSONField(default=list)
    rematch_session_id = models.UUIDField(null=True, blank=True)
    rewards_processed = models.BooleanField(default=False)

    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created_at']
        indexes = [
            models.Index(fields=['conversation', 'status']),
            models.Index(fields=['initiator', 'status']),
            models.Index(fields=['opponent', 'status']),
            models.Index(fields=['status', 'expires_at']),
        ]

    def save(self, *args, **kwargs):
        if not self.expires_at:
            self.expires_at = timezone.now() + timedelta(seconds=INVITATION_EXPIRY_SECONDS)
        super().save(*args, **kwargs)

    def is_participant(self, user_id):
        return user_id in (self.initiator_id, self.opponent_id)

    def is_expired_pending(self):
        return self.status == self.STATUS_PENDING and timezone.now() >= self.expires_at


class GameMove(models.Model):
    session = models.ForeignKey(GameSession, on_delete=models.CASCADE, related_name='moves')
    player = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='game_moves')
    move_number = models.PositiveIntegerField()
    event_id = models.CharField(max_length=64)
    payload = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['move_number']
        constraints = [
            models.UniqueConstraint(fields=['session', 'event_id'], name='unique_game_move_event'),
            models.UniqueConstraint(fields=['session', 'move_number'], name='unique_game_move_number'),
        ]


class RewardWallet(models.Model):
    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='reward_wallet')
    balance = models.PositiveIntegerField(default=0)
    total_earned = models.PositiveIntegerField(default=0)
    total_spent = models.PositiveIntegerField(default=0)
    wins = models.PositiveIntegerField(default=0)
    losses = models.PositiveIntegerField(default=0)
    draws = models.PositiveIntegerField(default=0)
    current_win_streak = models.PositiveIntegerField(default=0)
    best_win_streak = models.PositiveIntegerField(default=0)
    games_played = models.PositiveIntegerField(default=0)
    gifts_sent_count = models.PositiveIntegerField(default=0)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f"Wallet({self.user_id}: {self.balance} coins)"


class RewardTransaction(models.Model):
    TX_EARN = 'earn'
    TX_SPEND = 'spend'
    TX_CHOICES = ((TX_EARN, 'Earn'), (TX_SPEND, 'Spend'))

    wallet = models.ForeignKey(RewardWallet, on_delete=models.CASCADE, related_name='transactions')
    tx_type = models.CharField(max_length=10, choices=TX_CHOICES, db_index=True)
    reason = models.CharField(max_length=64, db_index=True)
    amount = models.PositiveIntegerField()
    balance_after = models.PositiveIntegerField()
    idempotency_key = models.CharField(max_length=128, unique=True)
    reference_id = models.CharField(max_length=128, blank=True, default='')
    metadata = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        ordering = ['-created_at']
        indexes = [
            models.Index(fields=['wallet', '-created_at']),
        ]


class CosmeticUnlock(models.Model):
    CATEGORY_CHOICES = (
        ('theme', 'Theme'),
        ('effect', 'Message Effect'),
        ('bubble', 'Chat Bubble'),
        ('badge', 'Achievement Badge'),
    )
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='cosmetic_unlocks')
    category = models.CharField(max_length=16, choices=CATEGORY_CHOICES, db_index=True)
    item_key = models.CharField(max_length=64)
    unlocked_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['user', 'category', 'item_key'], name='unique_user_cosmetic_unlock'),
        ]


class UserCosmeticPreference(models.Model):
    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='cosmetic_prefs')
    equipped_theme = models.CharField(max_length=64, default='original')
    equipped_effect = models.CharField(max_length=64, blank=True, default='')
    equipped_bubble = models.CharField(max_length=64, blank=True, default='')
    equipped_badge = models.CharField(max_length=64, blank=True, default='')
    effects_enabled = models.BooleanField(default=True)
    updated_at = models.DateTimeField(auto_now=True)


class GiftRecord(models.Model):
    sender = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='sent_gifts')
    recipient = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='received_gifts')
    conversation = models.ForeignKey(Conversation, on_delete=models.CASCADE, related_name='gifts')
    message = models.OneToOneField(Message, on_delete=models.CASCADE, related_name='gift_record', null=True, blank=True)
    gift_key = models.CharField(max_length=64)
    coin_cost = models.PositiveIntegerField()
    idempotency_key = models.CharField(max_length=128, unique=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        ordering = ['-created_at']

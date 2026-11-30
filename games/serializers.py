from rest_framework import serializers
from accounts.serializers import ProfilePublicSerializer
from .models import GameSession, RewardWallet, RewardTransaction
from .rules import sanitize_state_for_user


class GameSessionSerializer(serializers.ModelSerializer):
    id = serializers.UUIDField(read_only=True)
    conversation_id = serializers.IntegerField(read_only=True)
    initiator_id = serializers.IntegerField(read_only=True)
    opponent_id = serializers.IntegerField(read_only=True)
    winner_id = serializers.IntegerField(read_only=True, allow_null=True)
    initiator = serializers.SerializerMethodField()
    opponent = serializers.SerializerMethodField()
    state = serializers.SerializerMethodField()

    class Meta:
        model = GameSession
        fields = [
            'id', 'conversation_id', 'game_type', 'status',
            'initiator_id', 'opponent_id', 'winner_id', 'is_draw',
            'initiator', 'opponent',
            'state', 'version', 'current_turn_user_id',
            'expires_at', 'started_at', 'completed_at',
            'rematch_requested_by', 'rematch_session_id', 'created_at',
        ]

    def get_initiator(self, obj):
        p = getattr(obj.initiator, 'profile', None)
        return ProfilePublicSerializer(p).data if p else {'display_name': obj.initiator.username}

    def get_opponent(self, obj):
        p = getattr(obj.opponent, 'profile', None)
        return ProfilePublicSerializer(p).data if p else {'display_name': obj.opponent.username}

    def get_state(self, obj):
        viewer_id = self.context.get('viewer_id')
        return sanitize_state_for_user(obj, viewer_id)


class RewardWalletSerializer(serializers.ModelSerializer):
    class Meta:
        model = RewardWallet
        fields = [
            'balance', 'total_earned', 'total_spent',
            'wins', 'losses', 'draws',
            'current_win_streak', 'best_win_streak',
            'games_played', 'gifts_sent_count', 'updated_at',
        ]


class RewardTransactionSerializer(serializers.ModelSerializer):
    class Meta:
        model = RewardTransaction
        fields = [
            'id', 'tx_type', 'reason', 'amount', 'balance_after',
            'reference_id', 'metadata', 'created_at',
        ]

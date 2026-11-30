from django.urls import path
from .views import (
    GameInviteView,
    ConversationActiveGameView,
    GameSessionDetailView,
    GameAcceptView,
    GameDeclineView,
    GameCancelView,
    GameAbandonView,
    GameMoveView,
    GameRematchView,
    RewardWalletView,
    CosmeticUnlockView,
    CosmeticEquipView,
    EffectsToggleView,
    SendGiftView,
)

urlpatterns = [
    path('invite/', GameInviteView.as_view(), name='game-invite'),
    path('conversations/<int:conversation_id>/active/', ConversationActiveGameView.as_view(), name='game-conversation-active'),
    path('<uuid:session_id>/', GameSessionDetailView.as_view(), name='game-detail'),
    path('<uuid:session_id>/accept/', GameAcceptView.as_view(), name='game-accept'),
    path('<uuid:session_id>/decline/', GameDeclineView.as_view(), name='game-decline'),
    path('<uuid:session_id>/cancel/', GameCancelView.as_view(), name='game-cancel'),
    path('<uuid:session_id>/abandon/', GameAbandonView.as_view(), name='game-abandon'),
    path('<uuid:session_id>/move/', GameMoveView.as_view(), name='game-move'),
    path('<uuid:session_id>/rematch/', GameRematchView.as_view(), name='game-rematch'),

    # Rewards, Cosmetics & Virtual Gifts
    path('rewards/wallet/', RewardWalletView.as_view(), name='rewards-wallet'),
    path('rewards/cosmetics/unlock/', CosmeticUnlockView.as_view(), name='rewards-cosmetics-unlock'),
    path('rewards/cosmetics/equip/', CosmeticEquipView.as_view(), name='rewards-cosmetics-equip'),
    path('rewards/effects/toggle/', EffectsToggleView.as_view(), name='rewards-effects-toggle'),
    path('rewards/gifts/send/', SendGiftView.as_view(), name='rewards-gifts-send'),
]

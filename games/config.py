"""
Central configuration for LYNQO Multiplayer Games, Rewards, Gifts, and Cosmetics.
All coin values are purely virtual, non-transferable, and server-authoritative.
"""

import os

INVITATION_EXPIRY_SECONDS = 120
GAMES_ENABLED = os.getenv('LYNQO_GAMES_ENABLED', 'True').lower() in ('true', '1', 't')

GAME_TYPES = (
    ('tic_tac_toe', 'Tic Tac Toe'),
    ('would_you_rather', 'Would You Rather?'),
    ('word_guessing', 'Word Guessing'),
    ('rock_paper_scissors', 'Rock Paper Scissors'),
    ('know_me', 'How Well Do You Know Me?'),
)

COMPETITIVE_GAMES = {'tic_tac_toe', 'word_guessing', 'rock_paper_scissors', 'know_me'}
COOPERATIVE_GAMES = {'would_you_rather'}

REWARD_CONFIG = {
    'competitive_win': 10,
    'competitive_draw': 5,
    'competitive_loss': 2,
    'streak_5_bonus': 25,
    'perfect_know_me_bonus': 20,
    'would_you_rather_complete': 5,
    # Anti-abuse limits
    'min_game_duration_seconds': 5,
    'max_rewarded_games_per_hour': 20,
    'max_rewarded_games_per_pair_per_hour': 10,
}

GIFT_CATALOG = [
    {'key': 'rose', 'name': 'Rose', 'cost': 5, 'emoji': '🌹', 'animation': 'pulse', 'available': True},
    {'key': 'heart', 'name': 'Heart', 'cost': 10, 'emoji': '💖', 'animation': 'beat', 'available': True},
    {'key': 'chocolate', 'name': 'Chocolate', 'cost': 15, 'emoji': '🍫', 'animation': 'bounce', 'available': True},
    {'key': 'teddy_bear', 'name': 'Teddy Bear', 'cost': 20, 'emoji': '🧸', 'animation': 'wiggle', 'available': True},
    {'key': 'crown', 'name': 'Crown', 'cost': 30, 'emoji': '👑', 'animation': 'shimmer', 'available': True},
    {'key': 'diamond', 'name': 'Diamond', 'cost': 50, 'emoji': '💎', 'animation': 'sparkle', 'available': True},
    {'key': 'golden_heart', 'name': 'Golden Heart', 'cost': 75, 'emoji': '💛', 'animation': 'glow', 'available': True},
    {'key': 'galaxy_gift', 'name': 'Galaxy Gift', 'cost': 100, 'emoji': '🌌', 'animation': 'orbit', 'available': True},
]

GIFT_MAP = {g['key']: g for g in GIFT_CATALOG}

COSMETIC_THEMES = [
    {'key': 'original', 'name': 'Original LYNQO', 'cost': 0, 'preview': ['#8B68F6', '#EC6EB8']},
    {'key': 'midnight_blue', 'name': 'Midnight Blue', 'cost': 20, 'preview': ['#1E3A8A', '#38BDF8']},
    {'key': 'rose_pink', 'name': 'Rose Pink', 'cost': 20, 'preview': ['#BE185D', '#FB7185']},
    {'key': 'golden_glass', 'name': 'Golden Glass', 'cost': 35, 'preview': ['#B45309', '#FBBF24']},
    {'key': 'aurora', 'name': 'Aurora', 'cost': 40, 'preview': ['#059669', '#38BDF8']},
    {'key': 'purple_galaxy', 'name': 'Purple Galaxy', 'cost': 50, 'preview': ['#5B21B6', '#C084FC']},
    {'key': 'silver_glass', 'name': 'Silver Glass', 'cost': 30, 'preview': ['#475569', '#CBD5E1']},
]

COSMETIC_EFFECTS = [
    {'key': 'floating_hearts', 'name': 'Floating Hearts', 'cost': 15, 'emoji': '💕'},
    {'key': 'sparkles', 'name': 'Sparkles', 'cost': 20, 'emoji': '✨'},
    {'key': 'golden_glow', 'name': 'Golden Glow', 'cost': 25, 'emoji': '🌟'},
    {'key': 'confetti', 'name': 'Confetti', 'cost': 30, 'emoji': '🎊'},
    {'key': 'shooting_stars', 'name': 'Shooting Stars', 'cost': 40, 'emoji': '🌠'},
    {'key': 'fire_effect', 'name': 'Fire Effect', 'cost': 50, 'emoji': '🔥'},
]

COSMETIC_BUBBLES = [
    {'key': 'glass_bubble', 'name': 'Glass Bubble', 'cost': 20},
    {'key': 'golden_bubble', 'name': 'Golden Bubble', 'cost': 25},
    {'key': 'gradient_bubble', 'name': 'Gradient Bubble', 'cost': 30},
    {'key': 'heart_bubble', 'name': 'Heart Bubble', 'cost': 35},
    {'key': 'galaxy_bubble', 'name': 'Galaxy Bubble', 'cost': 50},
]

ACHIEVEMENT_BADGES = [
    {'key': 'first_victory', 'name': 'First Victory', 'description': 'Win your first competitive game', 'emoji': '🏆'},
    {'key': 'game_master', 'name': 'Game Master', 'description': 'Win 10 competitive games', 'emoji': '🎮'},
    {'key': 'word_wizard', 'name': 'Word Wizard', 'description': 'Win a Word Guessing game', 'emoji': '🪄'},
    {'key': 'perfect_match', 'name': 'Perfect Match', 'description': 'Achieve 100% in How Well Do You Know Me?', 'emoji': '💯'},
    {'key': 'winning_streak', 'name': 'Winning Streak', 'description': 'Win 5 competitive games in a row', 'emoji': '🔥'},
    {'key': 'gift_master', 'name': 'Gift Master', 'description': 'Send 5 virtual gifts in chat', 'emoji': '🎁'},
]

COSMETIC_CATALOGS = {
    'theme': {item['key']: item for item in COSMETIC_THEMES},
    'effect': {item['key']: item for item in COSMETIC_EFFECTS},
    'bubble': {item['key']: item for item in COSMETIC_BUBBLES},
    'badge': {item['key']: item for item in ACHIEVEMENT_BADGES},
}

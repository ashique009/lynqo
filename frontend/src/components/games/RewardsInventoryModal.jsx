import React, { useState, useEffect } from 'react';
import { X, Coins, Trophy, Palette, Sparkles, MessageCircle, Award, Gift } from 'lucide-react';
import { useCosmetics, BADGE_META, DEFAULT_CATALOGS } from '../../context/CosmeticsContext';

const TABS = [
  { key: 'themes', label: 'Themes', icon: Palette },
  { key: 'effects', label: 'Effects', icon: Sparkles },
  { key: 'bubbles', label: 'Bubbles', icon: MessageCircle },
  { key: 'badges', label: 'Badges', icon: Award },
  { key: 'history', label: 'History', icon: Coins },
];

export default function RewardsInventoryModal({ isOpen, onClose, onToast }) {
  const {
    wallet,
    effectiveBalance,
    preferences,
    unlocked,
    transactions,
    catalogs,
    loaded,
    refreshWallet,
    equipCosmetic,
    unlockCosmetic,
    toggleEffects,
  } = useCosmetics();
  const [activeTab, setActiveTab] = useState('themes');
  const [unlockingKey, setUnlockingKey] = useState(null);

  useEffect(() => {
    if (isOpen) {
      // Stale-while-revalidate: renders immediately from cache and skips redundant refetches within 15s
      refreshWallet();
    }
  }, [isOpen, refreshWallet]);

  if (!isOpen) return null;

  const displayBalance = wallet ? effectiveBalance : 0;

  const handleUnlockAndEquip = async (category, itemKey, isUnlocked, itemCost = 0) => {
    if (isUnlocked) {
      // Instant optimistic switching for already-unlocked cosmetics (< 50ms)
      equipCosmetic(category, itemKey, {
        onError: (msg) => onToast?.(msg, 'error'),
      });
      onToast?.('Equipped!', 'success');
      return;
    }

    if (loaded && displayBalance < itemCost) {
      onToast?.(`You need ${itemCost} coins (balance: ${displayBalance}).`, 'error');
      return;
    }

    const key = `${category}:${itemKey}`;
    setUnlockingKey(key);
    try {
      await unlockCosmetic(category, itemKey, { autoEquip: true });
      onToast?.('Unlocked & equipped!', 'success');
    } catch (err) {
      onToast?.(err?.message || 'Action failed.', 'error');
    } finally {
      setUnlockingKey((prev) => (prev === key ? null : prev));
    }
  };

  const handleUnequip = (category) => {
    equipCosmetic(category, '', {
      onError: (msg) => onToast?.(msg, 'error'),
    });
  };

  const handleToggleEffects = () => {
    toggleEffects({
      onError: (msg) => onToast?.(msg, 'error'),
    });
  };

  const resolvedCatalogs = catalogs || DEFAULT_CATALOGS;
  const themes = resolvedCatalogs.themes || DEFAULT_CATALOGS.themes;
  const effects = resolvedCatalogs.effects || DEFAULT_CATALOGS.effects;
  const bubbles = resolvedCatalogs.bubbles || DEFAULT_CATALOGS.bubbles;
  const badges = resolvedCatalogs.badges || DEFAULT_CATALOGS.badges;
  const gifts = resolvedCatalogs.gifts || DEFAULT_CATALOGS.gifts;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-sm" role="dialog" aria-label="LYNQO Rewards Inventory">
      <div className="liquid-glass-sheet w-full max-w-lg rounded-3xl border border-white/20 overflow-hidden flex flex-col max-h-[85dvh]">
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-white/10 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Trophy className="w-5 h-5 text-amber-300" />
            <h2 className="text-base font-bold text-white">LYNQO Rewards</h2>
          </div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-500/15 border border-amber-400/25 text-amber-300 text-xs font-bold">
              <Coins className="w-3.5 h-3.5" />
              {displayBalance}
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close rewards"
              className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-[#C4B8D4] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Stats Strip */}
        <div className="grid grid-cols-4 gap-2 px-4 py-2.5 bg-white/[0.03] border-b border-white/10 text-center">
          <div>
            <div className="text-sm font-bold text-white">{wallet?.wins ?? 0}</div>
            <div className="text-[10px] text-[#A99BB8]">Wins</div>
          </div>
          <div>
            <div className="text-sm font-bold text-white">{wallet?.draws ?? 0}</div>
            <div className="text-[10px] text-[#A99BB8]">Draws</div>
          </div>
          <div>
            <div className="text-sm font-bold text-white">{wallet?.losses ?? 0}</div>
            <div className="text-[10px] text-[#A99BB8]">Losses</div>
          </div>
          <div>
            <div className="text-sm font-bold text-amber-300">{wallet?.current_win_streak ?? 0}</div>
            <div className="text-[10px] text-[#A99BB8]">Streak</div>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 px-3 py-2 border-b border-white/10 overflow-x-auto shrink-0">
          {TABS.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setActiveTab(t.key)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors ${
                  active ? 'bg-[#8B68F6]/30 text-white border border-[#A78BFA]/40' : 'text-[#C4B8D4] hover:bg-white/10'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {/* Content */}
        <div className="p-4 overflow-y-auto space-y-3 flex-1">
          {activeTab === 'themes' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {themes.map((item) => {
                const isUnlocked = item.cost === 0 || (unlocked.theme || []).includes(item.key);
                const isEquipped = preferences.equipped_theme === item.key;
                return (
                  <div key={item.key} className="p-3 rounded-2xl bg-white/[0.05] border border-white/10 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="w-7 h-7 rounded-full border border-white/25 shrink-0"
                        style={{ background: `linear-gradient(135deg, ${item.preview?.[0] || '#8B68F6'}, ${item.preview?.[1] || '#EC6EB8'})` }}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate">{item.name}</div>
                        <div className="text-[10px] text-amber-300">{isUnlocked ? 'Unlocked' : `${item.cost} coins`}</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={unlockingKey === `theme:${item.key}` || isEquipped}
                      onClick={() => handleUnlockAndEquip('theme', item.key, isUnlocked, item.cost)}
                      className={`px-2.5 py-1.5 rounded-xl text-[11px] font-semibold shrink-0 cursor-pointer active:scale-95 transition-transform ${
                        isEquipped ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/10 hover:bg-white/20 text-white'
                      }`}
                    >
                      {isEquipped ? 'Equipped' : unlockingKey === `theme:${item.key}` ? 'Unlocking...' : isUnlocked ? 'Equip' : 'Unlock'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {activeTab === 'effects' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between p-3 rounded-2xl bg-white/[0.05] border border-white/10">
                <span className="text-xs font-medium text-white">Play incoming message effects</span>
                <button
                  type="button"
                  onClick={handleToggleEffects}
                  className={`px-3 py-1 rounded-full text-xs font-semibold cursor-pointer ${
                    preferences.effects_enabled ? 'bg-emerald-500/25 text-emerald-300' : 'bg-white/10 text-[#C4B8D4]'
                  }`}
                >
                  {preferences.effects_enabled ? 'Enabled' : 'Disabled'}
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {effects.map((item) => {
                  const isUnlocked = (unlocked.effect || []).includes(item.key);
                  const isEquipped = preferences.equipped_effect === item.key;
                  return (
                    <div key={item.key} className="p-3 rounded-2xl bg-white/[0.05] border border-white/10 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xl">{item.emoji}</span>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-white truncate">{item.name}</div>
                          <div className="text-[10px] text-amber-300">{isUnlocked ? 'Unlocked' : `${item.cost} coins`}</div>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={unlockingKey === `effect:${item.key}`}
                        onClick={() => isEquipped ? handleUnequip('effect') : handleUnlockAndEquip('effect', item.key, isUnlocked, item.cost)}
                        className={`px-2.5 py-1.5 rounded-xl text-[11px] font-semibold shrink-0 cursor-pointer active:scale-95 transition-transform ${
                          isEquipped ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/10 hover:bg-white/20 text-white'
                        }`}
                      >
                        {isEquipped ? 'Remove' : unlockingKey === `effect:${item.key}` ? 'Unlocking...' : isUnlocked ? 'Equip' : 'Unlock'}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === 'bubbles' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {bubbles.map((item) => {
                const isUnlocked = (unlocked.bubble || []).includes(item.key);
                const isEquipped = preferences.equipped_bubble === item.key;
                return (
                  <div key={item.key} className="p-3 rounded-2xl bg-white/[0.05] border border-white/10 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className={`w-8 h-5 rounded-full chat-bubble-${item.key} shrink-0`} />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate">{item.name}</div>
                        <div className="text-[10px] text-amber-300">{isUnlocked ? 'Unlocked' : `${item.cost} coins`}</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={unlockingKey === `bubble:${item.key}`}
                      onClick={() => isEquipped ? handleUnequip('bubble') : handleUnlockAndEquip('bubble', item.key, isUnlocked, item.cost)}
                      className={`px-2.5 py-1.5 rounded-xl text-[11px] font-semibold shrink-0 cursor-pointer active:scale-95 transition-transform ${
                        isEquipped ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/10 hover:bg-white/20 text-white'
                      }`}
                    >
                      {isEquipped ? 'Remove' : unlockingKey === `bubble:${item.key}` ? 'Unlocking...' : isUnlocked ? 'Equip' : 'Unlock'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {activeTab === 'badges' && (
            <div className="space-y-2">
              {badges.map((b) => {
                const isUnlocked = (unlocked.badge || []).includes(b.key);
                const isEquipped = preferences.equipped_badge === b.key;
                const meta = BADGE_META[b.key] || b;
                return (
                  <div key={b.key} className="p-3 rounded-2xl bg-white/[0.05] border border-white/10 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className={`text-xl ${isUnlocked ? '' : 'grayscale opacity-40'}`}>{meta.emoji}</span>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white">{b.name}</div>
                        <div className="text-[11px] text-[#A99BB8]">{b.description}</div>
                      </div>
                    </div>
                    {isUnlocked ? (
                      <button
                        type="button"
                        onClick={() => isEquipped ? handleUnequip('badge') : handleUnlockAndEquip('badge', b.key, true)}
                        className={`px-2.5 py-1.5 rounded-xl text-[11px] font-semibold shrink-0 cursor-pointer ${
                          isEquipped ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/10 hover:bg-white/20 text-white'
                        }`}
                      >
                        {isEquipped ? 'Equipped' : 'Equip'}
                      </button>
                    ) : (
                      <span className="text-[10px] text-[#93889D] shrink-0">Locked</span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {activeTab === 'history' && (
            <div className="space-y-2">
              {gifts.length > 0 && (
                <div className="p-3 rounded-2xl bg-white/[0.04] border border-white/10 mb-2">
                  <div className="text-xs font-semibold text-white flex items-center gap-1.5 mb-2">
                    <Gift className="w-3.5 h-3.5 text-[#F472B6]" />
                    Available Chat Gifts
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {gifts.map((g) => (
                      <span key={g.key} className="px-2 py-1 rounded-lg bg-white/[0.06] text-[11px] text-[#E9D5FF]">
                        {g.emoji} {g.name} ({g.cost})
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {transactions.length === 0 ? (
                <p className="text-center text-xs text-[#A99BB8] py-6">No coin transactions yet. Play a game to earn coins!</p>
              ) : (
                transactions.map((tx) => (
                  <div key={tx.id} className="px-3 py-2 rounded-xl bg-white/[0.04] border border-white/10 flex items-center justify-between text-xs">
                    <div>
                      <div className="font-medium text-white capitalize">{tx.reason.replace(/_/g, ' ')}</div>
                      <div className="text-[10px] text-[#A99BB8]">{new Date(tx.created_at).toLocaleString()}</div>
                    </div>
                    <span className={`font-bold ${tx.tx_type === 'earn' ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {tx.tx_type === 'earn' ? '+' : '-'}{tx.amount}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

import React, { useState } from 'react';
import { Coins, X, Gift } from 'lucide-react';
import { useCosmetics } from '../../context/CosmeticsContext';

const FALLBACK_GIFTS = [
  { key: 'rose', name: 'Rose', cost: 5, emoji: '🌹' },
  { key: 'heart', name: 'Heart', cost: 10, emoji: '💖' },
  { key: 'chocolate', name: 'Chocolate', cost: 15, emoji: '🍫' },
  { key: 'teddy_bear', name: 'Teddy Bear', cost: 20, emoji: '🧸' },
  { key: 'crown', name: 'Crown', cost: 30, emoji: '👑' },
  { key: 'diamond', name: 'Diamond', cost: 50, emoji: '💎' },
  { key: 'golden_heart', name: 'Golden Heart', cost: 75, emoji: '💛' },
  { key: 'galaxy_gift', name: 'Galaxy Gift', cost: 100, emoji: '🌌' },
];

export default function GiftDrawer({
  isOpen,
  onClose,
  gifts,
  balance,
  onSendGift,
  onOpenGames,
}) {
  const { wallet, catalogs } = useCosmetics();
  const resolvedGifts = gifts || catalogs?.gifts;
  const resolvedBalance = balance ?? wallet?.balance ?? 0;
  const [sendingKey, setSendingKey] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  if (!isOpen) return null;

  const catalog = resolvedGifts && resolvedGifts.length > 0 ? resolvedGifts : FALLBACK_GIFTS;

  const handlePick = async (gift) => {
    if (resolvedBalance < gift.cost) {
      setErrorMsg(`You need ${gift.cost} coins for ${gift.name}. Play games with your partner to earn more!`);
      return;
    }
    setErrorMsg('');
    setSendingKey(gift.key);
    try {
      await onSendGift(gift.key);
      onClose();
    } catch (err) {
      setErrorMsg(err?.message || 'Could not send gift.');
    } finally {
      setSendingKey(null);
    }
  };

  return (
    <div
      className="liquid-glass-sheet border-t border-white/15 px-3 sm:px-4 py-3 z-30"
      role="dialog"
      aria-label="Virtual Gifts"
    >
      <div className="flex items-center justify-between mb-2.5">
        <div className="flex items-center gap-2">
          <Gift className="w-4 h-4 text-[#F472B6]" />
          <span className="text-xs font-semibold text-white">Send a Virtual Gift</span>
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/25 text-amber-300 text-[11px] font-semibold">
            <Coins className="w-3 h-3" />
            {resolvedBalance}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close gift drawer"
          className="w-7 h-7 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-[#C4B8D4] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {errorMsg && (
        <div className="mb-2.5 px-3 py-2 rounded-xl bg-amber-500/15 border border-amber-400/30 text-amber-200 text-xs flex items-center justify-between gap-2">
          <span>{errorMsg}</span>
          {onOpenGames && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenGames();
              }}
              className="px-2 py-1 rounded-lg bg-amber-400/20 text-amber-200 font-semibold shrink-0 cursor-pointer"
            >
              Play Games
            </button>
          )}
        </div>
      )}

      <div className="grid grid-cols-4 gap-2">
        {catalog.map((g) => {
          const affordable = resolvedBalance >= g.cost;
          const isSending = sendingKey === g.key;
          return (
            <button
              key={g.key}
              type="button"
              disabled={isSending}
              onClick={() => handlePick(g)}
              className={`p-2 rounded-2xl border flex flex-col items-center gap-1 transition-all cursor-pointer min-h-[68px] ${
                affordable
                  ? 'bg-white/[0.07] hover:bg-white/15 active:scale-95 border-white/15'
                  : 'bg-white/[0.03] border-white/10 opacity-60'
              }`}
            >
              <span className="text-2xl leading-none" aria-hidden="true">{g.emoji}</span>
              <span className="text-[11px] font-medium text-white truncate max-w-full">{g.name}</span>
              <span className="text-[10px] text-amber-300 font-semibold inline-flex items-center gap-0.5">
                <Coins className="w-2.5 h-2.5" />
                {g.cost}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

import React, { useState } from 'react';
import { Coins, X, Gift } from 'lucide-react';
import { DEFAULT_CATALOGS, useCosmeticsWallet } from '../../context/CosmeticsContext';

function GiftDrawer({
  isOpen,
  onClose,
  gifts,
  balance,
  onSendGift,
  onOpenGames,
}) {
  const { effectiveBalance, wallet, catalogs, loaded } = useCosmeticsWallet();
  const resolvedGifts = gifts || catalogs?.gifts;
  const resolvedBalance = balance ?? (wallet ? effectiveBalance : 0);
  const [errorMsg, setErrorMsg] = useState('');

  if (!isOpen) return null;

  const catalog = resolvedGifts && resolvedGifts.length > 0 ? resolvedGifts : DEFAULT_CATALOGS.gifts;
  const canCheckBalance = balance !== undefined || loaded || wallet !== null;

  const handlePick = (gift) => {
    if (canCheckBalance && resolvedBalance < gift.cost) {
      setErrorMsg(`You need ${gift.cost} coins for ${gift.name}. Play games with your partner to earn more!`);
      return;
    }
    setErrorMsg('');
    onClose();
    onSendGift?.(gift);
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
          const affordable = !canCheckBalance || resolvedBalance >= g.cost;
          return (
            <button
              key={g.key}
              type="button"
              onClick={() => handlePick(g)}
              className={`p-2 rounded-2xl border flex flex-col items-center gap-1 transition-transform duration-100 cursor-pointer min-h-[68px] ${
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

export default React.memo(GiftDrawer);

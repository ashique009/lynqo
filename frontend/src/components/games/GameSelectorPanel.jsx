import React from 'react';
import { Grid3X3, HeartHandshake, Type, Scissors, Brain, Trophy, X, Coins } from 'lucide-react';
import { useCosmetics } from '../../context/CosmeticsContext';

export const GAMES_META = [
  { key: 'tic_tac_toe', name: 'Tic Tac Toe', desc: 'Classic 3×3', icon: Grid3X3, color: 'from-violet-500/30 to-purple-500/20 text-violet-300' },
  { key: 'would_you_rather', name: 'Would You Rather?', desc: 'Co-op 10 picks', icon: HeartHandshake, color: 'from-pink-500/30 to-rose-500/20 text-pink-300' },
  { key: 'word_guessing', name: 'Word Guessing', desc: 'Secret word duel', icon: Type, color: 'from-amber-500/30 to-orange-500/20 text-amber-300' },
  { key: 'rock_paper_scissors', name: 'Rock Paper Scissors', desc: 'Best of 5', icon: Scissors, color: 'from-sky-500/30 to-cyan-500/20 text-sky-300' },
  { key: 'know_me', name: 'How Well Do You Know Me?', desc: '10-question quiz', icon: Brain, color: 'from-emerald-500/30 to-teal-500/20 text-emerald-300' },
];

export default function GameSelectorPanel({
  isOpen,
  onClose,
  onSelectGame,
  onOpenRewards,
  coinBalance,
  hasActiveSession = false,
  isInviting = false,
}) {
  const { wallet } = useCosmetics();
  const resolvedBalance = coinBalance ?? wallet?.balance ?? 0;
  if (!isOpen) return null;

  return (
    <div
      className="liquid-glass-sheet border-b border-white/15 px-3 sm:px-4 py-3 z-20 shrink-0 transition-all duration-200 origin-top"
      role="region"
      aria-label="Games and rewards panel"
    >
      <div className="flex items-center justify-between mb-2.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-[#E9D5FF]">
            Play Together
          </span>
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/25 text-amber-300 text-[11px] font-semibold">
            <Coins className="w-3 h-3" />
            {resolvedBalance}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenRewards();
            }}
            className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 text-xs font-medium text-[#E9D5FF] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <Trophy className="w-3.5 h-3.5 text-amber-300" />
            <span>Rewards</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close games panel"
            className="w-7 h-7 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-[#C4B8D4] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        {GAMES_META.map((g) => {
          const Icon = g.icon;
          return (
            <button
              key={g.key}
              type="button"
              disabled={hasActiveSession || isInviting}
              onClick={() => onSelectGame(g.key)}
              className="p-2.5 rounded-2xl bg-white/[0.06] hover:bg-white/15 active:scale-[0.97] border border-white/10 text-left transition-all flex sm:flex-col items-center sm:items-start gap-2.5 sm:gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed min-h-[52px]"
            >
              <div className={`w-8 h-8 rounded-xl bg-gradient-to-br ${g.color} flex items-center justify-center shrink-0`}>
                <Icon className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white truncate">{g.name}</div>
                <div className="text-[10px] text-[#A99BB8] truncate">{g.desc}</div>
              </div>
            </button>
          );
        })}
      </div>

      {hasActiveSession && (
        <p className="text-[11px] text-amber-300 mt-2 text-center">
          Finish or exit your current game session before starting a new one.
        </p>
      )}
    </div>
  );
}

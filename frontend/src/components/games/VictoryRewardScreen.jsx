import React from 'react';
import { Coins, RotateCcw, MessageSquare, Sparkles } from 'lucide-react';
import { BADGE_META } from '../../context/CosmeticsContext';

export default function VictoryRewardScreen({
  session,
  currentUserId,
  reward,
  onRematch,
  onBackToChat,
  isRequestingRematch,
}) {
  const state = session.state || {};
  const isCoop = session.game_type === 'would_you_rather';
  const iWon = session.winner_id === currentUserId;
  const oppId = session.initiator_id === currentUserId ? session.opponent_id : session.initiator_id;
  const oppProfile = session.initiator_id === currentUserId ? session.opponent : session.initiator;
  const myProfile = session.initiator_id === currentUserId ? session.initiator : session.opponent;

  const rematchBy = session.rematch_requested_by || [];
  const iRequested = rematchBy.includes(currentUserId);
  const oppRequested = rematchBy.includes(oppId);

  let headline = 'Game Complete!';
  if (isCoop) {
    headline = `${state.match_percentage ?? 0}% In Sync!`;
  } else if (session.is_draw) {
    headline = "It's a Draw!";
  } else if (iWon) {
    headline = 'You Won!';
  } else {
    headline = `${oppProfile?.display_name || 'Opponent'} Won!`;
  }

  let scoreSummary = '';
  if (isCoop) {
    scoreSummary = `${state.match_count || 0} of ${state.total_rounds || 10} matching picks`;
  } else if (state.scores) {
    const myS = state.scores[String(currentUserId)] ?? 0;
    const oppS = state.scores[String(oppId)] ?? 0;
    scoreSummary = `${myProfile?.display_name || 'You'} ${myS} — ${oppS} ${oppProfile?.display_name || 'Partner'}`;
  }

  return (
    <div className="flex flex-col items-center text-center gap-4 py-3 px-2">
      {/* Lightweight SVG Trophy */}
      <div className="lynqo-trophy-pop w-16 h-16 rounded-2xl bg-gradient-to-br from-amber-400/25 to-purple-500/25 border border-amber-300/35 flex items-center justify-center shadow-lg">
        <svg viewBox="0 0 24 24" className="w-9 h-9 text-amber-300" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6" />
          <path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18" />
          <path d="M4 22h16" />
          <path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22" />
          <path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22" />
          <path d="M18 2H6v7a6 6 0 0 0 12 0V2Z" />
        </svg>
      </div>

      <div>
        <h3 className="text-xl font-bold text-white">{headline}</h3>
        {scoreSummary && <p className="text-xs text-[#C4B8D4] mt-1">{scoreSummary}</p>}
      </div>

      {reward && (
        <div className="w-full max-w-xs rounded-2xl bg-amber-500/10 border border-amber-400/25 p-3 space-y-1.5">
          <div className="flex items-center justify-center gap-1.5 text-amber-300 font-bold text-base">
            <Coins className="w-4 h-4" />
            <span>+{reward.coins_earned || 0} LYNQO Coins</span>
          </div>
          {reward.breakdown?.length > 0 && (
            <div className="text-[11px] text-[#E9D5FF] space-y-0.5">
              {reward.breakdown.map((b, i) => (
                <div key={i} className="flex justify-between px-2">
                  <span>{b.reason}</span>
                  <span className="text-amber-300 font-semibold">+{b.amount}</span>
                </div>
              ))}
            </div>
          )}
          {reward.new_badges?.length > 0 && (
            <div className="pt-1.5 border-t border-amber-400/20 flex flex-wrap justify-center gap-1.5">
              {reward.new_badges.map((nb, i) => {
                const meta = BADGE_META[nb.key] || { name: nb.key, emoji: '🏅' };
                return (
                  <span key={i} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/10 text-[11px] text-white font-medium">
                    <Sparkles className="w-3 h-3 text-amber-300" />
                    {meta.emoji} {meta.name}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-2 w-full max-w-xs pt-1">
        <button
          type="button"
          disabled={iRequested || isRequestingRematch}
          onClick={onRematch}
          className="flex-1 py-2.5 px-4 rounded-xl liquid-glass-send text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
        >
          <RotateCcw className="w-4 h-4" />
          <span>
            {iRequested
              ? 'Waiting for Partner...'
              : oppRequested
              ? 'Accept Rematch'
              : 'Play Again'}
          </span>
        </button>

        <button
          type="button"
          onClick={onBackToChat}
          className="flex-1 py-2.5 px-4 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
        >
          <MessageSquare className="w-4 h-4" />
          <span>Back to Chat</span>
        </button>
      </div>
    </div>
  );
}

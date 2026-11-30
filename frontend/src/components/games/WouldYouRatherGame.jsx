import React from 'react';
import { HeartHandshake, CheckCircle2 } from 'lucide-react';

export default function WouldYouRatherGame({ session, currentUserId, onMove, isSubmitting, optimisticMove }) {
  const state = session.state || {};
  const q = state.current_question;
  const roundIdx = state.round_index || 0;
  const totalRounds = state.total_rounds || 10;
  const history = state.history || [];
  const lastReveal = history.length > 0 ? history[history.length - 1] : null;
  const oppId = session.initiator_id === currentUserId ? session.opponent_id : session.initiator_id;

  return (
    <div className="flex flex-col gap-3 w-full max-w-md mx-auto py-1">
      <div className="flex items-center justify-between text-xs text-[#C4B8D4]">
        <span className="inline-flex items-center gap-1.5 font-medium text-[#E9D5FF]">
          <HeartHandshake className="w-4 h-4 text-[#F472B6]" />
          Question {Math.min(roundIdx + 1, totalRounds)} of {totalRounds}
        </span>
        <span>Matches: <strong className="text-white">{state.match_count || 0}</strong></span>
      </div>

      {lastReveal && (
        <div className={`rounded-2xl p-3 border text-xs ${
          lastReveal.matched
            ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-200'
            : 'bg-white/[0.06] border-white/15 text-[#E9D5FF]'
        }`}>
          <div className="font-semibold mb-1">
            Round {lastReveal.round}: {lastReveal.matched ? 'You both matched!' : 'Different picks'}
          </div>
          <div className="grid grid-cols-2 gap-2 text-[11px] opacity-90">
            <div>You: <strong className="text-white">{lastReveal.answers?.[String(currentUserId)] === 'A' ? lastReveal.option_a : lastReveal.option_b}</strong></div>
            <div>Partner: <strong className="text-white">{lastReveal.answers?.[String(oppId)] === 'A' ? lastReveal.option_a : lastReveal.option_b}</strong></div>
          </div>
        </div>
      )}

      {q && session.status === 'ACTIVE' && (
        <div className="space-y-2.5">
          <div className="text-center text-sm font-semibold text-white">Would you rather...</div>
          {['A', 'B'].map((optKey) => {
            const text = optKey === 'A' ? q.option_a : q.option_b;
            const selected = (state.my_choice || optimisticMove?.choice) === optKey;
            const disabled = state.my_submitted || Boolean(optimisticMove?.choice) || isSubmitting;
            return (
              <button
                key={optKey}
                type="button"
                disabled={disabled}
                onClick={() => onMove({ choice: optKey })}
                className={`w-full p-3.5 rounded-2xl text-left text-sm font-medium transition-all flex items-center justify-between gap-2 min-h-[54px] ${
                  selected
                    ? 'bg-[#8B68F6]/35 border-2 border-[#A78BFA] text-white'
                    : disabled
                    ? 'bg-white/[0.04] border border-white/10 text-[#C4B8D4] opacity-75'
                    : 'bg-white/[0.08] hover:bg-white/15 active:scale-[0.99] border border-white/15 text-white cursor-pointer'
                }`}
              >
                <span>{text}</span>
                {selected && <CheckCircle2 className="w-4 h-4 text-[#A78BFA] shrink-0" />}
              </button>
            );
          })}

          {state.my_submitted && (
            <p className="text-center text-xs text-[#C4B8D4] pt-1">
              {state.opponent_submitted ? 'Revealing answers...' : 'Waiting for partner to choose...'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

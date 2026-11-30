import React from 'react';

const CHOICES = [
  { key: 'rock', label: 'Rock', emoji: '🪨' },
  { key: 'paper', label: 'Paper', emoji: '📄' },
  { key: 'scissors', label: 'Scissors', emoji: '✂️' },
];

export default function RockPaperScissorsGame({ session, currentUserId, onMove, isSubmitting, optimisticMove }) {
  const state = session.state || {};
  const scores = state.scores || {};
  const oppId = session.initiator_id === currentUserId ? session.opponent_id : session.initiator_id;
  const history = state.history || [];
  const lastRound = history.length > 0 ? history[history.length - 1] : null;

  return (
    <div className="flex flex-col gap-4 w-full max-w-sm mx-auto py-1">
      <div className="flex items-center justify-between text-xs text-[#C4B8D4]">
        <span>Round {Math.min((state.round_index || 0) + 1, state.total_rounds || 5)} of {state.total_rounds || 5}</span>
        <span>
          Score: <strong className="text-white">{scores[String(currentUserId)] || 0}</strong> -{' '}
          <strong className="text-white">{scores[String(oppId)] || 0}</strong>
        </span>
      </div>

      {lastRound && (
        <div className="rounded-2xl bg-white/[0.06] border border-white/15 p-3 text-center text-xs">
          <div className="text-[#C4B8D4] mb-1">
            Round {lastRound.round}:{' '}
            <strong className="text-white">
              {lastRound.winner_id === null ? 'Tie!' : lastRound.winner_id === currentUserId ? 'You won!' : 'Opponent won'}
            </strong>
          </div>
          <div className="flex justify-center gap-6 text-sm">
            <span>You: <strong>{lastRound.choices?.[String(currentUserId)]}</strong></span>
            <span>Partner: <strong>{lastRound.choices?.[String(oppId)]}</strong></span>
          </div>
        </div>
      )}

      {session.status === 'ACTIVE' && (
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-2.5">
            {CHOICES.map((c) => {
              const selected = (state.my_choice || optimisticMove?.choice) === c.key;
              const disabled = state.my_submitted || Boolean(optimisticMove?.choice) || isSubmitting;
              return (
                <button
                  key={c.key}
                  type="button"
                  disabled={disabled}
                  onClick={() => onMove({ choice: c.key })}
                  className={`py-4 px-2 rounded-2xl flex flex-col items-center gap-1.5 transition-all min-h-[88px] ${
                    selected
                      ? 'bg-[#8B68F6]/35 border-2 border-[#A78BFA] text-white scale-[1.03]'
                      : disabled
                      ? 'bg-white/[0.04] border border-white/10 text-[#C4B8D4] opacity-70'
                      : 'bg-white/[0.08] hover:bg-white/15 active:scale-95 border border-white/15 text-white cursor-pointer'
                  }`}
                >
                  <span className="text-3xl" aria-hidden="true">{c.emoji}</span>
                  <span className="text-xs font-semibold">{c.label}</span>
                </button>
              );
            })}
          </div>

          {state.my_submitted && (
            <p className="text-center text-xs text-[#C4B8D4]">
              {state.opponent_submitted ? 'Revealing choices...' : 'Locked in! Waiting for opponent...'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

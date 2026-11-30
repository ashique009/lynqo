import React from 'react';
import { CheckCircle2 } from 'lucide-react';

export default function KnowMeGame({ session, currentUserId, onMove, isSubmitting, optimisticMove }) {
  const state = session.state || {};
  const q = state.current_question;
  const isSubject = state.subject_id === currentUserId;
  const scores = state.scores || {};
  const oppId = session.initiator_id === currentUserId ? session.opponent_id : session.initiator_id;
  const history = state.history || [];
  const lastReveal = history.length > 0 ? history[history.length - 1] : null;

  return (
    <div className="flex flex-col gap-3 w-full max-w-md mx-auto py-1">
      <div className="flex items-center justify-between text-xs text-[#C4B8D4]">
        <span>Question {Math.min((state.round_index || 0) + 1, state.total_rounds || 10)} of {state.total_rounds || 10}</span>
        <span>
          Score: <strong className="text-white">{scores[String(currentUserId)] || 0}</strong> -{' '}
          <strong className="text-white">{scores[String(oppId)] || 0}</strong>
        </span>
      </div>

      {lastReveal && (
        <div className={`rounded-2xl p-2.5 border text-xs ${
          lastReveal.correct
            ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-200'
            : 'bg-rose-500/10 border-rose-400/25 text-rose-200'
        }`}>
          <div className="font-semibold">
            {lastReveal.correct ? 'Correct guess!' : 'Missed that one'}
          </div>
          <div className="text-[11px] opacity-90 mt-0.5">
            Answer: <strong className="text-white">{lastReveal.options?.[lastReveal.subject_answer]}</strong>
          </div>
        </div>
      )}

      {q && session.status === 'ACTIVE' && (
        <div className="space-y-2.5">
          <div className="text-center">
            <span className="inline-block px-2.5 py-0.5 rounded-full bg-[#8B68F6]/20 border border-[#A78BFA]/30 text-[11px] font-medium text-[#E9D5FF] mb-1">
              {isSubject ? 'Your Turn: Pick your real answer' : "Guess your partner's answer"}
            </span>
            <p className="text-sm font-semibold text-white">{q.prompt}</p>
          </div>

          <div className="grid grid-cols-1 gap-2">
            {(q.options || []).map((opt, idx) => {
              const selected = (state.my_choice ?? optimisticMove?.answer_index) === idx;
              const disabled = state.my_submitted || optimisticMove?.answer_index !== undefined || isSubmitting;
              return (
                <button
                  key={idx}
                  type="button"
                  disabled={disabled}
                  onClick={() => onMove({ answer_index: idx })}
                  className={`w-full px-3.5 py-3 rounded-xl text-left text-xs sm:text-sm font-medium transition-all flex items-center justify-between gap-2 min-h-[46px] ${
                    selected
                      ? 'bg-[#8B68F6]/35 border-2 border-[#A78BFA] text-white'
                      : disabled
                      ? 'bg-white/[0.04] border border-white/10 text-[#C4B8D4] opacity-75'
                      : 'bg-white/[0.08] hover:bg-white/15 active:scale-[0.99] border border-white/15 text-white cursor-pointer'
                  }`}
                >
                  <span>{opt}</span>
                  {selected && <CheckCircle2 className="w-4 h-4 text-[#A78BFA] shrink-0" />}
                </button>
              );
            })}
          </div>

          {state.my_submitted && (
            <p className="text-center text-xs text-[#C4B8D4]">
              {state.opponent_submitted ? 'Revealing answer...' : 'Waiting for partner...'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

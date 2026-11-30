import React, { useState } from 'react';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

export default function WordGuessingGame({ session, currentUserId, onMove, isSubmitting, optimisticMove }) {
  const [secretInput, setSecretInput] = useState('');
  const [inputError, setInputError] = useState('');
  const state = session.state || {};
  const phase = state.phase || 'setting_word';
  const isSetter = state.setter_id === currentUserId;
  const isGuesser = state.guesser_id === currentUserId;
  const guessed = state.guessed_letters || [];
  const wrong = state.wrong_letters || [];
  const masked = state.masked_word || [];
  const scores = state.scores || {};
  const oppId = session.initiator_id === currentUserId ? session.opponent_id : session.initiator_id;

  const handleWordSubmit = (e) => {
    e.preventDefault();
    const cleaned = secretInput.trim().toUpperCase();
    if (!/^[A-Z]{3,12}$/.test(cleaned)) {
      setInputError('Enter 3–12 English letters (A–Z), no spaces.');
      return;
    }
    setInputError('');
    onMove({ word: cleaned });
    setSecretInput('');
  };

  return (
    <div className="flex flex-col gap-3 w-full max-w-md mx-auto py-1">
      <div className="flex items-center justify-between text-xs text-[#C4B8D4]">
        <span>Round {(state.round_index || 0) + 1} of {state.total_rounds || 2}</span>
        <span>
          Score: <strong className="text-white">{scores[String(currentUserId)] || 0}</strong> -{' '}
          <strong className="text-white">{scores[String(oppId)] || 0}</strong>
        </span>
      </div>

      {state.history?.length > 0 && (
        <div className="rounded-xl bg-white/[0.06] border border-white/10 px-3 py-2 text-xs text-[#E9D5FF]">
          Last word: <strong className="text-white tracking-wider">{state.history[state.history.length - 1].secret_word}</strong>{' '}
          ({state.history[state.history.length - 1].solved ? 'Solved!' : 'Not guessed'})
        </div>
      )}

      {phase === 'setting_word' ? (
        isSetter ? (
          <form onSubmit={handleWordSubmit} className="space-y-2.5 bg-white/[0.05] border border-white/15 rounded-2xl p-4">
            <label className="block text-sm font-semibold text-white">
              Enter a secret word for your opponent
            </label>
            <input
              type="text"
              value={secretInput}
              onChange={(e) => setSecretInput(e.target.value.replace(/[^a-zA-Z]/g, '').slice(0, 12))}
              placeholder="e.g. GALAXY"
              autoComplete="off"
              className="w-full px-3.5 py-2.5 rounded-xl bg-black/30 border border-white/20 text-white placeholder-[#93889D] tracking-widest uppercase focus:outline-none focus:border-[#A78BFA]"
            />
            {inputError && <p className="text-xs text-rose-400">{inputError}</p>}
            <button
              type="submit"
              disabled={isSubmitting || secretInput.trim().length < 3}
              className="w-full py-2.5 rounded-xl liquid-glass-send text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
            >
              Lock Secret Word
            </button>
          </form>
        ) : (
          <div className="text-center py-6 text-sm text-[#C4B8D4]">
            Waiting for opponent to choose a secret word...
          </div>
        )
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between text-xs text-[#C4B8D4]">
            <span>{isGuesser ? 'Guess the word!' : 'Opponent is guessing your word'}</span>
            <span className="text-amber-300 font-semibold">
              Attempts left: {state.remaining_attempts ?? 6}
            </span>
          </div>

          <div className="flex flex-wrap justify-center gap-1.5 py-2">
            {masked.map((ch, i) => (
              <div
                key={i}
                className="w-8 h-10 sm:w-9 sm:h-11 rounded-xl bg-white/10 border border-white/20 flex items-center justify-center text-lg font-bold text-white"
              >
                {ch === '_' ? '' : ch}
              </div>
            ))}
          </div>

          {wrong.length > 0 && (
            <div className="text-center text-xs text-rose-300">
              Wrong letters: {wrong.join(', ')}
            </div>
          )}

          {isGuesser && session.status === 'ACTIVE' && (
            <div className="grid grid-cols-7 gap-1.5 pt-1">
              {ALPHABET.map((letter) => {
                const isConfirmedUsed = guessed.includes(letter);
                const isOptimistic = !isConfirmedUsed && optimisticMove?.letter === letter;
                const used = isConfirmedUsed || isOptimistic;
                return (
                  <button
                    key={letter}
                    type="button"
                    disabled={used || isSubmitting}
                    onClick={() => onMove({ letter })}
                    className={`h-9 rounded-lg text-xs font-bold transition-all ${
                      isOptimistic
                        ? 'bg-[#8B68F6]/35 text-white border border-[#A78BFA] scale-95 opacity-80'
                        : isConfirmedUsed
                        ? wrong.includes(letter)
                          ? 'bg-rose-500/20 text-rose-300/50 border border-rose-500/20'
                          : 'bg-emerald-500/25 text-emerald-200 border border-emerald-400/30'
                        : 'bg-white/10 hover:bg-white/20 active:scale-95 text-white border border-white/15 cursor-pointer'
                    }`}
                  >
                    {letter}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

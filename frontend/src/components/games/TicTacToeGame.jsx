import React from 'react';

export default function TicTacToeGame({ session, currentUserId, onMove, isSubmitting }) {
  const state = session.state || {};
  const board = state.board || Array(9).fill(null);
  const symbols = state.symbols || {};
  const mySymbol = symbols[String(currentUserId)] || 'X';
  const isMyTurn = session.status === 'ACTIVE' && session.current_turn_user_id === currentUserId;
  const winLine = state.winning_line || [];

  return (
    <div className="flex flex-col items-center gap-4 w-full max-w-xs mx-auto py-2">
      <div className="flex items-center justify-between w-full text-xs text-[#C4B8D4] px-2">
        <span>You: <strong className="text-white">{mySymbol}</strong></span>
        <span className={`font-semibold px-2.5 py-1 rounded-full ${
          isMyTurn ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30' : 'bg-white/10 text-[#C4B8D4]'
        }`}>
          {session.status === 'COMPLETED'
            ? (session.is_draw ? 'Draw!' : (session.winner_id === currentUserId ? 'You Won!' : 'Opponent Won'))
            : (isMyTurn ? 'Your Turn' : "Opponent's Turn")}
        </span>
      </div>

      <div
        className="grid grid-cols-3 gap-2.5 w-full aspect-square max-w-[270px]"
        role="grid"
        aria-label="Tic Tac Toe board"
      >
        {board.map((cell, idx) => {
          const isWinCell = winLine.includes(idx);
          const canClick = isMyTurn && cell === null && !isSubmitting;
          return (
            <button
              key={idx}
              type="button"
              disabled={!canClick}
              onClick={() => onMove({ cell: idx })}
              aria-label={`Cell ${idx + 1}${cell ? `: ${cell}` : ''}`}
              className={`rounded-2xl flex items-center justify-center text-3xl sm:text-4xl font-bold transition-all duration-150 select-none min-h-[76px] ${
                isWinCell
                  ? 'bg-emerald-500/30 border-2 border-emerald-400 text-emerald-200 scale-[1.03]'
                  : cell
                  ? 'bg-white/10 border border-white/20 text-white'
                  : canClick
                  ? 'bg-white/[0.06] hover:bg-white/15 active:scale-95 border border-white/15 cursor-pointer'
                  : 'bg-white/[0.04] border border-white/10 opacity-70 cursor-default'
              }`}
            >
              {cell === 'X' && <span className="text-[#A78BFA]">X</span>}
              {cell === 'O' && <span className="text-[#F472B6]">O</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

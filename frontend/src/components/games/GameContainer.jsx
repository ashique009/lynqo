import React, { Suspense, lazy, useState, useEffect, useRef, useCallback } from 'react';
import { Minimize2, Maximize2, LogOut, WifiOff, Clock, X, Check } from 'lucide-react';
import { gameService } from '../../services/gameService';
import { wsService } from '../../services/websocketService';
import { GAMES_META } from './GameSelectorPanel';
import VictoryRewardScreen from './VictoryRewardScreen';
import { getOptimizedImageUrl } from '../../utils/imageUtils';

const TicTacToeGame = lazy(() => import('./TicTacToeGame'));
const WouldYouRatherGame = lazy(() => import('./WouldYouRatherGame'));
const WordGuessingGame = lazy(() => import('./WordGuessingGame'));
const RockPaperScissorsGame = lazy(() => import('./RockPaperScissorsGame'));
const KnowMeGame = lazy(() => import('./KnowMeGame'));

const GAME_COMPONENTS = {
  tic_tac_toe: TicTacToeGame,
  would_you_rather: WouldYouRatherGame,
  word_guessing: WordGuessingGame,
  rock_paper_scissors: RockPaperScissorsGame,
  know_me: KnowMeGame,
};

export default function GameContainer({
  session,
  setSession,
  obsoleteSessionIdsRef,
  currentUserId,
  token,
  reward,
  setReward,
  isMinimized,
  setIsMinimized,
  onClearSession,
  onToast,
  onRefreshWallet,
}) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [optimisticMove, setOptimisticMove] = useState(null);
  const [showExitConfirm, setShowExitConfirm] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(120);

  const gameMeta = GAMES_META.find((g) => g.key === session?.game_type) || GAMES_META[0];
  const isInitiator = session?.initiator_id === currentUserId;
  const oppProfile = isInitiator ? session?.opponent : session?.initiator;
  const myProfile = isInitiator ? session?.initiator : session?.opponent;

  // Pending invitation countdown
  useEffect(() => {
    if (!session || session.status !== 'PENDING' || !session.expires_at) return;
    const updateTimer = () => {
      const diff = Math.max(0, Math.floor((Date.parse(session.expires_at) - Date.now()) / 1000));
      setSecondsLeft(diff);
      if (diff <= 0) {
        onClearSession();
      }
    };
    updateTimer();
    const id = setInterval(updateTimer, 1000);
    return () => clearInterval(id);
  }, [session, onClearSession]);

  const transitionToSession = useCallback((nextSession, prevId) => {
    if (!nextSession) return;
    if (prevId && prevId !== nextSession.id) {
      obsoleteSessionIdsRef?.current?.add(prevId);
    }
    setOptimisticMove(null);
    setReward(null);
    setIsSubmitting(false);
    setSession(nextSession);
  }, [obsoleteSessionIdsRef, setReward, setSession]);

  // Scoped optimistic payload: never leaks across session ID or version boundaries
  const activeOptimisticMove =
    optimisticMove &&
    optimisticMove.sessionId === session?.id &&
    optimisticMove.version === session?.version
      ? optimisticMove.payload
      : null;

  // Clear optimistic local feedback whenever authoritative session version advances or after 4s safety
  useEffect(() => {
    setOptimisticMove(null);
  }, [session?.id, session?.version]);

  useEffect(() => {
    if (!optimisticMove) return;
    const t = setTimeout(() => setOptimisticMove(null), 4000);
    return () => clearTimeout(t);
  }, [optimisticMove]);

  // Clear optimistic state immediately on rejected WS move or WS disconnect, and reconcile on WS reconnect
  useEffect(() => {
    const sessionId = session?.id;
    const convId = session?.conversation_id;
    const unsubError = wsService.on('game.error', (data) => {
      if (!data?.session_id || String(data.session_id) === String(sessionId)) {
        setOptimisticMove(null);
        setIsSubmitting(false);
      }
    });
    const unsubStatus = wsService.on('connection_status', (statusData) => {
      if (!statusData?.isConnected) {
        setOptimisticMove(null);
        setIsSubmitting(false);
        return;
      }
      if (!sessionId) return;
      setOptimisticMove(null);
      setIsSubmitting(false);
      gameService.getSession(sessionId).then((res) => {
        const fetched = res?.session;
        if (!fetched) return;
        if (fetched.rematch_session && convId) {
          gameService.getActiveForConversation(convId).then((activeRes) => {
            if (activeRes?.session) transitionToSession(activeRes.session, sessionId);
          }).catch(() => {});
          return;
        }
        if (fetched.status === 'EXPIRED' || fetched.status === 'DECLINED' || fetched.status === 'CANCELLED' || fetched.status === 'ABANDONED') {
          onClearSession();
          return;
        }
        setSession((prev) => {
          if (!prev) return fetched;
          if (prev.id === fetched.id && fetched.version >= prev.version) return fetched;
          return prev;
        });
      }).catch(() => {});
    });
    return () => {
      unsubError();
      unsubStatus();
    };
  }, [session?.id, session?.conversation_id, setSession, transitionToSession, onClearSession]);

  const handleMove = useCallback(async (payload) => {
    if (!session || isSubmitting) return;
    setOptimisticMove({
      sessionId: session.id,
      version: session.version,
      payload,
    });
    const eventId = `${currentUserId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    if (wsService.isConnected && wsService.supportsGameActions) {
      const sent = wsService.send({
        type: 'game.move',
        session_id: session.id,
        payload,
        event_id: eventId,
      });
      if (sent) return;
    }

    setIsSubmitting(true);
    try {
      const res = await gameService.submitMove(session.id, payload, eventId);
      if (res?.session) setSession(res.session);
      if (res?.reward) {
        setReward(res.reward);
        onRefreshWallet?.();
      }
    } catch (err) {
      setOptimisticMove(null);
      onToast?.(err?.message || 'Move failed.', 'error');
    } finally {
      setIsSubmitting(false);
    }
  }, [session, isSubmitting, currentUserId, setSession, setReward, onToast, onRefreshWallet]);

  const handleAccept = async () => {
    setIsSubmitting(true);
    try {
      const res = await gameService.accept(session.id);
      if (res?.session) setSession(res.session);
    } catch (err) {
      onToast?.(err?.message || 'Could not accept invitation.', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDecline = async () => {
    setIsSubmitting(true);
    try {
      await gameService.decline(session.id);
      onClearSession();
    } catch (err) {
      onToast?.(err?.message || 'Could not decline invitation.', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancel = async () => {
    setIsSubmitting(true);
    try {
      await gameService.cancel(session.id);
      onClearSession();
    } catch (err) {
      onToast?.(err?.message || 'Could not cancel invitation.', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAbandonConfirm = async () => {
    setIsSubmitting(true);
    try {
      await gameService.abandon(session.id);
      setShowExitConfirm(false);
      onClearSession();
    } catch (err) {
      onToast?.(err?.message || 'Could not exit game.', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRematch = async () => {
    if (!session || isSubmitting) return;
    if (wsService.isConnected && wsService.supportsGameActions) {
      const sent = wsService.send({ type: 'game.rematch', session_id: session.id });
      if (sent) return;
    }
    setIsSubmitting(true);
    try {
      const res = await gameService.requestRematch(session.id);
      if (res?.rematch_session) {
        transitionToSession(res.rematch_session, session.id);
      } else if (res?.session) {
        setSession(res.session);
      }
    } catch (err) {
      onToast?.(err?.message || 'Could not request rematch.', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!session) return null;

  // Compact docked bar when minimized — preserves chat scrolling & messaging
  if (isMinimized) {
    return (
      <div className="mx-3 sm:mx-4 mt-2 px-3 py-2 rounded-2xl liquid-glass-sheet border border-white/20 flex items-center justify-between gap-2 z-20 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
          <span className="text-xs font-semibold text-white truncate">
            {gameMeta.name} — {session.status === 'PENDING' ? 'Invitation' : session.status === 'COMPLETED' ? 'Finished' : 'In Progress'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setIsMinimized(false)}
          className="px-3 py-1 rounded-xl liquid-glass-send text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
        >
          <Maximize2 className="w-3.5 h-3.5" />
          <span>Resume</span>
        </button>
      </div>
    );
  }

  const ActiveGameBoard = GAME_COMPONENTS[session.game_type];

  return (
    <div className="mx-2 sm:mx-4 mt-2 mb-1 rounded-3xl liquid-glass-sheet border border-white/20 p-3 sm:p-4 z-20 shrink-0 max-h-[68dvh] overflow-y-auto">
      {/* Header Bar */}
      <div className="flex items-center justify-between gap-2 pb-2.5 mb-2.5 border-b border-white/10">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-bold text-white truncate">{gameMeta.name}</span>
          {session.status === 'ACTIVE' && !oppProfile?.is_online && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[10px] font-medium">
              <WifiOff className="w-3 h-3" />
              Opponent offline
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setIsMinimized(true)}
            title="Minimize to chat"
            aria-label="Minimize game"
            className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-[#E9D5FF] cursor-pointer"
          >
            <Minimize2 className="w-4 h-4" />
          </button>
          {session.status === 'ACTIVE' && (
            <button
              type="button"
              onClick={() => setShowExitConfirm(true)}
              title="Exit game"
              aria-label="Exit game"
              className="w-8 h-8 rounded-full bg-rose-500/15 hover:bg-rose-500/25 flex items-center justify-center text-rose-300 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Player Bar */}
      {session.status !== 'PENDING' && (
        <div className="flex items-center justify-between gap-2 mb-3 px-1">
          {[{ p: myProfile, label: 'You' }, { p: oppProfile, label: oppProfile?.display_name || 'Partner' }].map((item, i) => (
            <div key={i} className={`flex items-center gap-2 ${i === 1 ? 'flex-row-reverse text-right' : ''}`}>
              <div className="w-7 h-7 rounded-full overflow-hidden bg-gradient-to-br from-[#8B68F6] to-[#EC6EB8] border border-white/20 shrink-0 flex items-center justify-center text-xs font-bold text-white">
                {item.p?.profile_picture ? (
                  <img src={getOptimizedImageUrl(item.p.profile_picture, { width: 56, height: 56 })} alt="" className="w-full h-full object-cover" />
                ) : (
                  (item.p?.display_name || 'U').charAt(0)
                )}
              </div>
              <span className="text-xs font-medium text-[#E9D5FF] truncate max-w-[110px]">{item.label}</span>
            </div>
          ))}
        </div>
      )}

      {/* PENDING INVITATION */}
      {session.status === 'PENDING' && (
        <div className="py-3 text-center space-y-3">
          {isInitiator ? (
            <>
              <p className="text-sm font-medium text-white">
                Waiting for {oppProfile?.display_name || 'partner'} to accept...
              </p>
              <div className="inline-flex items-center gap-1.5 text-xs text-[#C4B8D4]">
                <Clock className="w-3.5 h-3.5 text-[#A78BFA]" />
                <span>Expires in {secondsLeft}s</span>
              </div>
              <div>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleCancel}
                  className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-white cursor-pointer"
                >
                  Cancel Invitation
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="text-sm font-medium text-white">
                {oppProfile?.display_name || 'Partner'} invited you to play <strong>{gameMeta.name}</strong>!
              </p>
              <div className="inline-flex items-center gap-1.5 text-xs text-[#C4B8D4]">
                <Clock className="w-3.5 h-3.5 text-[#F472B6]" />
                <span>Expires in {secondsLeft}s</span>
              </div>
              <div className="flex justify-center gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleAccept}
                  className="px-5 py-2 rounded-xl liquid-glass-send text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Check className="w-4 h-4" />
                  <span>Accept</span>
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleDecline}
                  className="px-5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                  <span>Decline</span>
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* ACTIVE GAME */}
      {session.status === 'ACTIVE' && ActiveGameBoard && (
        <Suspense fallback={<div className="py-8 text-center text-xs text-[#C4B8D4]">Loading game...</div>}>
          <ActiveGameBoard
            session={session}
            currentUserId={currentUserId}
            onMove={handleMove}
            isSubmitting={isSubmitting}
            optimisticMove={activeOptimisticMove}
          />
        </Suspense>
      )}

      {/* COMPLETED GAME */}
      {session.status === 'COMPLETED' && (
        <VictoryRewardScreen
          session={session}
          currentUserId={currentUserId}
          reward={reward}
          onRematch={handleRematch}
          onBackToChat={onClearSession}
          isRequestingRematch={isSubmitting}
        />
      )}

      {/* EXIT CONFIRMATION */}
      {showExitConfirm && (
        <div className="mt-3 p-3 rounded-2xl bg-rose-950/50 border border-rose-500/30 flex items-center justify-between gap-2">
          <span className="text-xs text-rose-200">End this game session for both players?</span>
          <div className="flex gap-1.5 shrink-0">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={handleAbandonConfirm}
              className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-semibold cursor-pointer"
            >
              Exit Game
            </button>
            <button
              type="button"
              onClick={() => setShowExitConfirm(false)}
              className="px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs cursor-pointer"
            >
              Stay
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

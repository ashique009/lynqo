import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, Suspense, lazy } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { Trash2, Copy, Edit2, Reply, Download } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useCosmeticsPrefs, DEFAULT_CATALOGS } from '../context/CosmeticsContext';
import { chatService } from '../services/chatService';
import { gameService } from '../services/gameService';
import { wsService } from '../services/websocketService';
import { cacheGet, cacheSet, getCacheUserScope } from '../utils/cache';
import { idbEnqueueOutbox, idbGetOutbox, idbRemoveOutbox } from '../utils/localDb';
import { prefetchGameUi, prefetchGiftDrawer } from '../utils/prefetch';
import {
  mergeMessages,
  filterUnexpiredMessages,
  markIncomingMessagesRead,
  resolveInitialUnreadInfo,
} from '../utils/messageUtils';
import { audioPlayerManager } from '../utils/audioPlayerManager';
import { compressImageFile } from '../utils/imageUtils';
import { validateVideoFile, extractVideoMetadataAndThumbnail } from '../utils/videoUtils';
import { downloadMessageMedia } from '../utils/mediaDownload';
import { markBusy } from '../utils/busyTracker';
import ImageViewerModal from '../components/ImageViewerModal';
import Modal from '../components/Modal';
import { ChatHeader } from '../components/chat/ChatHeader';
import { MessageList } from '../components/chat/MessageList';
import { ScrollToBottomButton } from '../components/chat/ScrollToBottomButton';
import { MessageComposer } from '../components/chat/MessageComposer';

const GameSelectorPanel = lazy(() => import('../components/games/GameSelectorPanel'));
const GameContainer = lazy(() => import('../components/games/GameContainer'));
const GiftDrawer = lazy(() => import('../components/games/GiftDrawer'));
const RewardsInventoryModal = lazy(() => import('../components/games/RewardsInventoryModal'));

const formatMessageTime = (isoString) => {
  if (!isoString) return '';
  return new Date(isoString).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

export const Chat = () => {
  const { conversationId } = useParams();
  const location = useLocation();
  const { profile, token } = useAuth();
  const { showToast } = useToast();
  const {
    preferences,
    refreshWallet,
    addPendingGiftHold,
    releasePendingGiftHold,
    applyConfirmedGiftResult,
  } = useCosmeticsPrefs();
  const effectsEnabledRef = useRef(Boolean(preferences.effects_enabled));
  effectsEnabledRef.current = Boolean(preferences.effects_enabled);
  const giftCallbacksRef = useRef(new Map());
  const navigate = useNavigate();

  // Isolated Gaming, Gifts & Rewards state (never triggers MessageList re-renders)
  const [gameSession, setGameSession] = useState(null);
  const [gameReward, setGameReward] = useState(null);
  const [isGamePanelOpen, setIsGamePanelOpen] = useState(false);
  const [isGameMinimized, setIsGameMinimized] = useState(false);
  const [isInvitingGame, setIsInvitingGame] = useState(false);
  const [isGiftDrawerOpen, setIsGiftDrawerOpen] = useState(false);
  const [isRewardsOpen, setIsRewardsOpen] = useState(false);
  const [isLazyPrewarmed, setIsLazyPrewarmed] = useState(false);
  const obsoleteGameIdsRef = useRef(new Set());

  const [conversation, setConversation] = useState(() => {
    return location.state?.conversation || cacheGet(`conv_detail_${conversationId}`) || null;
  });
  const [retentionEnabled, setRetentionEnabled] = useState(() => Boolean(cacheGet('retention_enabled')));
  const retentionEnabledRef = useRef(retentionEnabled);
  retentionEnabledRef.current = retentionEnabled;

  const applyRetentionFilter = useCallback(
    (list) => (retentionEnabledRef.current ? filterUnexpiredMessages(list) : list),
    []
  );

  const [messages, setMessages] = useState(() => {
    const cached = cacheGet(`conv_msgs_${conversationId}`) || [];
    return cacheGet('retention_enabled') ? filterUnexpiredMessages(cached) : cached;
  });
  const [isLoading, setIsLoading] = useState(() => {
    const cached = cacheGet(`conv_msgs_${conversationId}`) || [];
    const effective = cacheGet('retention_enabled') ? filterUnexpiredMessages(cached) : cached;
    return effective.length === 0;
  });
  const [otherUserTyping, setOtherUserTyping] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [hasMoreNewer, setHasMoreNewer] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [isWsConnected, setIsWsConnected] = useState(wsService.isConnected);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [newMessagesCount, setNewMessagesCount] = useState(0);
  const [unreadBannerInfo, setUnreadBannerInfo] = useState(() => {
    const cached = filterUnexpiredMessages(cacheGet(`conv_msgs_${conversationId}`) || []);
    if (cached.length === 0) return null;
    const firstUnread = cached.find(
      (m) => m.sender_profile_id !== profile?.profile_id && m.status !== 'seen' && !m.is_read
    );
    if (!firstUnread) return null;
    const count = cached.filter(
      (m) => m.sender_profile_id !== profile?.profile_id && m.status !== 'seen' && !m.is_read
    ).length;
    return { firstUnreadId: firstUnread.id, count };
  });
  const [isPositionReady, setIsPositionReady] = useState(false);

  // Message Action Menu & Edit / Delete states
  const [activeMenuMessage, setActiveMenuMessage] = useState(null);
  const [menuPosition, setMenuPosition] = useState(null);
  const [editingMessageId, setEditingMessageId] = useState(null);
  const [editingText, setEditingText] = useState('');
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [deletingMessage, setDeletingMessage] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [replyingTo, setReplyingTo] = useState(null);
  const [viewerMessage, setViewerMessage] = useState(null);
  const [composerHeight, setComposerHeight] = useState(88);

  const messageInputRef = useRef(null);
  const composerContainerRef = useRef(null);
  const longPressTimerRef = useRef(null);
  const touchStartPosRef = useRef({ x: 0, y: 0 });
  const messagesEndRef = useRef(null);
  const chatContainerRef = useRef(null);
  const otherTypingTimeoutRef = useRef(null);
  const isNearBottomRef = useRef(true);
  const pendingImageFilesRef = useRef(new Map());
  const pendingVideoUploadsRef = useRef(new Map());
  const activeVideoUploadsCountRef = useRef(0);
  const pendingAckCleanersRef = useRef(new Map());
  const pendingInitialScrollRef = useRef(null);

  // Measure dynamic composer height (multi-line typing, reply preview, voice recorder)
  useEffect(() => {
    const el = composerContainerRef.current;
    if (!el) return;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const h = Math.round(entry.borderBoxSize?.[0]?.blockSize || el.offsetHeight);
        if (h > 0) {
          setComposerHeight(h);
        }
      }
    });

    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // When composer height changes, keep messages anchored cleanly at bottom
  useEffect(() => {
    if (isNearBottomRef.current) {
      requestAnimationFrame(() => {
        const container = chatContainerRef.current;
        if (container) {
          container.scrollTop = container.scrollHeight;
        }
      });
    }
  }, [composerHeight]);

  // Refs for stable callbacks (prevents MessageList / SwipeableMessageItem re-renders)
  const activeConvIdRef = useRef(conversationId);
  activeConvIdRef.current = conversationId;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const profileRef = useRef(profile);
  profileRef.current = profile;
  const replyingToRef = useRef(replyingTo);
  replyingToRef.current = replyingTo;
  const editingTextRef = useRef(editingText);
  editingTextRef.current = editingText;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const hasMoreNewerRef = useRef(hasMoreNewer);
  hasMoreNewerRef.current = hasMoreNewer;
  const loadingOlderRef = useRef(loadingOlder);
  loadingOlderRef.current = loadingOlder;
  const loadingNewerRef = useRef(loadingNewer);
  loadingNewerRef.current = loadingNewer;

  const markConversationAsRead = useCallback((targetConvId = activeConvIdRef.current) => {
    if (!targetConvId) return;
    const sentViaWs = wsService.markSeen(targetConvId);
    if (!sentViaWs) {
      chatService.markRead(targetConvId).catch(() => {});
    }

    const myProfileId = profileRef.current?.profile_id;
    setMessages((prev) => {
      const reconciled = markIncomingMessagesRead(prev, myProfileId);
      if (reconciled !== prev) {
        cacheSet(`conv_msgs_${targetConvId}`, reconciled, 60);
      }
      return reconciled;
    });

    const cachedMsgs = cacheGet(`conv_msgs_${targetConvId}`);
    if (Array.isArray(cachedMsgs) && cachedMsgs.length > 0) {
      const reconciledCache = markIncomingMessagesRead(cachedMsgs, myProfileId);
      if (reconciledCache !== cachedMsgs) {
        cacheSet(`conv_msgs_${targetConvId}`, reconciledCache, 60);
      }
    }

    const cachedConvs = cacheGet('dashboard_conversations');
    if (Array.isArray(cachedConvs)) {
      let convChanged = false;
      const updatedConvs = cachedConvs.map((c) => {
        if (String(c.id) === String(targetConvId) && (c.unread_count || 0) > 0) {
          convChanged = true;
          return { ...c, unread_count: 0 };
        }
        return c;
      });
      if (convChanged) {
        cacheSet('dashboard_conversations', updatedConvs, 120);
      }
    }

    const cachedDetail = cacheGet(`conv_detail_${targetConvId}`);
    if (cachedDetail && (cachedDetail.unread_count || 0) > 0) {
      cacheSet(`conv_detail_${targetConvId}`, { ...cachedDetail, unread_count: 0 }, 120);
    }
  }, []);

  const forceRefreshWallet = useCallback(() => refreshWallet({ force: true }), [refreshWallet]);

  const scrollToBottom = useCallback((behavior = 'auto') => {
    const container = chatContainerRef.current;
    if (container) {
      container.scrollTo({ top: container.scrollHeight, behavior });
    } else {
      messagesEndRef.current?.scrollIntoView({ behavior });
    }
    setShowScrollBottom(false);
    setNewMessagesCount(0);
  }, []);

  // Pre-paint deterministic initial scroll positioning (zero-flicker before browser paint)
  useLayoutEffect(() => {
    if (isLoading || messages.length === 0) return;

    let pending = pendingInitialScrollRef.current;
    if (!pending && !isPositionReady) {
      const firstUnread = messages.find(
        (m) => m.sender_profile_id !== profileRef.current?.profile_id && m.status !== 'seen' && !m.is_read
      );
      pending = firstUnread
        ? { type: 'unread', id: firstUnread.id, convId: activeConvIdRef.current, markSeenOnReady: false }
        : { type: 'bottom', convId: activeConvIdRef.current, markSeenOnReady: false };
    }
    if (!pending) return;
    if (String(pending.convId) !== String(activeConvIdRef.current)) return;

    const container = chatContainerRef.current;
    if (!container) return;

    pendingInitialScrollRef.current = null;

    if (pending.type === 'unread') {
      const targetEl =
        document.getElementById('unread-divider') ||
        document.getElementById(`msg-${pending.id}`);
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'auto', block: 'start' });
        const fromBottom =
          container.scrollHeight - container.scrollTop - container.clientHeight;
        isNearBottomRef.current = fromBottom < 100;
        setShowScrollBottom(fromBottom >= 150);
      } else {
        container.scrollTop = container.scrollHeight;
        isNearBottomRef.current = true;
        setShowScrollBottom(false);
      }
    } else {
      container.scrollTop = container.scrollHeight;
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
      setNewMessagesCount(0);
    }

    requestAnimationFrame(() => {
      if (pending.type === 'bottom' && isNearBottomRef.current && chatContainerRef.current) {
        chatContainerRef.current.scrollTop = chatContainerRef.current.scrollHeight;
      }
    });

    container.style.opacity = '1';
    setIsPositionReady(true);

    if (
      pending.markSeenOnReady &&
      pending.hasUnread &&
      (typeof document === 'undefined' || document.visibilityState === 'visible')
    ) {
      markConversationAsRead(pending.convId);
    }
  }, [messages, isLoading, unreadBannerInfo, markConversationAsRead]);

  // Preserve bottom position when mobile keyboard opens while near bottom
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onViewportResize = () => {
      if (isNearBottomRef.current) {
        messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
      }
    };
    vv.addEventListener('resize', onViewportResize);
    return () => vv.removeEventListener('resize', onViewportResize);
  }, []);

  // Sync missed messages (reads messagesRef to avoid stale closures on WS reconnect)
  const syncMissedMessages = useCallback(async (targetId = activeConvIdRef.current) => {
    const currentMsgs = messagesRef.current || [];
    if (currentMsgs.length === 0) return;
    const realMsgs = currentMsgs.filter((m) => m.id && !String(m.id).startsWith('temp-'));
    if (realMsgs.length === 0) return;
    const latestId = Math.max(...realMsgs.map((m) => Number(m.id)));
    if (!latestId || !isFinite(latestId)) return;

    try {
      const res = await chatService.getMessages(targetId, { since_id: latestId, mark_read: false });
      if (res.success && res.messages?.length > 0 && activeConvIdRef.current === targetId) {
        const incomingList = filterUnexpiredMessages(res.messages);
        setMessages((prev) => {
          if (activeConvIdRef.current !== targetId) return prev;
          const merged = filterUnexpiredMessages(mergeMessages(prev, incomingList));
          cacheSet(`conv_msgs_${targetId}`, merged, 60);
          return merged;
        });

        const incomingFromOther = incomingList.filter(
          (m) => m.sender_profile_id !== profileRef.current?.profile_id
        );
        if (incomingFromOther.length > 0) {
          wsService.markDelivered(targetId, incomingFromOther.map((m) => m.id));
        }

        if (isNearBottomRef.current) {
          setTimeout(() => scrollToBottom('smooth'), 50);
          if (
            incomingFromOther.length > 0 &&
            (typeof document === 'undefined' || document.visibilityState === 'visible')
          ) {
            markConversationAsRead(targetId);
          }
        } else {
          const unreadIncoming = incomingFromOther.filter(
            (m) => !m.is_read && m.status !== 'seen'
          );
          if (unreadIncoming.length > 0) {
            setNewMessagesCount((c) => c + unreadIncoming.length);
            setShowScrollBottom(true);
            setUnreadBannerInfo((prev) =>
              prev
                ? { ...prev, count: prev.count + unreadIncoming.length }
                : { firstUnreadId: unreadIncoming[0].id, count: unreadIncoming.length }
            );
          }
        }
      }
    } catch (e) {
      console.warn('Sync missed messages failed:', e);
    }
  }, [scrollToBottom, markConversationAsRead]);

  // Rehydrate & flush offline/interrupted text messages cleanly in FIFO order without silent loss
  const outboxFlushingRef = useRef(false);
  const flushingIdsRef = useRef(new Set());
  const flushOutbox = useCallback(async (targetConvId = activeConvIdRef.current, force = false) => {
    if (outboxFlushingRef.current) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    const scope = getCacheUserScope();
    if (!scope || scope === 'anonymous') return;

    outboxFlushingRef.current = true;
    try {
      const queued = await idbGetOutbox(scope);
      const now = Date.now();
      for (const item of queued) {
        if (!item?.clientMessageId || !item?.conversationId) continue;
        if (flushingIdsRef.current.has(item.clientMessageId)) continue;
        // Skip ultra-recent in-flight WS sends unless explicitly triggered by reconnect/force
        if (!force && item.createdAt && now - item.createdAt < 1500) continue;

        flushingIdsRef.current.add(item.clientMessageId);
        try {
          if (String(item.conversationId) === String(targetConvId)) {
            setMessages((prev) =>
              prev.map((m) =>
                m.client_message_id === item.clientMessageId && m.status === 'failed'
                  ? { ...m, status: 'sending' }
                  : m
              )
            );
          }
          const sentWs = wsService.sendMessage(
            item.conversationId,
            item.content,
            item.clientMessageId,
            item.replyToId || null
          );
          if (!sentWs) {
            const res = await chatService.sendMessage(
              item.conversationId,
              item.content,
              item.clientMessageId,
              item.replyToId || null
            );
            if (res?.success) {
              await idbRemoveOutbox(item.clientMessageId);
              if (String(item.conversationId) === String(targetConvId) && res.message) {
                setMessages((prev) => {
                  const merged = mergeMessages(prev, [res.message]);
                  cacheSet(`conv_msgs_${item.conversationId}`, merged, 60);
                  return merged;
                });
              }
            }
          }
        } catch (err) {
          // Stop flushing if still offline / network error; drop permanently invalid items (4xx)
          if (err?.status && err.status >= 400 && err.status < 500) {
            await idbRemoveOutbox(item.clientMessageId);
          } else {
            break;
          }
        } finally {
          flushingIdsRef.current.delete(item.clientMessageId);
        }
      }
    } finally {
      outboxFlushingRef.current = false;
    }
  }, []);

  // Load initial conversation details and message history
  useEffect(() => {
    let isCurrent = true;
    const currentId = conversationId;

    const passedConv = location.state?.conversation;
    const cachedConv = passedConv || cacheGet(`conv_detail_${currentId}`);
    const rawCachedMsgs = cacheGet(`conv_msgs_${currentId}`);
    const cachedMsgs = filterUnexpiredMessages(rawCachedMsgs || []);
    if (cachedConv) {
      setConversation(cachedConv);
      cacheSet(`conv_detail_${currentId}`, cachedConv, 120);
    } else {
      setConversation(null);
    }

    const hasCachedMsgs = cachedMsgs.length > 0;
    const initialMessages = hasCachedMsgs ? cachedMsgs : [];
    setMessages(initialMessages);
    setIsLoading(!hasCachedMsgs);
    setHasMoreNewer(false);
    if (!hasCachedMsgs) {
      setIsPositionReady(false);
    }
    setOtherUserTyping(false);
    setReplyingTo(null);
    setUnreadBannerInfo(null);
    setNewMessagesCount(0);

    // If cached messages exist, schedule pre-paint positioning immediately so frame 1 is never at scrollTop=0
    if (hasCachedMsgs) {
      const cachedUnread = cachedMsgs.find(
        (m) => m.sender_profile_id !== profileRef.current?.profile_id && m.status !== 'seen' && !m.is_read
      );
      if (cachedUnread) {
        const cachedUnreadCount = cachedMsgs.filter(
          (m) => m.sender_profile_id !== profileRef.current?.profile_id && m.status !== 'seen' && !m.is_read
        ).length;
        setUnreadBannerInfo({ firstUnreadId: cachedUnread.id, count: cachedUnreadCount });
        pendingInitialScrollRef.current = {
          type: 'unread',
          id: cachedUnread.id,
          convId: currentId,
          markSeenOnReady: false,
          hasUnread: true,
        };
      } else {
        pendingInitialScrollRef.current = {
          type: 'bottom',
          convId: currentId,
          markSeenOnReady: false,
          hasUnread: false,
        };
      }
    }

    wsService.joinConversation(currentId);

    let initialPositionResolved = false;

    const scheduleInitialPosition = (firstUnreadId, hasUnread = false) => {
      if (initialPositionResolved) return;
      initialPositionResolved = true;
      pendingInitialScrollRef.current = firstUnreadId
        ? { type: 'unread', id: firstUnreadId, convId: currentId, markSeenOnReady: true, hasUnread }
        : { type: 'bottom', convId: currentId, markSeenOnReady: true, hasUnread };
    };

    const loadInitialData = async () => {
      let resolvedFirstUnreadId = null;
      let resolvedHasUnread = false;
      try {
        const cachedConvData = location.state?.conversation || cacheGet(`conv_detail_${currentId}`);
        const latestCachedMsgs = filterUnexpiredMessages(cacheGet(`conv_msgs_${currentId}`) || []);

        let msgPromise;
        if (latestCachedMsgs.length > 0) {
          const realMsgs = latestCachedMsgs.filter((m) => m.id && !String(m.id).startsWith('temp-'));
          const latestId = realMsgs.length > 0 ? Math.max(...realMsgs.map((m) => Number(m.id))) : null;
          if (latestId && isFinite(latestId)) {
            msgPromise = chatService.getMessages(currentId, { since_id: latestId, mark_read: false });
          } else {
            msgPromise = chatService.getMessages(currentId, { limit: 50, mark_read: false });
          }
        } else {
          msgPromise = chatService.getMessages(currentId, { limit: 50, mark_read: false });
        }

        const convPromise = cachedConvData
          ? Promise.resolve({ success: true, conversation: cachedConvData })
          : chatService.getConversationDetail(currentId);

        const [convRes, msgRes] = await Promise.all([convPromise, msgPromise]);

        if (!isCurrent || activeConvIdRef.current !== currentId) {
          return;
        }

        if (convRes.success) {
          setConversation(convRes.conversation);
          cacheSet(`conv_detail_${currentId}`, convRes.conversation, 120);
        }
    if (msgRes.success) {
      if (typeof msgRes.retention_enabled === 'boolean') {
        retentionEnabledRef.current = msgRes.retention_enabled;
        setRetentionEnabled(msgRes.retention_enabled);
        cacheSet('retention_enabled', msgRes.retention_enabled, 300);
      }
      const msgs = applyRetentionFilter(msgRes.messages || []);
      let combinedMsgs = applyRetentionFilter(mergeMessages(messagesRef.current || [], msgs));
          const {
            firstUnreadId,
            unreadCount,
            reconciledMsgs,
          } = resolveInitialUnreadInfo({
            msgRes,
            combinedMsgs,
            currentProfileId: profileRef.current?.profile_id,
          });
          combinedMsgs = reconciledMsgs;

          // If first unread message is outside the loaded page (>50 unread), load around_id
          if (firstUnreadId && !combinedMsgs.some((m) => m.id === firstUnreadId)) {
            const aroundRes = await chatService.getMessages(currentId, {
              around_id: firstUnreadId,
              limit: 60,
              mark_read: false,
            });
            if (!isCurrent || activeConvIdRef.current !== currentId) return;
            if (aroundRes.success && aroundRes.messages?.length > 0) {
              combinedMsgs = filterUnexpiredMessages(aroundRes.messages);
              if (aroundRes.has_more !== undefined) {
                setHasMore(aroundRes.has_more);
              }
              setHasMoreNewer(Boolean(aroundRes.has_more_newer));
            }
          } else if (msgRes.has_more !== undefined) {
            setHasMore(msgRes.has_more);
            setHasMoreNewer(false);
          }

          if (combinedMsgs.length > 0) {
            setMessages(combinedMsgs);
            cacheSet(`conv_msgs_${currentId}`, combinedMsgs, 60);

            const incomingUndelivered = combinedMsgs.filter(
              (m) => m.sender_profile_id !== profileRef.current?.profile_id && m.status === 'sent'
            );
            if (incomingUndelivered.length > 0) {
              wsService.markDelivered(currentId, incomingUndelivered.map((m) => m.id));
            }
          } else if (hasCachedMsgs) {
            setMessages([]);
            cacheSet(`conv_msgs_${currentId}`, [], 60);
          }

          if (firstUnreadId && unreadCount > 0) {
            resolvedFirstUnreadId = firstUnreadId;
            resolvedHasUnread = true;
            setUnreadBannerInfo({ firstUnreadId, count: unreadCount });
          } else {
            setUnreadBannerInfo(null);
          }
        }
      } catch (err) {
        if (!isCurrent || activeConvIdRef.current !== currentId) return;
        showToast(err.message || 'Failed to load conversation.', 'error');
      } finally {
        if (isCurrent && activeConvIdRef.current === currentId) {
          setIsLoading(false);
          scheduleInitialPosition(resolvedFirstUnreadId, resolvedHasUnread);
        }
      }
    };

    // Hydrate any locally queued offline outbox messages for this conversation
    const scope = getCacheUserScope();
    if (scope && scope !== 'anonymous') {
      idbGetOutbox(scope, currentId).then((queuedItems) => {
        if (!isCurrent || activeConvIdRef.current !== currentId || queuedItems.length === 0) return;
        const queuedMsgs = queuedItems.map((q) => ({
          id: `temp-${q.clientMessageId}`,
          client_message_id: q.clientMessageId,
          conversation_id: Number(currentId),
          sender_profile_id: profileRef.current?.profile_id,
          sender_display_name: profileRef.current?.display_name,
          content: q.content,
          status: 'sending',
          created_at: q.createdAtIso || new Date(q.createdAt || Date.now()).toISOString(),
          reply_to_id: q.replyToId || null,
        }));
        setMessages((prev) => mergeMessages(prev, queuedMsgs));
        if (wsService.isConnected) {
          flushOutbox(currentId);
        }
      }).catch(() => {});
    }

    loadInitialData();

    const unsubStatus = wsService.on('connection_status', (data) => {
      setIsWsConnected(data.isConnected);
      if (data.isConnected && isCurrent && activeConvIdRef.current === currentId) {
        flushOutbox(currentId, true);
        syncMissedMessages(currentId);
      }
    });

    const handleVisibilityRecovery = () => {
      if (document.visibilityState === 'visible' && isCurrent && activeConvIdRef.current === currentId) {
        flushOutbox(currentId, true);
        syncMissedMessages(currentId);
      }
    };
    const handleOnlineRecovery = () => {
      if (isCurrent && activeConvIdRef.current === currentId) {
        flushOutbox(currentId, true);
        syncMissedMessages(currentId);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityRecovery);
    window.addEventListener('online', handleOnlineRecovery);

    const unsubMsg = wsService.on('new_message', (data) => {
      const rawMsg = data.message;
      const incomingMsg =
        effectsEnabledRef.current && rawMsg?.metadata?.effect
          ? { ...rawMsg, _playEffect: true }
          : rawMsg;
      if (String(incomingMsg.conversation_id) === String(activeConvIdRef.current)) {
        setMessages((prev) => {
          const merged = mergeMessages(prev, [incomingMsg]);
          cacheSet(`conv_msgs_${activeConvIdRef.current}`, merged, 60);
          return merged;
        });

        if (incomingMsg.sender_profile_id !== profileRef.current?.profile_id) {
          wsService.markDelivered(activeConvIdRef.current, [incomingMsg.id]);
          if (isNearBottomRef.current && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
            markConversationAsRead(activeConvIdRef.current);
          }
        }

        if (isNearBottomRef.current) {
          setTimeout(() => scrollToBottom('smooth'), 50);
        } else {
          setShowScrollBottom(true);
          if (incomingMsg.sender_profile_id !== profileRef.current?.profile_id) {
            setNewMessagesCount((c) => c + 1);
            setUnreadBannerInfo((prev) =>
              prev ? { ...prev, count: prev.count + 1 } : { firstUnreadId: incomingMsg.id, count: 1 }
            );
          }
        }
      }
    });

    const unsubConvUpdate = wsService.on('conversation_update', (data) => {
      const incomingMsg = data.message;
      if (incomingMsg && String(data.conversation_id) === String(activeConvIdRef.current)) {
        const alreadyKnown = messagesRef.current.some(
          (m) =>
            (incomingMsg.id && m.id === incomingMsg.id) ||
            (incomingMsg.client_message_id && m.client_message_id === incomingMsg.client_message_id)
        );
        if (alreadyKnown) {
          return;
        }

        setMessages((prev) => {
          const merged = mergeMessages(prev, [incomingMsg]);
          cacheSet(`conv_msgs_${activeConvIdRef.current}`, merged, 60);
          return merged;
        });

        if (incomingMsg.sender_profile_id !== profileRef.current?.profile_id) {
          wsService.markDelivered(activeConvIdRef.current, [incomingMsg.id]);
          if (isNearBottomRef.current && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
            markConversationAsRead(activeConvIdRef.current);
          }
        }

        if (isNearBottomRef.current) {
          setTimeout(() => scrollToBottom('smooth'), 50);
        } else {
          setShowScrollBottom(true);
          if (incomingMsg.sender_profile_id !== profileRef.current?.profile_id) {
            setNewMessagesCount((c) => c + 1);
            setUnreadBannerInfo((prev) =>
              prev ? { ...prev, count: prev.count + 1 } : { firstUnreadId: incomingMsg.id, count: 1 }
            );
          }
        }
      }
    });

    const unsubAck = wsService.on('message_ack', (data) => {
      if (data?.client_message_id) {
        idbRemoveOutbox(data.client_message_id);
        const cleaner = pendingAckCleanersRef.current.get(data.client_message_id);
        if (cleaner) {
          cleaner();
          pendingAckCleanersRef.current.delete(data.client_message_id);
        }
      }
      setMessages((prev) => {
        let changed = false;
        const updated = prev.map((m) => {
          if (m.client_message_id === data.client_message_id) {
            changed = true;
            return {
              ...m,
              id: data.message_id,
              status: m.status === 'seen' ? 'seen' : m.status === 'delivered' ? 'delivered' : data.status,
            };
          }
          return m;
        });
        if (changed) {
          cacheSet(`conv_msgs_${activeConvIdRef.current}`, updated, 60);
        }
        return updated;
      });
    });

    const unsubDelivered = wsService.on('messages_delivered', (data) => {
      if (String(data.conversation_id) === String(activeConvIdRef.current)) {
        const idSet = new Set(data.message_ids);
        setMessages((prev) => {
          let changed = false;
          const updated = prev.map((m) => {
            if (m.id && idSet.has(m.id) && m.status === 'sent') {
              changed = true;
              return { ...m, status: 'delivered' };
            }
            return m;
          });
          if (changed) {
            cacheSet(`conv_msgs_${activeConvIdRef.current}`, updated, 60);
          }
          return updated;
        });
      }
    });

    const unsubTyping = wsService.on('typing_indicator', (data) => {
      if (String(data.conversation_id) === String(activeConvIdRef.current)) {
        setOtherUserTyping(data.is_typing);
        if (otherTypingTimeoutRef.current) clearTimeout(otherTypingTimeoutRef.current);
        if (data.is_typing) {
          otherTypingTimeoutRef.current = setTimeout(() => {
            setOtherUserTyping(false);
          }, 3000);
        }
      }
    });

    const unsubSeen = wsService.on('messages_seen', (data) => {
      if (String(data.conversation_id) === String(activeConvIdRef.current)) {
        setMessages((prev) => {
          let changed = false;
          const updated = prev.map((m) => {
            const isServerConfirmed =
              Boolean(m.id) &&
              !String(m.id).startsWith('temp-') &&
              m.status !== 'sending' &&
              m.status !== 'failed' &&
              m.status !== 'seen';
            if (m.sender_profile_id === profileRef.current?.profile_id && isServerConfirmed) {
              changed = true;
              return { ...m, status: 'seen' };
            }
            return m;
          });
          if (changed) {
            cacheSet(`conv_msgs_${activeConvIdRef.current}`, updated, 60);
          }
          return updated;
        });
      }
    });

    const unsubPresence = wsService.on('presence_update', (data) => {
      setConversation((prev) => {
        if (!prev || prev.other_participant?.profile_id !== data.profile_id) return prev;
        return {
          ...prev,
          other_participant: {
            ...prev.other_participant,
            is_online: data.is_online,
            last_seen: data.last_seen,
          },
        };
      });
    });

    const unsubEdit = wsService.on('message_edited', (data) => {
      const editedMsg = data.message;
      if (String(editedMsg.conversation_id) === String(activeConvIdRef.current)) {
        setMessages((prev) => {
          const updated = prev.map((m) =>
            m.id === editedMsg.id || (m.client_message_id && m.client_message_id === editedMsg.client_message_id)
              ? { ...m, content: editedMsg.content, is_edited: true }
              : m
          );
          cacheSet(`conv_msgs_${activeConvIdRef.current}`, updated, 60);
          return updated;
        });
      }
    });

    const unsubDelete = wsService.on('message_deleted', (data) => {
      if (String(data.conversation_id) === String(activeConvIdRef.current)) {
        if (data.delete_type === 'everyone') {
          setMessages((prev) => {
            const updated = prev.map((m) =>
              m.id === data.message_id
                ? { ...m, is_deleted: true, content: '', audio_url: null }
                : m
            );
            cacheSet(`conv_msgs_${activeConvIdRef.current}`, updated, 60);
            return updated;
          });
        }
      }
    });

    const unsubExpired = wsService.on('messages_expired', (data) => {
      if (String(data.conversation_id) === String(activeConvIdRef.current)) {
        const expiredIds = new Set(data.expired_message_ids || []);
        const expiredBeforeMs = data.expired_before ? Date.parse(data.expired_before) : null;
        setMessages((prev) => {
          const filtered = filterUnexpiredMessages(
            prev.filter((m) => {
              if (expiredIds.has(m.id)) return false;
              if (expiredBeforeMs && m.created_at && Date.parse(m.created_at) <= expiredBeforeMs) {
                return false;
              }
              return true;
            })
          );
          cacheSet(`conv_msgs_${activeConvIdRef.current}`, filtered, 60);
          return filtered;
        });
      }
    });

    const unsubGiftOk = wsService.on('gift.confirmed', (data) => {
      const entry = data?.idempotency_key ? giftCallbacksRef.current.get(data.idempotency_key) : null;
      if (entry) {
        entry.onConfirmed(data);
      }
    });

    const unsubGiftErr = wsService.on('gift.error', (data) => {
      const entry = data?.idempotency_key ? giftCallbacksRef.current.get(data.idempotency_key) : null;
      if (entry) {
        entry.onError(data?.message || 'Could not send gift.');
      }
    });

    return () => {
      isCurrent = false;
      audioPlayerManager.stopAll();
      wsService.leaveConversation(currentId);
      unsubStatus();
      unsubMsg();
      unsubConvUpdate();
      unsubAck();
      unsubDelivered();
      unsubTyping();
      unsubSeen();
      unsubPresence();
      unsubEdit();
      unsubDelete();
      unsubExpired();
      unsubGiftOk();
      unsubGiftErr();
      document.removeEventListener('visibilitychange', handleVisibilityRecovery);
      window.removeEventListener('online', handleOnlineRecovery);
      if (otherTypingTimeoutRef.current) clearTimeout(otherTypingTimeoutRef.current);
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    };
  }, [conversationId, scrollToBottom, syncMissedMessages, flushOutbox, markConversationAsRead, showToast]);

  // Periodic 60s client-side expiry sweep for open conversations when retention is enabled
  useEffect(() => {
    if (!retentionEnabled) return undefined;
    const timer = setInterval(() => {
      setMessages((prev) => {
        const filtered = filterUnexpiredMessages(prev);
        if (filtered.length !== prev.length) {
          cacheSet(`conv_msgs_${activeConvIdRef.current}`, filtered, 60);
          return filtered;
        }
        return prev;
      });
    }, 60_000);
    return () => clearInterval(timer);
  }, [retentionEnabled]);

  // Close menu on click outside, scroll, Escape
  useEffect(() => {
    const handleCloseMenu = () => {
      setActiveMenuMessage(null);
      setMenuPosition(null);
    };

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        handleCloseMenu();
        if (editingMessageId) setEditingMessageId(null);
      }
    };

    window.addEventListener('click', handleCloseMenu);
    window.addEventListener('scroll', handleCloseMenu, true);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('click', handleCloseMenu);
      window.removeEventListener('scroll', handleCloseMenu, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [editingMessageId]);

  const handleTouchStart = useCallback((msg, e) => {
    if (msg.is_deleted) return;
    const touch = e.touches[0];
    touchStartPosRef.current = { x: touch.clientX, y: touch.clientY };

    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);

    longPressTimerRef.current = setTimeout(() => {
      if (navigator.vibrate) navigator.vibrate(40);
      setActiveMenuMessage(msg);
      setMenuPosition({
        x: Math.max(10, Math.min(touch.clientX - 60, window.innerWidth - 160)),
        y: Math.max(10, Math.min(touch.clientY - 40, window.innerHeight - 200)),
      });
    }, 450);
  }, []);

  const handleTouchMove = useCallback((e) => {
    if (!longPressTimerRef.current) return;
    const touch = e.touches[0];
    const dx = Math.abs(touch.clientX - touchStartPosRef.current.x);
    const dy = Math.abs(touch.clientY - touchStartPosRef.current.y);
    if (dx > 18 || dy > 18) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const handleTouchEnd = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const handleContextMenu = useCallback((msg, e) => {
    if (msg.is_deleted) return;
    e.preventDefault();
    e.stopPropagation();
    setActiveMenuMessage(msg);
    setMenuPosition({
      x: Math.max(10, Math.min(e.clientX, window.innerWidth - 160)),
      y: Math.max(10, Math.min(e.clientY, window.innerHeight - 200)),
    });
  }, []);

  const handleThreeDotClick = useCallback((msg, e) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    setActiveMenuMessage(msg);
    setMenuPosition({
      x: Math.max(10, Math.min(rect.left - 50, window.innerWidth - 160)),
      y: Math.max(10, Math.min(rect.bottom + 4, window.innerHeight - 200)),
    });
  }, []);

  const handleStartReply = useCallback((msg) => {
    if (!msg || msg.is_deleted) return;
    setActiveMenuMessage(null);
    setReplyingTo(msg);
    setTimeout(() => {
      messageInputRef.current?.focus();
    }, 50);
  }, []);

  const handleCancelReply = useCallback(() => {
    setReplyingTo(null);
  }, []);

  const handleJumpToMessage = useCallback(async (targetId) => {
    if (!targetId) return;
    const el = document.getElementById(`msg-${targetId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.remove('reply-highlight');
      void el.offsetWidth;
      el.classList.add('reply-highlight');
      setTimeout(() => {
        el.classList.remove('reply-highlight');
      }, 1600);
      return;
    }

    const currentId = activeConvIdRef.current;
    try {
      const res = await chatService.getMessages(currentId, { around_id: targetId, limit: 30, mark_read: false });
      if (res.success && res.messages?.length > 0 && activeConvIdRef.current === currentId) {
        setMessages((prev) => {
          if (activeConvIdRef.current !== currentId) return prev;
          const merged = mergeMessages(prev, res.messages);
          cacheSet(`conv_msgs_${currentId}`, merged, 60);
          return merged;
        });
        setTimeout(() => {
          const targetEl = document.getElementById(`msg-${targetId}`);
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            targetEl.classList.remove('reply-highlight');
            void targetEl.offsetWidth;
            targetEl.classList.add('reply-highlight');
            setTimeout(() => {
              targetEl.classList.remove('reply-highlight');
            }, 1600);
          } else {
            showToast('Original message could not be found.', 'info');
          }
        }, 100);
      } else {
        showToast('Original message could not be loaded.', 'info');
      }
    } catch {
      showToast('Failed to load replied message.', 'error');
    }
  }, [showToast]);

  const handleCopyMessage = useCallback((msg) => {
    if (msg.content) {
      navigator.clipboard.writeText(msg.content);
      showToast('Copied to clipboard', 'success');
    }
    setActiveMenuMessage(null);
  }, [showToast]);

  const handleStartEdit = useCallback((msg) => {
    if (msg.is_deleted || msg.message_type !== 'text') return;
    setEditingMessageId(msg.id);
    setEditingText(msg.content);
    setActiveMenuMessage(null);
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingMessageId(null);
    setEditingText('');
  }, []);

  const handleSaveEdit = useCallback(async (msgId) => {
    const trimmed = editingTextRef.current.trim();
    if (!trimmed) {
      showToast('Message cannot be empty', 'error');
      return;
    }

    const currentId = activeConvIdRef.current;
    const originalMsg = messagesRef.current.find((m) => m.id === msgId);
    const prevContent = originalMsg?.content;

    setMessages((prev) => {
      const updated = prev.map((m) => (m.id === msgId ? { ...m, content: trimmed, is_edited: true } : m));
      cacheSet(`conv_msgs_${currentId}`, updated, 60);
      return updated;
    });
    setEditingMessageId(null);
    setEditingText('');

    try {
      const res = await chatService.editMessage(currentId, msgId, trimmed);
      if (!res.success) {
        setMessages((prev) => {
          const reverted = prev.map((m) =>
            m.id === msgId ? { ...m, content: prevContent, is_edited: originalMsg?.is_edited } : m
          );
          cacheSet(`conv_msgs_${currentId}`, reverted, 60);
          return reverted;
        });
        showToast(res.message || 'Failed to edit message', 'error');
      }
    } catch (err) {
      setMessages((prev) => {
        const reverted = prev.map((m) =>
          m.id === msgId ? { ...m, content: prevContent, is_edited: originalMsg?.is_edited } : m
        );
        cacheSet(`conv_msgs_${currentId}`, reverted, 60);
        return reverted;
      });
      showToast(err.message || 'Failed to edit message', 'error');
    }
  }, [showToast]);

  const handlePromptDelete = useCallback((msg) => {
    setDeletingMessage(msg);
    setActiveMenuMessage(null);
    setIsDeleteModalOpen(true);
  }, []);

  const handleConfirmDelete = async (type) => {
    if (!deletingMessage) return;
    const msgId = deletingMessage.id;
    const originalMsg = deletingMessage;
    const currentId = activeConvIdRef.current;

    setIsDeleting(true);

    if (type === 'me') {
      setMessages((prev) => {
        const filtered = prev.filter((m) => m.id !== msgId);
        cacheSet(`conv_msgs_${currentId}`, filtered, 60);
        return filtered;
      });
    } else {
      setMessages((prev) => {
        const updated = prev.map((m) =>
          m.id === msgId ? { ...m, is_deleted: true, content: '', audio_url: null } : m
        );
        cacheSet(`conv_msgs_${currentId}`, updated, 60);
        return updated;
      });
    }

    setIsDeleteModalOpen(false);
    setDeletingMessage(null);

    try {
      const res = await chatService.deleteMessage(currentId, msgId, type);
      if (!res.success) {
        setMessages((prev) => {
          const reverted = mergeMessages(prev, [originalMsg]);
          cacheSet(`conv_msgs_${currentId}`, reverted, 60);
          return reverted;
        });
        showToast(res.message || 'Failed to delete message', 'error');
      }
    } catch (err) {
      setMessages((prev) => {
        const reverted = mergeMessages(prev, [originalMsg]);
        cacheSet(`conv_msgs_${currentId}`, reverted, 60);
        return reverted;
      });
      showToast(err.message || 'Failed to delete message', 'error');
    } finally {
      setIsDeleting(false);
    }
  };

  const loadOlderMessages = useCallback(async () => {
    const targetId = activeConvIdRef.current;
    const currentMsgs = messagesRef.current;
    if (currentMsgs.length === 0 || loadingOlderRef.current) return;

    const container = chatContainerRef.current;
    const oldScrollHeight = container ? container.scrollHeight : 0;
    setLoadingOlder(true);

    const oldestMsg = currentMsgs.find((m) => m.id && !String(m.id).startsWith('temp-'));
    if (!oldestMsg) {
      setLoadingOlder(false);
      return;
    }

    try {
      const res = await chatService.getMessages(targetId, { before_id: oldestMsg.id, limit: 30, mark_read: false });
      if (res.success && activeConvIdRef.current === targetId) {
        setMessages((prev) => {
          if (activeConvIdRef.current !== targetId) return prev;
          const merged = mergeMessages(prev, res.messages || []);
          cacheSet(`conv_msgs_${targetId}`, merged, 60);
          return merged;
        });
        setHasMore(res.has_more);

        requestAnimationFrame(() => {
          if (container) {
            const newScrollHeight = container.scrollHeight;
            container.scrollTop = newScrollHeight - oldScrollHeight;
          }
        });
      }
    } catch (err) {
      console.error('Failed to load older messages:', err);
    } finally {
      if (activeConvIdRef.current === targetId) {
        setLoadingOlder(false);
      }
    }
  }, []);

  const loadNewerMessages = useCallback(async () => {
    if (!hasMoreNewerRef.current || loadingNewerRef.current) return;
    const currentMsgs = messagesRef.current;
    const realMsgs = currentMsgs.filter((m) => m.id && !String(m.id).startsWith('temp-'));
    if (realMsgs.length === 0) return;

    const targetId = activeConvIdRef.current;
    const newestMsg = realMsgs[realMsgs.length - 1];
    setLoadingNewer(true);

    try {
      const res = await chatService.getMessages(targetId, {
        since_id: newestMsg.id,
        limit: 40,
        direction: 'asc',
        mark_read: false,
      });
      if (res.success && activeConvIdRef.current === targetId) {
        const incoming = filterUnexpiredMessages(res.messages || []);
        setMessages((prev) => {
          if (activeConvIdRef.current !== targetId) return prev;
          const merged = filterUnexpiredMessages(mergeMessages(prev, incoming));
          cacheSet(`conv_msgs_${targetId}`, merged, 60);
          return merged;
        });
        setHasMoreNewer(Boolean(res.has_more_newer));
        if (!res.has_more_newer) {
          markConversationAsRead(targetId);
        }
      }
    } catch (err) {
      console.error('Failed to load newer messages:', err);
    } finally {
      if (activeConvIdRef.current === targetId) {
        setLoadingNewer(false);
      }
    }
  }, [markConversationAsRead]);

  const handleScroll = useCallback((e) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    const fromBottom = scrollHeight - scrollTop - clientHeight;
    const nowNearBottom = fromBottom < 100;
    isNearBottomRef.current = nowNearBottom;
    setShowScrollBottom(fromBottom >= 150 || hasMoreNewerRef.current);

    if (nowNearBottom) {
      if (hasMoreNewerRef.current && !loadingNewerRef.current) {
        loadNewerMessages();
      }
      setNewMessagesCount((prev) => {
        if (prev > 0 && activeConvIdRef.current) {
          markConversationAsRead(activeConvIdRef.current);
        }
        return 0;
      });
    }

    if (scrollTop < 50 && hasMoreRef.current && !loadingOlderRef.current) {
      loadOlderMessages();
    }
  }, [loadOlderMessages, loadNewerMessages, markConversationAsRead]);

  const buildOptimisticReply = (replyTarget) => {
    if (!replyTarget) return null;
    return {
      id: replyTarget.id,
      sender_profile_id: replyTarget.sender_profile_id,
      sender_display_name: replyTarget.sender_display_name,
      content: replyTarget.content,
      message_type: replyTarget.message_type,
      duration_seconds: replyTarget.duration_seconds,
      thumbnail_url: replyTarget.thumbnail_url || replyTarget.image_url || replyTarget.local_preview_url,
      is_deleted: !!replyTarget.is_deleted,
    };
  };

  const handleSendText = useCallback(async (text) => {
    const currentId = activeConvIdRef.current;
    const clientMsgId = `cli-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const replyTarget = replyingToRef.current;
    const replyToId = replyTarget?.id && !String(replyTarget.id).startsWith('temp-') ? replyTarget.id : null;

    const optimisticMsg = {
      id: `temp-${Date.now()}`,
      client_message_id: clientMsgId,
      conversation_id: Number(currentId),
      sender_profile_id: profileRef.current?.profile_id,
      sender_display_name: profileRef.current?.display_name,
      content: text,
      status: 'sending',
      created_at: new Date().toISOString(),
      reply_to_id: replyToId,
      reply_to_details: buildOptimisticReply(replyTarget),
    };

    setMessages((prev) => {
      const updated = [...prev, optimisticMsg];
      cacheSet(`conv_msgs_${currentId}`, updated, 60);
      return updated;
    });
    setReplyingTo(null);
    requestAnimationFrame(() => {
      scrollToBottom('smooth');
      setTimeout(() => scrollToBottom('smooth'), 50);
    });

    // Persist immediately to IndexedDB outbox so abrupt WS disconnects never silently drop pending messages
    idbEnqueueOutbox(getCacheUserScope(), {
      clientMessageId: clientMsgId,
      conversationId: Number(currentId),
      content: text,
      replyToId,
      createdAtIso: optimisticMsg.created_at,
      status: 'pending',
    });

    const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    const sentWs = !isOffline && wsService.sendMessage(currentId, text, clientMsgId, replyToId);
    if (!sentWs) {
      if (isOffline) {
        showToast('Offline — message queued to send automatically.', 'info');
        return;
      }
      const clearBusy = markBusy();
      try {
        const res = await chatService.sendMessage(currentId, text, clientMsgId, replyToId);
        if (res.success && activeConvIdRef.current === currentId) {
          idbRemoveOutbox(clientMsgId);
          setMessages((prev) => {
            const merged = mergeMessages(prev, [res.message]);
            cacheSet(`conv_msgs_${currentId}`, merged, 60);
            return merged;
          });
        }
      } catch (err) {
        if (!err?.status) {
          showToast('Connection unstable — message queued for auto-retry.', 'info');
        } else {
          idbRemoveOutbox(clientMsgId);
          setMessages((prev) => {
            const updated = prev.map((m) =>
              m.client_message_id === clientMsgId ? { ...m, status: 'failed' } : m
            );
            cacheSet(`conv_msgs_${currentId}`, updated, 60);
            return updated;
          });
          showToast(err.message || 'Failed to send message. Tap Retry.', 'error');
        }
      } finally {
        clearBusy();
      }
    } else {
      const clearBusy = markBusy();
      pendingAckCleanersRef.current.set(clientMsgId, clearBusy);
      setTimeout(() => {
        const cleaner = pendingAckCleanersRef.current.get(clientMsgId);
        if (cleaner) {
          cleaner();
          pendingAckCleanersRef.current.delete(clientMsgId);
        }
        setMessages((prev) => {
          const target = prev.find((m) => m.client_message_id === clientMsgId);
          if (target && target.status === 'sending') {
            const updated = prev.map((m) =>
              m.client_message_id === clientMsgId ? { ...m, status: 'failed' } : m
            );
            cacheSet(`conv_msgs_${currentId}`, updated, 60);
            return updated;
          }
          return prev;
        });
      }, 8000);
    }
  }, [scrollToBottom, showToast]);

  const handleSendGift = useCallback((giftOrKey, existingIdempotencyKey = null) => {
    const currentId = activeConvIdRef.current;
    if (!currentId) return;

    const giftKey = typeof giftOrKey === 'string' ? giftOrKey : giftOrKey?.key;
    if (!giftKey) return;

    const catalogGift = DEFAULT_CATALOGS.gifts.find((g) => g.key === giftKey);
    const giftMeta = {
      key: giftKey,
      name: (typeof giftOrKey === 'object' && giftOrKey?.name) || catalogGift?.name || giftKey,
      emoji: (typeof giftOrKey === 'object' && giftOrKey?.emoji) || catalogGift?.emoji || '🎁',
      cost: (typeof giftOrKey === 'object' && giftOrKey?.cost) ?? catalogGift?.cost ?? 0,
      animation: (typeof giftOrKey === 'object' && giftOrKey?.animation) || catalogGift?.animation || 'pulse',
    };

    const idempotencyKey =
      existingIdempotencyKey ||
      `gift-${currentId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const pendingGiftMsg = {
      id: `temp-${idempotencyKey}`,
      client_message_id: idempotencyKey,
      conversation_id: Number(currentId),
      sender_profile_id: profileRef.current?.profile_id,
      sender_display_name: profileRef.current?.display_name,
      content: `Sent a ${giftMeta.name} ${giftMeta.emoji}`,
      message_type: 'gift',
      metadata: {
        gift_key: giftMeta.key,
        gift_name: giftMeta.name,
        gift_emoji: giftMeta.emoji,
        coin_cost: giftMeta.cost,
        animation: giftMeta.animation,
      },
      status: 'sending',
      created_at: new Date().toISOString(),
    };

    // Immediately insert/update pending bubble (<50ms) and reserve hold locally
    setMessages((prev) => {
      const exists = prev.some((m) => m.client_message_id === idempotencyKey);
      const updated = exists
        ? prev.map((m) => (m.client_message_id === idempotencyKey ? { ...m, status: 'sending' } : m))
        : [...prev, pendingGiftMsg];
      cacheSet(`conv_msgs_${currentId}`, updated, 60);
      return updated;
    });
    addPendingGiftHold(idempotencyKey, giftMeta.cost);
    requestAnimationFrame(() => {
      scrollToBottom('smooth');
    });

    let settled = false;
    let wsTimeout = null;

    const cleanupEntry = () => {
      if (wsTimeout) clearTimeout(wsTimeout);
      giftCallbacksRef.current.delete(idempotencyKey);
    };

    const handleConfirmed = (res) => {
      if (settled) return;
      settled = true;
      cleanupEntry();
      applyConfirmedGiftResult(idempotencyKey, res?.wallet, {
        key: giftMeta.key,
        cost: giftMeta.cost,
        newlyUnlockedBadges: res?.newly_unlocked_badges,
      });
      if (res?.message && activeConvIdRef.current === currentId) {
        setMessages((prev) => {
          const merged = mergeMessages(prev, [res.message]);
          cacheSet(`conv_msgs_${currentId}`, merged, 60);
          return merged;
        });
      }
      showToast('Gift sent!', 'success');
    };

    const handleFailed = (errMessage) => {
      if (settled) return;
      settled = true;
      cleanupEntry();
      releasePendingGiftHold(idempotencyKey);
      if (activeConvIdRef.current === currentId) {
        setMessages((prev) => {
          const updated = prev.map((m) =>
            m.client_message_id === idempotencyKey ? { ...m, status: 'failed' } : m
          );
          cacheSet(`conv_msgs_${currentId}`, updated, 60);
          return updated;
        });
      }
      showToast(errMessage || 'Could not send gift. Tap Retry.', 'error');
    };

    const sendViaHttp = async () => {
      try {
        const res = await gameService.sendGift(currentId, giftMeta.key, idempotencyKey);
        handleConfirmed(res);
      } catch (err) {
        handleFailed(err?.message || 'Could not send gift.');
      }
    };

    const canUseWs =
      typeof navigator === 'undefined' || navigator.onLine
        ? wsService.isConnected && wsService.supportsGiftActions
        : false;

    if (canUseWs) {
      giftCallbacksRef.current.set(idempotencyKey, {
        onConfirmed: handleConfirmed,
        onError: handleFailed,
      });
      wsTimeout = setTimeout(() => {
        if (!settled) {
          handleFailed('Gift request timed out. Tap Retry.');
        }
      }, 9000);
      const sent = wsService.sendGift(currentId, giftMeta.key, idempotencyKey);
      if (!sent) {
        cleanupEntry();
        sendViaHttp();
      }
    } else {
      sendViaHttp();
    }
  }, [addPendingGiftHold, releasePendingGiftHold, applyConfirmedGiftResult, scrollToBottom, showToast]);

  const handleRetry = useCallback(async (failedMsg) => {
    if (!failedMsg || !failedMsg.client_message_id) return;
    const currentId = activeConvIdRef.current;

    setMessages((prev) => {
      const updated = prev.map((m) =>
        m.client_message_id === failedMsg.client_message_id ? { ...m, status: 'sending' } : m
      );
      cacheSet(`conv_msgs_${currentId}`, updated, 60);
      return updated;
    });

    if (failedMsg.message_type === 'gift') {
      handleSendGift(failedMsg.metadata?.gift_key || failedMsg.metadata, failedMsg.client_message_id);
      return;
    }

    if (failedMsg.message_type === 'voice') {
      try {
        if (failedMsg.audio_url && failedMsg.audio_url.startsWith('blob:')) {
          const resp = await fetch(failedMsg.audio_url);
          const blob = await resp.blob();
          const res = await chatService.sendVoiceMessage(
            currentId,
            blob,
            failedMsg.duration_seconds,
            failedMsg.client_message_id
          );
          if (res.success && activeConvIdRef.current === currentId) {
            setMessages((prev) => {
              const merged = mergeMessages(prev, [res.message]);
              cacheSet(`conv_msgs_${currentId}`, merged, 60);
              return merged;
            });
            return;
          }
        }
      } catch {
        setMessages((prev) => {
          const updated = prev.map((m) =>
            m.client_message_id === failedMsg.client_message_id ? { ...m, status: 'failed' } : m
          );
          cacheSet(`conv_msgs_${currentId}`, updated, 60);
          return updated;
        });
        showToast('Voice retry failed. Please record again.', 'error');
        return;
      }
    }

    const sentWs = wsService.sendMessage(currentId, failedMsg.content, failedMsg.client_message_id);
    if (!sentWs) {
      try {
        const res = await chatService.sendMessage(currentId, failedMsg.content, failedMsg.client_message_id);
        if (res.success && activeConvIdRef.current === currentId) {
          setMessages((prev) => {
            const merged = mergeMessages(prev, [res.message]);
            cacheSet(`conv_msgs_${currentId}`, merged, 60);
            return merged;
          });
        }
      } catch {
        setMessages((prev) => {
          const updated = prev.map((m) =>
            m.client_message_id === failedMsg.client_message_id ? { ...m, status: 'failed' } : m
          );
          cacheSet(`conv_msgs_${currentId}`, updated, 60);
          return updated;
        });
        showToast('Retry failed. Please check your connection.', 'error');
      }
    }
  }, [showToast, handleSendGift]);

  const handleSendVoiceMessage = useCallback(async (audioBlob, durationSec) => {
    const currentId = activeConvIdRef.current;
    const clientMsgId = `cli-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const localBlobUrl = URL.createObjectURL(audioBlob);
    const replyTarget = replyingToRef.current;
    const replyToId = replyTarget?.id && !String(replyTarget.id).startsWith('temp-') ? replyTarget.id : null;

    const optimisticVoiceMsg = {
      id: `temp-${Date.now()}`,
      client_message_id: clientMsgId,
      conversation_id: Number(currentId),
      sender_profile_id: profileRef.current?.profile_id,
      sender_display_name: profileRef.current?.display_name,
      content: '',
      message_type: 'voice',
      audio_url: localBlobUrl,
      duration_seconds: Math.round(durationSec) || 1,
      status: 'sending',
      created_at: new Date().toISOString(),
      reply_to_id: replyToId,
      reply_to_details: buildOptimisticReply(replyTarget),
    };

    setMessages((prev) => {
      const updated = [...prev, optimisticVoiceMsg];
      cacheSet(`conv_msgs_${currentId}`, updated, 60);
      return updated;
    });
    setReplyingTo(null);
    requestAnimationFrame(() => {
      scrollToBottom('smooth');
      setTimeout(() => scrollToBottom('smooth'), 50);
    });

    const clearBusy = markBusy();
    try {
      const res = await chatService.sendVoiceMessage(currentId, audioBlob, durationSec, clientMsgId, replyToId);
      if (res.success && activeConvIdRef.current === currentId) {
        setMessages((prev) => {
          const merged = mergeMessages(prev, [res.message]);
          cacheSet(`conv_msgs_${currentId}`, merged, 60);
          return merged;
        });
        setTimeout(() => {
          try { URL.revokeObjectURL(localBlobUrl); } catch (_) {}
        }, 1500);
      }
    } catch (err) {
      setMessages((prev) => {
        const updated = prev.map((m) =>
          m.client_message_id === clientMsgId ? { ...m, status: 'failed' } : m
        );
        cacheSet(`conv_msgs_${currentId}`, updated, 60);
        return updated;
      });
      showToast(err.message || 'Failed to upload voice message. Tap Retry.', 'error');
    } finally {
      clearBusy();
    }
  }, [scrollToBottom, showToast]);

  const uploadVideoWithMeta = useCallback(async (currentId, clientMsgId, entry) => {
    const abortController = new AbortController();
    entry.abortController = abortController;
    pendingVideoUploadsRef.current.set(clientMsgId, entry);

    activeVideoUploadsCountRef.current += 1;
    const clearBusy = markBusy();
    try {
      const res = await chatService.sendVideoMessage(currentId, entry.file, {
        clientMessageId: clientMsgId,
        replyToId: entry.replyToId,
        durationSeconds: entry.durationSeconds,
        width: entry.width,
        height: entry.height,
        thumbnailBlob: entry.thumbnailBlob,
        uploadSource: entry.uploadSource || 'gallery',
        abortSignal: abortController.signal,
        onProgress: (pct) => {
          setMessages((prev) =>
            prev.map((m) =>
              m.client_message_id === clientMsgId ? { ...m, uploadProgress: pct } : m
            )
          );
        },
      });
      if (res?.success && activeConvIdRef.current === currentId) {
        setMessages((prev) => {
          const merged = filterUnexpiredMessages(mergeMessages(prev, [res.message]));
          cacheSet(`conv_msgs_${currentId}`, merged, 60);
          return merged;
        });
        pendingVideoUploadsRef.current.delete(clientMsgId);
        setTimeout(() => {
          if (entry.localPreviewUrl) try { URL.revokeObjectURL(entry.localPreviewUrl); } catch (_) {}
          if (entry.localThumbUrl) try { URL.revokeObjectURL(entry.localThumbUrl); } catch (_) {}
        }, 1500);
      }
    } catch (err) {
      const isCancelled = err?.name === 'AbortError';
      if (isCancelled) {
        setMessages((prev) => {
          const filtered = prev.filter((m) => m.client_message_id !== clientMsgId);
          cacheSet(`conv_msgs_${currentId}`, filtered, 60);
          return filtered;
        });
        pendingVideoUploadsRef.current.delete(clientMsgId);
        if (entry.localPreviewUrl) try { URL.revokeObjectURL(entry.localPreviewUrl); } catch (_) {}
        if (entry.localThumbUrl) try { URL.revokeObjectURL(entry.localThumbUrl); } catch (_) {}
      } else {
        setMessages((prev) => {
          const updated = prev.map((m) =>
            m.client_message_id === clientMsgId
              ? { ...m, status: 'failed', uploadError: err?.message || 'Upload failed' }
              : m
          );
          cacheSet(`conv_msgs_${currentId}`, updated, 60);
          return updated;
        });
        showToast(err?.message || 'Failed to upload video. Tap Retry.', 'error');
      }
    } finally {
      activeVideoUploadsCountRef.current = Math.max(0, activeVideoUploadsCountRef.current - 1);
      clearBusy();
    }
  }, [showToast]);

  const handleSendVideo = useCallback(async (file, source = 'gallery') => {
    const currentId = activeConvIdRef.current;
    if (!currentId || !file) return;

    if (activeVideoUploadsCountRef.current >= 2) {
      showToast('Please wait for an active video upload to finish before starting another.', 'info');
      return;
    }

    const validation = validateVideoFile(file, { source });
    if (!validation.valid) {
      showToast(validation.error, 'error');
      return;
    }

    let meta;
    try {
      meta = await extractVideoMetadataAndThumbnail(file, { source });
    } catch (err) {
      showToast(err?.message || 'Invalid video file.', 'error');
      return;
    }

    const clientMsgId = `vid-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const replyTarget = replyingToRef.current;
    const replyToId = replyTarget?.id && !String(replyTarget.id).startsWith('temp-') ? replyTarget.id : null;
    const localPreviewUrl = URL.createObjectURL(file);
    const localThumbUrl = meta.thumbnailBlob ? URL.createObjectURL(meta.thumbnailBlob) : null;

    const optimisticVideoMsg = {
      id: `temp-${clientMsgId}`,
      client_message_id: clientMsgId,
      conversation_id: Number(currentId),
      sender_profile_id: profileRef.current?.profile_id,
      sender_display_name: profileRef.current?.display_name,
      content: '',
      message_type: 'video',
      local_preview_url: localPreviewUrl,
      local_thumb_url: localThumbUrl,
      video_width: meta.width,
      video_height: meta.height,
      duration_seconds: meta.durationSeconds,
      file_size: file.size,
      uploadProgress: 0,
      status: 'sending',
      created_at: new Date().toISOString(),
      reply_to_id: replyToId,
      reply_to_details: buildOptimisticReply(replyTarget),
    };

    setMessages((prev) => {
      const updated = [...prev, optimisticVideoMsg];
      cacheSet(`conv_msgs_${currentId}`, updated, 60);
      return updated;
    });
    setReplyingTo(null);
    requestAnimationFrame(() => {
      scrollToBottom('smooth');
      setTimeout(() => scrollToBottom('smooth'), 50);
    });

    await uploadVideoWithMeta(currentId, clientMsgId, {
      file,
      durationSeconds: meta.durationSeconds,
      width: meta.width,
      height: meta.height,
      thumbnailBlob: meta.thumbnailBlob,
      uploadSource: source,
      replyToId,
      localPreviewUrl,
      localThumbUrl,
    });
  }, [scrollToBottom, showToast, uploadVideoWithMeta]);

  const handleCancelVideoUpload = useCallback((msg) => {
    const entry = msg?.client_message_id
      ? pendingVideoUploadsRef.current.get(msg.client_message_id)
      : null;
    if (entry?.abortController) {
      entry.abortController.abort();
    }
  }, []);

  const handleRetryVideo = useCallback((failedMsg) => {
    const currentId = activeConvIdRef.current;
    const clientMsgId = failedMsg?.client_message_id;
    const entry = clientMsgId ? pendingVideoUploadsRef.current.get(clientMsgId) : null;
    if (!entry) {
      showToast('Video file is no longer available. Please select again.', 'error');
      return;
    }
    setMessages((prev) =>
      prev.map((m) =>
        m.client_message_id === clientMsgId
          ? { ...m, status: 'sending', uploadProgress: 0, uploadError: null }
          : m
      )
    );
    uploadVideoWithMeta(currentId, clientMsgId, entry);
  }, [showToast, uploadVideoWithMeta]);

  const sendImageFile = useCallback(async (file, existingClientMsgId = null) => {
    const currentId = activeConvIdRef.current;
    if (!currentId || !file) return;

    if (file.size > 10 * 1024 * 1024) {
      showToast('Image exceeds 10MB limit.', 'error');
      return;
    }

    const clientMsgId = existingClientMsgId || `img-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const { file: uploadFile, width: imgWidth, height: imgHeight } = await compressImageFile(file, {
      maxDimension: 1600,
      quality: 0.82,
    });
    pendingImageFilesRef.current.set(clientMsgId, uploadFile);

    const replyTarget = replyingToRef.current;
    const replyToId = replyTarget?.id && !String(replyTarget.id).startsWith('temp-') ? replyTarget.id : null;
    const localPreviewUrl = URL.createObjectURL(uploadFile);

    const optimisticImgMsg = {
      id: clientMsgId,
      client_message_id: clientMsgId,
      conversation_id: currentId,
      sender_profile_id: profileRef.current?.profile_id,
      sender_display_name: profileRef.current?.display_name,
      message_type: 'image',
      image_width: imgWidth,
      image_height: imgHeight,
      local_preview_url: localPreviewUrl,
      status: 'sending',
      created_at: new Date().toISOString(),
      reply_to_id: replyToId,
      reply_to_details: buildOptimisticReply(replyTarget),
    };

    setMessages((prev) => {
      const filtered = prev.filter((m) => m.client_message_id !== clientMsgId);
      const updated = [...filtered, optimisticImgMsg];
      cacheSet(`conv_msgs_${currentId}`, updated, 60);
      return updated;
    });
    setReplyingTo(null);
    requestAnimationFrame(() => {
      scrollToBottom('smooth');
      setTimeout(() => scrollToBottom('smooth'), 50);
    });

    const clearBusy = markBusy();
    try {
      const res = await chatService.sendImageMessage(currentId, uploadFile, clientMsgId, null, replyToId);
      if (res.success && activeConvIdRef.current === currentId) {
        pendingImageFilesRef.current.delete(clientMsgId);
        setMessages((prev) => {
          const merged = mergeMessages(prev, [res.message]);
          cacheSet(`conv_msgs_${currentId}`, merged, 60);
          return merged;
        });
        setTimeout(() => {
          try { URL.revokeObjectURL(localPreviewUrl); } catch (_) {}
        }, 1500);
      }
    } catch (err) {
      setMessages((prev) => {
        const updated = prev.map((m) =>
          m.client_message_id === clientMsgId ? { ...m, status: 'failed' } : m
        );
        cacheSet(`conv_msgs_${currentId}`, updated, 60);
        return updated;
      });
      showToast(err.message || 'Failed to upload photo. Tap to retry.', 'error');
    } finally {
      clearBusy();
    }
  }, [scrollToBottom, showToast]);

  const handleRetryImage = useCallback((msg) => {
    const file = pendingImageFilesRef.current.get(msg.client_message_id);
    if (file) {
      sendImageFile(file, msg.client_message_id);
    } else {
      showToast('Please re-select the photo to retry.', 'info');
    }
  }, [sendImageFile, showToast]);

  const handleBack = useCallback(() => navigate('/dashboard'), [navigate]);
  const handleToggleGamePanel = useCallback(() => setIsGamePanelOpen((prev) => !prev), []);
  const handleOpenGifts = useCallback(() => setIsGiftDrawerOpen((prev) => !prev), []);

  // Restore active/pending game session on conversation load/refresh
  useEffect(() => {
    let active = true;
    obsoleteGameIdsRef.current.clear();
    setGameSession(null);
    setGameReward(null);
    setIsGameMinimized(false);
    setIsGamePanelOpen(false);
    setIsGiftDrawerOpen(false);

    gameService.getActiveForConversation(conversationId)
      .then((res) => {
        if (active && res?.success && res.session) {
          setGameSession(res.session);
        }
      })
      .catch(() => {});

    const handleGameWs = (data) => {
      const s = data?.session;
      if (!s || String(s.conversation_id) !== String(activeConvIdRef.current)) return;
      if (obsoleteGameIdsRef.current.has(s.id)) return;

      if (data.type === 'game.decline' || data.type === 'game.cancel' || data.type === 'game.expired' || data.type === 'game.abandon') {
        obsoleteGameIdsRef.current.add(s.id);
        setGameSession((prev) => (prev && prev.id !== s.id ? prev : null));
        setGameReward(null);
        if (data.type === 'game.decline') showToast('Game invitation declined.', 'info');
        if (data.type === 'game.abandon') showToast('Game session ended.', 'info');
        return;
      }

      setGameSession((prev) => {
        if (prev && prev.id === s.id && s.version < prev.version) return prev;
        if (prev && prev.id !== s.id) {
          if (data.type === 'game.start') {
            obsoleteGameIdsRef.current.add(prev.id);
            return s;
          }
          if (prev.status === 'ACTIVE' && s.status === 'COMPLETED') return prev;
        }
        return s;
      });
      if (data.type === 'game.invite' || data.type === 'game.start') {
        setIsGameMinimized(false);
        setIsGamePanelOpen(false);
        if (data.type === 'game.start') setGameReward(null);
      }
      if (data.reward) {
        setGameReward(data.reward);
        refreshWallet({ force: true });
      }
    };

    // Idle prefetch of Game & Gift modules so opening panels feels instant
    const prefetchTimer = setTimeout(() => {
      prefetchGameUi();
      prefetchGiftDrawer();
      setIsLazyPrewarmed(true);
    }, 350);

    const unsubs = [
      wsService.on('game.invite', handleGameWs),
      wsService.on('game.accept', handleGameWs),
      wsService.on('game.decline', handleGameWs),
      wsService.on('game.cancel', handleGameWs),
      wsService.on('game.start', handleGameWs),
      wsService.on('game.state', handleGameWs),
      wsService.on('game.rematch', handleGameWs),
      wsService.on('game.complete', handleGameWs),
      wsService.on('game.expired', handleGameWs),
      wsService.on('game.abandon', handleGameWs),
      wsService.on('game.error', (d) => showToast(d?.message || 'Invalid game action.', 'error')),
    ];

    return () => {
      active = false;
      clearTimeout(prefetchTimer);
      unsubs.forEach((u) => u());
    };
  }, [conversationId, showToast, refreshWallet]);

  const handleSelectGame = useCallback(async (gameType) => {
    setIsInvitingGame(true);
    try {
      const res = await gameService.invite(conversationId, gameType);
      if (res?.session) {
        setGameSession(res.session);
        setIsGameMinimized(false);
        setIsGamePanelOpen(false);
      }
    } catch (err) {
      showToast(err?.message || 'Could not send game invitation.', 'error');
    } finally {
      setIsInvitingGame(false);
    }
  }, [conversationId, showToast]);

  const handleClearGameSession = useCallback(() => {
    setGameSession((prev) => {
      if (prev?.id) obsoleteGameIdsRef.current.add(prev.id);
      return null;
    });
    setGameReward(null);
    setIsGameMinimized(false);
  }, []);

  const handleScrollBottomClick = useCallback(() => {
    if (hasMoreNewerRef.current) {
      loadNewerMessages();
    }
    scrollToBottom('smooth');
    if (activeConvIdRef.current) {
      markConversationAsRead(activeConvIdRef.current);
    }
  }, [scrollToBottom, loadNewerMessages, markConversationAsRead]);
  const handleComposerError = useCallback((msg) => showToast(msg, 'error'), [showToast]);

  const otherUser = conversation?.other_participant;

  return (
    <div
      data-chat-theme={preferences.equipped_theme || 'original'}
      className="flex flex-col h-full md:h-[calc(100dvh-8rem)] w-full max-w-4xl mx-auto md:rounded-3xl chat-liquid-bg md:border md:border-black/[0.06] dark:md:border-white/[0.1] shadow-xl overflow-hidden relative"
    >
      <ChatHeader
        otherUser={otherUser}
        otherUserTyping={otherUserTyping}
        isWsConnected={isWsConnected}
        onBack={handleBack}
        onToggleGamePanel={handleToggleGamePanel}
        isGamePanelOpen={isGamePanelOpen}
        hasActiveGame={Boolean(gameSession)}
      />

      {isGamePanelOpen && (
        <Suspense fallback={null}>
          <GameSelectorPanel
            isOpen={isGamePanelOpen}
            onClose={() => setIsGamePanelOpen(false)}
            onSelectGame={handleSelectGame}
            onOpenRewards={() => setIsRewardsOpen(true)}
            hasActiveSession={Boolean(gameSession && gameSession.status !== 'COMPLETED')}
            isInviting={isInvitingGame}
          />
        </Suspense>
      )}

      {gameSession && (
        <Suspense fallback={null}>
          <GameContainer
            session={gameSession}
            setSession={setGameSession}
            obsoleteSessionIdsRef={obsoleteGameIdsRef}
            currentUserId={profile?.user_id}
            token={token}
            reward={gameReward}
            setReward={setGameReward}
            isMinimized={isGameMinimized}
            setIsMinimized={setIsGameMinimized}
            onClearSession={handleClearGameSession}
            onToast={showToast}
            onRefreshWallet={forceRefreshWallet}
          />
        </Suspense>
      )}

      <MessageList
        chatContainerRef={chatContainerRef}
        messagesEndRef={messagesEndRef}
        composerHeight={composerHeight}
        onScroll={handleScroll}
        loadingOlder={loadingOlder}
        isLoading={isLoading}
        isPositionReady={isPositionReady}
        retentionEnabled={retentionEnabled}
        messages={messages}
        unreadBannerInfo={unreadBannerInfo}
        otherUser={otherUser}
        otherUserTyping={otherUserTyping}
        currentProfileId={profile?.profile_id}
        editingMessageId={editingMessageId}
        editingText={editingText}
        setEditingText={setEditingText}
        handleSaveEdit={handleSaveEdit}
        handleCancelEdit={handleCancelEdit}
        handleRetry={handleRetry}
        handleRetryImage={handleRetryImage}
        handleRetryVideo={handleRetryVideo}
        handleCancelVideoUpload={handleCancelVideoUpload}
        setViewerMessage={setViewerMessage}
        formatMessageTime={formatMessageTime}
        onThreeDotClick={handleThreeDotClick}
        onReply={handleStartReply}
        onJumpToReply={handleJumpToMessage}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onContextMenu={handleContextMenu}
      />

      <ScrollToBottomButton
        visible={showScrollBottom}
        unreadCount={newMessagesCount}
        onClick={handleScrollBottomClick}
        bottomOffset={composerHeight + 12}
      />

      {(isGiftDrawerOpen || isLazyPrewarmed) && (
        <div
          style={isGiftDrawerOpen ? { bottom: `${composerHeight}px` } : undefined}
          className={isGiftDrawerOpen ? 'absolute left-0 right-0 z-30 pointer-events-auto' : 'hidden'}
        >
          <Suspense fallback={null}>
            <GiftDrawer
              isOpen={isGiftDrawerOpen}
              onClose={() => setIsGiftDrawerOpen(false)}
              onSendGift={handleSendGift}
              onOpenGames={() => setIsGamePanelOpen(true)}
            />
          </Suspense>
        </div>
      )}

      <MessageComposer
        conversationId={conversationId}
        currentProfileId={profile?.profile_id}
        replyingTo={replyingTo}
        onCancelReply={handleCancelReply}
        onSendText={handleSendText}
        onSendImage={sendImageFile}
        onSendVideo={handleSendVideo}
        onSendVoice={handleSendVoiceMessage}
        onError={handleComposerError}
        onOpenGifts={handleOpenGifts}
        messageInputRef={messageInputRef}
        composerRef={composerContainerRef}
      />

      {/* Floating Liquid Glass Context Menu */}
      {activeMenuMessage && menuPosition && (
        <div
          style={{ top: `${menuPosition.y}px`, left: `${menuPosition.x}px` }}
          className="lynqo-modal-enter liquid-glass-sheet fixed z-50 min-w-[164px] rounded-2xl py-1.5 text-[13px] text-[#38323F] dark:text-[#F1F5F9]"
          onClick={(e) => e.stopPropagation()}
        >
          {!activeMenuMessage.is_deleted && (
            <button
              type="button"
              onClick={() => handleStartReply(activeMenuMessage)}
              className="w-full px-3.5 py-2.5 text-left hover:bg-[#9880D9]/15 flex items-center gap-2.5 cursor-pointer transition-colors"
            >
              <Reply className="w-4 h-4 text-[#7960BC] dark:text-[#9880D9]" />
              <span>Reply</span>
            </button>
          )}

          {activeMenuMessage.message_type === 'text' && activeMenuMessage.content && (
            <button
              type="button"
              onClick={() => handleCopyMessage(activeMenuMessage)}
              className="w-full px-3.5 py-2.5 text-left hover:bg-[#9880D9]/15 flex items-center gap-2.5 cursor-pointer transition-colors"
            >
              <Copy className="w-4 h-4 text-[#93889D] dark:text-[#94A3B8]" />
              <span>Copy</span>
            </button>
          )}

          {!activeMenuMessage.is_deleted &&
            ['image', 'video', 'voice'].includes(activeMenuMessage.message_type) &&
            activeMenuMessage.status !== 'sending' &&
            activeMenuMessage.status !== 'failed' && (
              <button
                type="button"
                onClick={async () => {
                  const target = activeMenuMessage;
                  setActiveMenuMessage(null);
                  setMenuPosition(null);
                  try {
                    await downloadMessageMedia(target);
                  } catch (err) {
                    showToast(err?.message || 'Download failed.', 'error');
                  }
                }}
                className="w-full px-3.5 py-2.5 text-left hover:bg-[#9880D9]/15 flex items-center gap-2.5 cursor-pointer transition-colors"
              >
                <Download className="w-4 h-4 text-[#7960BC] dark:text-[#9880D9]" />
                <span>Download</span>
              </button>
            )}

          {activeMenuMessage.sender_profile_id === profile?.profile_id &&
            activeMenuMessage.message_type === 'text' &&
            !activeMenuMessage.is_deleted && (
              <button
                type="button"
                onClick={() => handleStartEdit(activeMenuMessage)}
                className="w-full px-3.5 py-2.5 text-left hover:bg-[#9880D9]/15 flex items-center gap-2.5 cursor-pointer transition-colors"
              >
                <Edit2 className="w-4 h-4 text-[#7960BC] dark:text-[#9880D9]" />
                <span>Edit</span>
              </button>
            )}

          {!activeMenuMessage.is_deleted && (
            <button
              type="button"
              onClick={() => handlePromptDelete(activeMenuMessage)}
              className="w-full px-3.5 py-2.5 text-left hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 flex items-center gap-2.5 cursor-pointer transition-colors"
            >
              <Trash2 className="w-4 h-4" />
              <span>Delete...</span>
            </button>
          )}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      <Modal
        isOpen={isDeleteModalOpen}
        onClose={() => {
          if (!isDeleting) {
            setIsDeleteModalOpen(false);
            setDeletingMessage(null);
          }
        }}
        title="Delete Message"
      >
        {deletingMessage && (
          <div className="space-y-4">
            <p className="text-sm text-slate-300">
              {deletingMessage.sender_profile_id === profile?.profile_id
                ? 'Are you sure you want to delete this message? You can delete it just for yourself or for everyone in this chat.'
                : 'Are you sure you want to delete this message for yourself? Other participants will still be able to see it.'}
            </p>

            <div className="flex flex-col gap-2 pt-2">
              {deletingMessage.sender_profile_id === profile?.profile_id && (
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={() => handleConfirmDelete('everyone')}
                  className="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 active:scale-[0.99] text-white font-medium text-xs sm:text-sm flex items-center justify-center gap-2 transition-all cursor-pointer shadow-lg shadow-rose-600/20 disabled:opacity-50"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>{isDeleting ? 'Deleting...' : 'Delete for Everyone'}</span>
                </button>
              )}

              <button
                type="button"
                disabled={isDeleting}
                onClick={() => handleConfirmDelete('me')}
                className="w-full py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 active:scale-[0.99] text-slate-200 font-medium text-xs sm:text-sm flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-50"
              >
                <span>{isDeleting ? 'Deleting...' : 'Delete for Me'}</span>
              </button>

              <button
                type="button"
                disabled={isDeleting}
                onClick={() => {
                  setIsDeleteModalOpen(false);
                  setDeletingMessage(null);
                }}
                className="w-full py-2 px-4 rounded-xl text-slate-400 hover:text-white font-medium text-xs sm:text-sm transition-colors cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Lightbox Fullscreen Image Viewer */}
      {viewerMessage && (
        <ImageViewerModal
          message={viewerMessage}
          onClose={() => setViewerMessage(null)}
        />
      )}

      {(isRewardsOpen || isLazyPrewarmed) && (
        <Suspense fallback={null}>
          <RewardsInventoryModal
            isOpen={isRewardsOpen}
            onClose={() => setIsRewardsOpen(false)}
            onToast={showToast}
          />
        </Suspense>
      )}
    </div>
  );
};

export default Chat;

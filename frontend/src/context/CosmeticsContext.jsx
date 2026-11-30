import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { gameService } from '../services/gameService';
import { wsService } from '../services/websocketService';
import { cacheGet, cacheSet, getCacheUserScope } from '../utils/cache';
import { useAuth } from './AuthContext';

export const BADGE_META = {
  first_victory: { name: 'First Victory', emoji: '🏆' },
  game_master: { name: 'Game Master', emoji: '🎮' },
  word_wizard: { name: 'Word Wizard', emoji: '🪄' },
  perfect_match: { name: 'Perfect Match', emoji: '💯' },
  winning_streak: { name: 'Winning Streak', emoji: '🔥' },
  gift_master: { name: 'Gift Master', emoji: '🎁' },
};

export const DEFAULT_CATALOGS = {
  gifts: [
    { key: 'rose', name: 'Rose', cost: 5, emoji: '🌹', animation: 'pulse', available: true },
    { key: 'heart', name: 'Heart', cost: 10, emoji: '💖', animation: 'beat', available: true },
    { key: 'chocolate', name: 'Chocolate', cost: 15, emoji: '🍫', animation: 'bounce', available: true },
    { key: 'teddy_bear', name: 'Teddy Bear', cost: 20, emoji: '🧸', animation: 'wiggle', available: true },
    { key: 'crown', name: 'Crown', cost: 30, emoji: '👑', animation: 'shimmer', available: true },
    { key: 'diamond', name: 'Diamond', cost: 50, emoji: '💎', animation: 'sparkle', available: true },
    { key: 'golden_heart', name: 'Golden Heart', cost: 75, emoji: '💛', animation: 'glow', available: true },
    { key: 'galaxy_gift', name: 'Galaxy Gift', cost: 100, emoji: '🌌', animation: 'orbit', available: true },
  ],
  themes: [
    { key: 'original', name: 'Original LYNQO', cost: 0, preview: ['#8B68F6', '#EC6EB8'] },
    { key: 'midnight_blue', name: 'Midnight Blue', cost: 20, preview: ['#1E3A8A', '#38BDF8'] },
    { key: 'rose_pink', name: 'Rose Pink', cost: 20, preview: ['#BE185D', '#FB7185'] },
    { key: 'golden_glass', name: 'Golden Glass', cost: 35, preview: ['#B45309', '#FBBF24'] },
    { key: 'aurora', name: 'Aurora', cost: 40, preview: ['#059669', '#38BDF8'] },
    { key: 'purple_galaxy', name: 'Purple Galaxy', cost: 50, preview: ['#5B21B6', '#C084FC'] },
    { key: 'silver_glass', name: 'Silver Glass', cost: 30, preview: ['#475569', '#CBD5E1'] },
  ],
  effects: [
    { key: 'floating_hearts', name: 'Floating Hearts', cost: 15, emoji: '💕' },
    { key: 'sparkles', name: 'Sparkles', cost: 20, emoji: '✨' },
    { key: 'golden_glow', name: 'Golden Glow', cost: 25, emoji: '🌟' },
    { key: 'confetti', name: 'Confetti', cost: 30, emoji: '🎊' },
    { key: 'shooting_stars', name: 'Shooting Stars', cost: 40, emoji: '🌠' },
    { key: 'fire_effect', name: 'Fire Effect', cost: 50, emoji: '🔥' },
  ],
  bubbles: [
    { key: 'glass_bubble', name: 'Glass Bubble', cost: 20 },
    { key: 'golden_bubble', name: 'Golden Bubble', cost: 25 },
    { key: 'gradient_bubble', name: 'Gradient Bubble', cost: 30 },
    { key: 'heart_bubble', name: 'Heart Bubble', cost: 35 },
    { key: 'galaxy_bubble', name: 'Galaxy Bubble', cost: 50 },
  ],
  badges: [
    { key: 'first_victory', name: 'First Victory', description: 'Win your first competitive game', emoji: '🏆' },
    { key: 'game_master', name: 'Game Master', description: 'Win 10 competitive games', emoji: '🎮' },
    { key: 'word_wizard', name: 'Word Wizard', description: 'Win a Word Guessing game', emoji: '🪄' },
    { key: 'perfect_match', name: 'Perfect Match', description: 'Achieve 100% in How Well Do You Know Me?', emoji: '💯' },
    { key: 'winning_streak', name: 'Winning Streak', description: 'Win 5 competitive games in a row', emoji: '🔥' },
    { key: 'gift_master', name: 'Gift Master', description: 'Send 5 virtual gifts in chat', emoji: '🎁' },
  ],
};

const DEFAULT_PREFS = {
  equipped_theme: 'original',
  equipped_effect: '',
  equipped_bubble: '',
  equipped_badge: '',
  effects_enabled: true,
};

const DEFAULT_UNLOCKED = { theme: ['original'], effect: [], bubble: [], badge: [] };

const CATEGORY_PREF_FIELD = {
  theme: ['equipped_theme', 'original'],
  effect: ['equipped_effect', ''],
  bubble: ['equipped_bubble', ''],
  badge: ['equipped_badge', ''],
};

const getScopedPrefsKey = (scope) =>
  scope && scope !== 'anonymous' ? `lynqo_cosmetic_prefs_${scope}` : 'lynqo_cosmetic_prefs';

const readStoredPrefs = (scope) => {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_PREFS;
    const raw =
      localStorage.getItem(getScopedPrefsKey(scope)) ||
      localStorage.getItem('lynqo_cosmetic_prefs');
    return raw ? { ...DEFAULT_PREFS, ...JSON.parse(raw) } : DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
};

const writeStoredPrefs = (scope, prefs) => {
  try {
    if (typeof localStorage === 'undefined') return;
    const serialized = JSON.stringify(prefs);
    localStorage.setItem(getScopedPrefsKey(scope), serialized);
    localStorage.setItem('lynqo_cosmetic_prefs', serialized);
  } catch {
    // ignore storage quota errors
  }
};

const CosmeticsPrefsContext = createContext(null);
const CosmeticsWalletContext = createContext(null);

export const CosmeticsProvider = ({ children }) => {
  const { token, profile } = useAuth();
  const scope = profile?.profile_id || getCacheUserScope();
  const initialCached = scope && scope !== 'anonymous' ? cacheGet('cosmetics_state') : null;

  const [wallet, setWallet] = useState(() => initialCached?.wallet || null);
  const [preferences, setPreferencesState] = useState(
    () => initialCached?.preferences || readStoredPrefs(scope)
  );
  const [unlocked, setUnlocked] = useState(() => initialCached?.unlocked || DEFAULT_UNLOCKED);
  const [transactions, setTransactions] = useState(() => initialCached?.transactions || []);
  const [catalogs, setCatalogs] = useState(() => initialCached?.catalogs || DEFAULT_CATALOGS);
  const [loaded, setLoaded] = useState(() => Boolean(initialCached?.wallet));
  const [pendingDeduction, setPendingDeduction] = useState(0);

  const confirmedPrefsRef = useRef(preferences);
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;

  const equipSeqRef = useRef({ theme: 0, effect: 0, bubble: 0, badge: 0 });
  const inFlightEquipCountRef = useRef(0);
  const effectsSeqRef = useRef(0);
  const lastFetchedAtRef = useRef(initialCached?.fetchedAt || 0);
  const inflightRefreshRef = useRef(null);
  const hasServerCatalogsRef = useRef(Boolean(initialCached?.hasServerCatalogs));
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const pendingHoldsRef = useRef(new Map());

  const persistSnapshot = useCallback((patch) => {
    const activeScope = scopeRef.current;
    if (!activeScope || activeScope === 'anonymous') return;
    const prev = cacheGet('cosmetics_state') || {};
    const next = {
      wallet: patch.wallet !== undefined ? patch.wallet : prev.wallet,
      preferences: patch.preferences !== undefined ? patch.preferences : prev.preferences,
      unlocked: patch.unlocked !== undefined ? patch.unlocked : prev.unlocked,
      transactions: patch.transactions !== undefined ? patch.transactions : prev.transactions,
      catalogs: patch.catalogs !== undefined ? patch.catalogs : prev.catalogs,
      hasServerCatalogs:
        patch.hasServerCatalogs !== undefined ? patch.hasServerCatalogs : prev.hasServerCatalogs,
      fetchedAt: patch.fetchedAt !== undefined ? patch.fetchedAt : prev.fetchedAt,
    };
    cacheSet('cosmetics_state', next, 3600);
  }, []);

  const setPreferences = useCallback((updater) => {
    setPreferencesState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      writeStoredPrefs(scopeRef.current, next);
      persistSnapshot({ preferences: next });
      return next;
    });
  }, [persistSnapshot]);

  // Reset / hydrate smoothly when authenticated profile scope changes
  useEffect(() => {
    if (!token) {
      setWallet(null);
      setUnlocked(DEFAULT_UNLOCKED);
      setTransactions([]);
      setCatalogs(DEFAULT_CATALOGS);
      setLoaded(false);
      setPreferencesState(DEFAULT_PREFS);
      confirmedPrefsRef.current = DEFAULT_PREFS;
      lastFetchedAtRef.current = 0;
      hasServerCatalogsRef.current = false;
      pendingHoldsRef.current.clear();
      setPendingDeduction(0);
      return;
    }
    const cached = cacheGet('cosmetics_state');
    if (cached?.wallet) {
      setWallet(cached.wallet);
      setUnlocked(cached.unlocked || DEFAULT_UNLOCKED);
      setTransactions(cached.transactions || []);
      if (cached.catalogs) setCatalogs(cached.catalogs);
      if (cached.preferences) {
        setPreferencesState(cached.preferences);
        confirmedPrefsRef.current = cached.preferences;
      }
      hasServerCatalogsRef.current = Boolean(cached.hasServerCatalogs);
      lastFetchedAtRef.current = cached.fetchedAt || 0;
      setLoaded(true);
    } else {
      const stored = readStoredPrefs(scope);
      setPreferencesState(stored);
      confirmedPrefsRef.current = stored;
    }
  }, [token, scope]);

  const refreshWallet = useCallback(async ({ force = false } = {}) => {
    if (!token) return null;
    if (!force && loadedRef.current && Date.now() - lastFetchedAtRef.current < 15000) {
      return null;
    }
    if (inflightRefreshRef.current) {
      return inflightRefreshRef.current;
    }
    const promise = (async () => {
      try {
        const res = await gameService.getWallet({ includeCatalogs: !hasServerCatalogsRef.current });
        if (res?.success) {
          const nextWallet = res.wallet || null;
          const nextPrefs = res.preferences || DEFAULT_PREFS;
          const nextUnlocked = res.unlocked || DEFAULT_UNLOCKED;
          const nextTx = res.transactions || [];
          const nextCatalogs = res.catalogs || DEFAULT_CATALOGS;
          const now = Date.now();
          setWallet(nextWallet);
          confirmedPrefsRef.current = nextPrefs;
          if (inFlightEquipCountRef.current === 0) {
            setPreferencesState(nextPrefs);
            writeStoredPrefs(scopeRef.current, nextPrefs);
          }
          setUnlocked(nextUnlocked);
          setTransactions(nextTx);
          if (res.catalogs) {
            setCatalogs(nextCatalogs);
            hasServerCatalogsRef.current = true;
          }
          lastFetchedAtRef.current = now;
          setLoaded(true);
          persistSnapshot({
            wallet: nextWallet,
            preferences: inFlightEquipCountRef.current > 0 ? preferencesRef.current : nextPrefs,
            unlocked: nextUnlocked,
            transactions: nextTx,
            catalogs: res.catalogs ? nextCatalogs : undefined,
            hasServerCatalogs: hasServerCatalogsRef.current,
            fetchedAt: now,
          });
          return res;
        }
      } catch {
        // Non-blocking: cached state stays usable offline
      } finally {
        inflightRefreshRef.current = null;
      }
      return null;
    })();
    inflightRefreshRef.current = promise;
    return promise;
  }, [token, persistSnapshot]);

  useEffect(() => {
    if (!token) return undefined;
    // Slight defer so initial chat messages / dashboard render first
    const timer = setTimeout(() => {
      refreshWallet();
    }, 350);
    return () => clearTimeout(timer);
  }, [token, refreshWallet]);

  const updateBalance = useCallback((newWallet) => {
    if (!newWallet) return;
    setWallet(newWallet);
    lastFetchedAtRef.current = Date.now();
    persistSnapshot({ wallet: newWallet, fetchedAt: lastFetchedAtRef.current });
  }, [persistSnapshot]);

  const syncPendingTotal = useCallback(() => {
    let total = 0;
    for (const c of pendingHoldsRef.current.values()) total += c;
    setPendingDeduction(total);
  }, []);

  const addPendingGiftHold = useCallback((key, cost) => {
    if (!key || !cost) return;
    pendingHoldsRef.current.set(key, Number(cost) || 0);
    syncPendingTotal();
  }, [syncPendingTotal]);

  const releasePendingGiftHold = useCallback((key) => {
    if (!key || !pendingHoldsRef.current.has(key)) return;
    pendingHoldsRef.current.delete(key);
    syncPendingTotal();
  }, [syncPendingTotal]);

  const applyConfirmedGiftResult = useCallback((idempotencyKey, newWallet, giftInfo) => {
    if (idempotencyKey && pendingHoldsRef.current.has(idempotencyKey)) {
      pendingHoldsRef.current.delete(idempotencyKey);
      syncPendingTotal();
    }
    if (newWallet) {
      setWallet(newWallet);
      lastFetchedAtRef.current = Date.now();
    }
    if (giftInfo?.newlyUnlockedBadges?.length) {
      setUnlocked((prev) => {
        const mergedBadges = Array.from(new Set([...(prev.badge || []), ...giftInfo.newlyUnlockedBadges]));
        const nextUnlocked = { ...prev, badge: mergedBadges };
        persistSnapshot({ unlocked: nextUnlocked, wallet: newWallet || undefined });
        return nextUnlocked;
      });
    } else if (newWallet) {
      persistSnapshot({ wallet: newWallet, fetchedAt: lastFetchedAtRef.current });
    }
    if (giftInfo?.cost && newWallet) {
      setTransactions((prev) => {
        const synthetic = {
          id: `gift-${idempotencyKey}`,
          tx_type: 'spend',
          reason: 'gift_sent',
          amount: giftInfo.cost,
          balance_after: newWallet.balance,
          reference_id: giftInfo.key || '',
          created_at: new Date().toISOString(),
        };
        const nextTx = [synthetic, ...prev.filter((t) => t.id !== synthetic.id)].slice(0, 30);
        persistSnapshot({ transactions: nextTx });
        return nextTx;
      });
    }
  }, [syncPendingTotal, persistSnapshot]);

  const equipCosmetic = useCallback((category, itemKey, { onError } = {}) => {
    const fieldMeta = CATEGORY_PREF_FIELD[category];
    if (!fieldMeta) return Promise.resolve(null);
    const [field, defaultVal] = fieldMeta;
    const nextVal = itemKey || defaultVal;

    const nextSeq = (equipSeqRef.current[category] || 0) + 1;
    equipSeqRef.current[category] = nextSeq;
    inFlightEquipCountRef.current += 1;

    // Apply immediately in React state & localStorage (< 16ms visual switch)
    setPreferences((prev) => ({ ...prev, [field]: nextVal }));

    const persistViaHttp = async () => {
      const res = await gameService.equipCosmetic(category, itemKey || '');
      return res?.preferences || null;
    };

    const canUseWs =
      (typeof navigator === 'undefined' || navigator.onLine !== false) &&
      wsService.isConnected &&
      wsService.supportsCosmeticActions;

    const persistPromise = canUseWs
      ? new Promise((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            unsubOk();
            unsubErr();
            unsubStatus();
            clearTimeout(timer);
          };
          const fallbackHttp = () => {
            if (settled) return;
            settled = true;
            cleanup();
            persistViaHttp().then(resolve, reject);
          };
          const unsubOk = wsService.on('cosmetic.equipped', (data) => {
            if (data?.category === category && data?.seq === nextSeq && !settled) {
              settled = true;
              cleanup();
              resolve(data.preferences || null);
            }
          });
          const unsubErr = wsService.on('cosmetic.error', (data) => {
            if (data?.category === category && data?.seq === nextSeq && !settled) {
              settled = true;
              cleanup();
              reject(new Error(data?.message || 'Could not update cosmetic.'));
            }
          });
          const unsubStatus = wsService.on('connection_status', (status) => {
            if (status && status.isConnected === false && !settled) {
              fallbackHttp();
            }
          });
          const timer = setTimeout(fallbackHttp, 2500);
          const sent = wsService.equipCosmetic(category, itemKey || '', nextSeq);
          if (!sent) {
            fallbackHttp();
          }
        })
      : persistViaHttp();

    return persistPromise
      .then((serverPrefs) => {
        if (equipSeqRef.current[category] !== nextSeq) {
          return null;
        }
        if (serverPrefs) {
          confirmedPrefsRef.current = serverPrefs;
          setPreferences(serverPrefs);
        }
        return serverPrefs;
      })
      .catch((err) => {
        if (equipSeqRef.current[category] !== nextSeq) {
          return null;
        }
        const rollbackVal = confirmedPrefsRef.current?.[field] ?? defaultVal;
        setPreferences((prev) => ({ ...prev, [field]: rollbackVal }));
        onError?.(err?.message || 'Could not update cosmetic.');
        return null;
      })
      .finally(() => {
        inFlightEquipCountRef.current = Math.max(0, inFlightEquipCountRef.current - 1);
      });
  }, [setPreferences]);

  const toggleEffects = useCallback(async ({ onError } = {}) => {
    const prevVal = Boolean(preferencesRef.current?.effects_enabled);
    const nextVal = !prevVal;
    const seq = ++effectsSeqRef.current;
    setPreferences((prev) => ({ ...prev, effects_enabled: nextVal }));
    try {
      const res = await gameService.toggleEffects(nextVal);
      if (effectsSeqRef.current === seq) {
        confirmedPrefsRef.current = {
          ...confirmedPrefsRef.current,
          effects_enabled: res?.effects_enabled ?? nextVal,
        };
      }
      return res;
    } catch (err) {
      if (effectsSeqRef.current === seq) {
        setPreferences((prev) => ({ ...prev, effects_enabled: prevVal }));
        onError?.(err?.message || 'Could not toggle effects.');
      }
      return null;
    }
  }, [setPreferences]);

  const unlockCosmetic = useCallback(async (category, itemKey, { autoEquip = true } = {}) => {
    const res = await gameService.unlockCosmetic(category, itemKey, autoEquip);
    if (res?.wallet) {
      setWallet(res.wallet);
    }
    if (res?.unlocked) {
      setUnlocked(res.unlocked);
    } else {
      setUnlocked((prev) => {
        const list = prev[category] || [];
        if (list.includes(itemKey)) return prev;
        return { ...prev, [category]: [...list, itemKey] };
      });
    }
    if (res?.transaction) {
      setTransactions((prev) => [res.transaction, ...prev.filter((t) => t.id !== res.transaction.id)].slice(0, 30));
    }
    if (res?.preferences) {
      confirmedPrefsRef.current = res.preferences;
      setPreferences(res.preferences);
    } else if (autoEquip) {
      // Rolling-deploy compatibility: older backends without auto_equip support still persist equip
      equipCosmetic(category, itemKey);
    }
    lastFetchedAtRef.current = Date.now();
    persistSnapshot({
      wallet: res?.wallet,
      unlocked: res?.unlocked,
      preferences: res?.preferences || preferencesRef.current,
      fetchedAt: lastFetchedAtRef.current,
    });
    return res;
  }, [setPreferences, persistSnapshot, equipCosmetic]);

  const effectiveBalance = Math.max(0, (wallet?.balance ?? 0) - pendingDeduction);

  const prefsValue = useMemo(() => ({
    preferences,
    setPreferences,
    refreshWallet,
    updateBalance,
    equipCosmetic,
    toggleEffects,
    unlockCosmetic,
    addPendingGiftHold,
    releasePendingGiftHold,
    applyConfirmedGiftResult,
  }), [
    preferences,
    setPreferences,
    refreshWallet,
    updateBalance,
    equipCosmetic,
    toggleEffects,
    unlockCosmetic,
    addPendingGiftHold,
    releasePendingGiftHold,
    applyConfirmedGiftResult,
  ]);

  const walletValue = useMemo(() => ({
    wallet,
    effectiveBalance,
    pendingDeduction,
    unlocked,
    transactions,
    catalogs,
    loaded,
  }), [wallet, effectiveBalance, pendingDeduction, unlocked, transactions, catalogs, loaded]);

  return (
    <CosmeticsPrefsContext.Provider value={prefsValue}>
      <CosmeticsWalletContext.Provider value={walletValue}>
        {children}
      </CosmeticsWalletContext.Provider>
    </CosmeticsPrefsContext.Provider>
  );
};

export const useCosmeticsPrefs = () => {
  const ctx = useContext(CosmeticsPrefsContext);
  return ctx || {
    preferences: DEFAULT_PREFS,
    setPreferences: () => {},
    refreshWallet: async () => null,
    updateBalance: () => {},
    equipCosmetic: async () => null,
    toggleEffects: async () => null,
    unlockCosmetic: async () => null,
    addPendingGiftHold: () => {},
    releasePendingGiftHold: () => {},
    applyConfirmedGiftResult: () => {},
  };
};

export const useCosmeticsWallet = () => {
  const ctx = useContext(CosmeticsWalletContext);
  return ctx || {
    wallet: null,
    effectiveBalance: 0,
    pendingDeduction: 0,
    unlocked: DEFAULT_UNLOCKED,
    transactions: [],
    catalogs: DEFAULT_CATALOGS,
    loaded: false,
  };
};

export const useCosmetics = () => {
  const prefsCtx = useCosmeticsPrefs();
  const walletCtx = useCosmeticsWallet();
  return useMemo(() => ({
    ...prefsCtx,
    ...walletCtx,
  }), [prefsCtx, walletCtx]);
};

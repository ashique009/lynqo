import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import { gameService } from '../services/gameService';
import { useAuth } from './AuthContext';

const CosmeticsContext = createContext(null);

export const BADGE_META = {
  first_victory: { name: 'First Victory', emoji: '🏆' },
  game_master: { name: 'Game Master', emoji: '🎮' },
  word_wizard: { name: 'Word Wizard', emoji: '🪄' },
  perfect_match: { name: 'Perfect Match', emoji: '💯' },
  winning_streak: { name: 'Winning Streak', emoji: '🔥' },
  gift_master: { name: 'Gift Master', emoji: '🎁' },
};

const DEFAULT_PREFS = {
  equipped_theme: 'original',
  equipped_effect: '',
  equipped_bubble: '',
  equipped_badge: '',
  effects_enabled: true,
};

export const CosmeticsProvider = ({ children }) => {
  const { token } = useAuth();
  const [wallet, setWallet] = useState(null);
  const [preferences, setPreferences] = useState(() => {
    try {
      const saved = localStorage.getItem('lynqo_cosmetic_prefs');
      return saved ? { ...DEFAULT_PREFS, ...JSON.parse(saved) } : DEFAULT_PREFS;
    } catch {
      return DEFAULT_PREFS;
    }
  });
  const [unlocked, setUnlocked] = useState({ theme: ['original'], effect: [], bubble: [], badge: [] });
  const [transactions, setTransactions] = useState([]);
  const [catalogs, setCatalogs] = useState(null);
  const [loaded, setLoaded] = useState(false);

  const refreshWallet = useCallback(async () => {
    if (!token) return null;
    try {
      const res = await gameService.getWallet();
      if (res?.success) {
        setWallet(res.wallet);
        setPreferences(res.preferences);
        localStorage.setItem('lynqo_cosmetic_prefs', JSON.stringify(res.preferences));
        setUnlocked(res.unlocked || { theme: ['original'], effect: [], bubble: [], badge: [] });
        setTransactions(res.transactions || []);
        setCatalogs(res.catalogs || null);
        setLoaded(true);
        return res;
      }
    } catch {
      // Non-blocking: chat works even if wallet fetch fails
    }
    return null;
  }, [token]);

  useEffect(() => {
    if (!token) {
      setWallet(null);
      setLoaded(false);
      return;
    }
    // Defer slightly so initial chat load / dashboard has priority
    const timer = setTimeout(() => {
      refreshWallet();
    }, 350);
    return () => clearTimeout(timer);
  }, [token, refreshWallet]);

  const updateBalance = useCallback((newWallet) => {
    if (newWallet) setWallet(newWallet);
  }, []);

  const value = useMemo(() => ({
    wallet,
    preferences,
    unlocked,
    transactions,
    catalogs,
    loaded,
    refreshWallet,
    updateBalance,
    setPreferences: (next) => {
      setPreferences(next);
      try {
        localStorage.setItem('lynqo_cosmetic_prefs', JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
    },
  }), [wallet, preferences, unlocked, transactions, catalogs, loaded, refreshWallet, updateBalance]);

  return (
    <CosmeticsContext.Provider value={value}>
      {children}
    </CosmeticsContext.Provider>
  );
};

export const useCosmetics = () => {
  const ctx = useContext(CosmeticsContext);
  return ctx || {
    wallet: null,
    preferences: DEFAULT_PREFS,
    unlocked: { theme: ['original'], effect: [], bubble: [], badge: [] },
    transactions: [],
    catalogs: null,
    loaded: false,
    refreshWallet: async () => null,
    updateBalance: () => {},
    setPreferences: () => {},
  };
};

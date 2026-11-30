import {
  idbLoadScopeKv,
  idbPutKv,
  idbDeletePrefix,
  idbClearScopeAll,
} from './localDb.js';

// Lightweight in-memory SWR (Stale-While-Revalidate) cache backed by user-isolated IndexedDB
const cache = new Map();
let currentScope = null;
let hydratedScope = null;

const PERSIST_PREFIXES = ['dashboard_conversations', 'dashboard_pending_count', 'conv_detail_', 'conv_msgs_', 'cosmetics_'];
const PERSISTED_IDB_TTL_MS = 7 * 24 * 60 * 60 * 1000; // Keep offline fallback up to 7 days in IDB
const pendingWrites = new Map();

const shouldPersistKey = (key) => PERSIST_PREFIXES.some((p) => key.startsWith(p));

const schedulePersist = (scope, key, value) => {
  if (!scope || scope === 'anonymous' || !shouldPersistKey(key)) return;
  const writeKey = `${scope}::${key}`;
  if (pendingWrites.has(writeKey)) {
    clearTimeout(pendingWrites.get(writeKey));
  }
  const timer = setTimeout(() => {
    pendingWrites.delete(writeKey);
    idbPutKv(scope, key, value, Date.now() + PERSISTED_IDB_TTL_MS);
  }, 60);
  pendingWrites.set(writeKey, timer);
};

export const setCacheUserScope = (scope) => {
  const newScope = scope ? String(scope) : null;
  if (currentScope && newScope && currentScope !== newScope) {
    // Isolated user context: clear previous user's memory & persisted cache on profile switch
    const oldScope = currentScope;
    cache.clear();
    hydratedScope = null;
    idbClearScopeAll(oldScope);
  }
  currentScope = newScope;
};

export const getCacheUserScope = () => {
  if (currentScope) return currentScope;
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('lynqo_profile');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.profile_id) {
          currentScope = String(parsed.profile_id);
          return currentScope;
        }
      }
    }
  } catch {
    // ignore JSON parsing errors
  }
  return 'anonymous';
};

const getScopedKey = (key) => `${getCacheUserScope()}::${key}`;

export const hydrateUserCache = async (explicitScope = null) => {
  const scope = explicitScope ? String(explicitScope) : getCacheUserScope();
  if (!scope || scope === 'anonymous' || hydratedScope === scope) {
    return false;
  }
  const rows = await idbLoadScopeKv(scope);
  const now = Date.now();
  for (const row of rows) {
    if (!row?.key) continue;
    if (row.expiry && now > row.expiry) continue;
    const scopedKey = `${scope}::${row.key}`;
    if (!cache.has(scopedKey)) {
      cache.set(scopedKey, {
        value: row.value,
        // Keep short SWR memory TTL (5m) so background refresh still checks for updates
        expiry: now + 300 * 1000,
      });
    }
  }
  hydratedScope = scope;
  return rows.length > 0;
};

export const cacheGet = (key) => {
  const scopedKey = getScopedKey(key);
  const item = cache.get(scopedKey);
  if (!item) return null;
  if (item.expiry && Date.now() > item.expiry) {
    cache.delete(scopedKey);
    return null;
  }
  return item.value;
};

export const cacheSet = (key, value, ttlSeconds = 120) => {
  const scope = getCacheUserScope();
  const scopedKey = `${scope}::${key}`;
  cache.set(scopedKey, {
    value,
    expiry: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
  });
  schedulePersist(scope, key, value);
};

export const cacheInvalidate = (prefix) => {
  const scope = getCacheUserScope();
  for (const [k, timer] of pendingWrites.entries()) {
    if (!prefix || k.startsWith(`${scope}::${prefix}`)) {
      clearTimeout(timer);
      pendingWrites.delete(k);
    }
  }
  if (!prefix) {
    cache.clear();
    hydratedScope = null;
    if (scope && scope !== 'anonymous') {
      idbClearScopeAll(scope);
    }
    return;
  }
  const scopePrefix = `${scope}::${prefix}`;
  for (const k of cache.keys()) {
    if (k.startsWith(scopePrefix)) {
      cache.delete(k);
    }
  }
  if (scope && scope !== 'anonymous') {
    idbDeletePrefix(scope, prefix);
  }
};

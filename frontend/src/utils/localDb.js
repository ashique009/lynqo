/**
 * Lightweight IndexedDB persistence for LYNQO local-first messaging.
 * Strictly isolated per authenticated profile scope, bounded in size,
 * and safely no-ops in environments without IndexedDB (e.g. SSR/Node tests).
 */

const DB_NAME = 'lynqo_local_v1';
const DB_VERSION = 1;
const STORE_KV = 'kv';
const STORE_OUTBOX = 'outbox';
const MAX_CACHED_MESSAGES_PER_CONV = 120;
const MAX_OUTBOX_ITEMS = 50;

let dbPromise = null;

const hasIndexedDb = () =>
  typeof indexedDB !== 'undefined' && indexedDB !== null;

const openDb = () => {
  if (!hasIndexedDb()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) {
          const kv = db.createObjectStore(STORE_KV, { keyPath: 'id' });
          kv.createIndex('scope', 'scope', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          const outbox = db.createObjectStore(STORE_OUTBOX, { keyPath: 'clientMessageId' });
          outbox.createIndex('scope', 'scope', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return dbPromise;
};

/**
 * Sanitize & bound cached values before persisting to IndexedDB:
 * - Caps stored conversation messages to the latest 120 entries.
 * - Strips transient in-memory blob previews and one-shot effect flags.
 */
export const sanitizeForPersistence = (key, value) => {
  if (key.startsWith('conv_msgs_') && Array.isArray(value)) {
    return value
      .filter((m) => m && !m.local_preview_url)
      .slice(-MAX_CACHED_MESSAGES_PER_CONV)
      .map((m) => {
        if (!m._playEffect) return m;
        const { _playEffect, ...rest } = m;
        return rest;
      });
  }
  return value;
};

export const idbLoadScopeKv = async (scope) => {
  if (!scope || scope === 'anonymous') return [];
  const db = await openDb();
  if (!db) return [];

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_KV, 'readonly');
      const idx = tx.objectStore(STORE_KV).index('scope');
      const req = idx.getAll(IDBKeyRange.only(String(scope)));
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
};

export const idbPutKv = async (scope, key, value, expiry) => {
  if (!scope || scope === 'anonymous') return;
  const db = await openDb();
  if (!db) return;

  const cleanValue = sanitizeForPersistence(key, value);
  const record = {
    id: `${scope}::${key}`,
    scope: String(scope),
    key,
    value: cleanValue,
    expiry: expiry || null,
    updatedAt: Date.now(),
  };

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
};

export const idbDeletePrefix = async (scope, prefix = '') => {
  if (!scope) return;
  const db = await openDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_KV, 'readwrite');
      const store = tx.objectStore(STORE_KV);
      const idx = store.index('scope');
      const req = idx.openCursor(IDBKeyRange.only(String(scope)));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (!prefix || (cursor.value?.key && cursor.value.key.startsWith(prefix))) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
};

export const idbEnqueueOutbox = async (scope, item) => {
  if (!scope || scope === 'anonymous' || !item?.clientMessageId) return;
  const db = await openDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      const store = tx.objectStore(STORE_OUTBOX);
      const idx = store.index('scope');
      const req = idx.getAll(IDBKeyRange.only(String(scope)));
      req.onsuccess = () => {
        const existing = Array.isArray(req.result) ? req.result : [];
        if (existing.length >= MAX_OUTBOX_ITEMS) {
          existing.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
          for (let i = 0; i <= existing.length - MAX_OUTBOX_ITEMS; i++) {
            if (existing[i]?.clientMessageId) {
              store.delete(existing[i].clientMessageId);
            }
          }
        }
        store.put({
          ...item,
          scope: String(scope),
          createdAt: item.createdAt || Date.now(),
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
};

export const idbGetOutbox = async (scope, conversationId = null) => {
  if (!scope || scope === 'anonymous') return [];
  const db = await openDb();
  if (!db) return [];

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readonly');
      const idx = tx.objectStore(STORE_OUTBOX).index('scope');
      const req = idx.getAll(IDBKeyRange.only(String(scope)));
      req.onsuccess = () => {
        let items = Array.isArray(req.result) ? req.result : [];
        if (conversationId !== null && conversationId !== undefined) {
          items = items.filter((i) => String(i.conversationId) === String(conversationId));
        }
        items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        resolve(items);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
};

export const idbRemoveOutbox = async (clientMessageId) => {
  if (!clientMessageId) return;
  const db = await openDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      tx.objectStore(STORE_OUTBOX).delete(clientMessageId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
};

export const idbClearScopeAll = async (scope) => {
  if (!scope) return;
  const db = await openDb();
  if (!db) return;

  await new Promise((resolve) => {
    try {
      const tx = db.transaction([STORE_KV, STORE_OUTBOX], 'readwrite');
      for (const storeName of [STORE_KV, STORE_OUTBOX]) {
        const idx = tx.objectStore(storeName).index('scope');
        const req = idx.openCursor(IDBKeyRange.only(String(scope)));
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          cursor.delete();
          cursor.continue();
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
};

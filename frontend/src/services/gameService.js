import apiClient from '../api/client';

export const gameService = {
  invite: (conversationId, gameType) =>
    apiClient.post('/api/games/invite/', {
      conversation_id: conversationId,
      game_type: gameType,
    }),

  getActiveForConversation: (conversationId) =>
    apiClient.get(`/api/games/conversations/${conversationId}/active/`),

  getSession: (sessionId) =>
    apiClient.get(`/api/games/${sessionId}/`),

  accept: (sessionId) =>
    apiClient.post(`/api/games/${sessionId}/accept/`, {}),

  decline: (sessionId) =>
    apiClient.post(`/api/games/${sessionId}/decline/`, {}),

  cancel: (sessionId) =>
    apiClient.post(`/api/games/${sessionId}/cancel/`, {}),

  abandon: (sessionId) =>
    apiClient.post(`/api/games/${sessionId}/abandon/`, {}),

  submitMove: (sessionId, payload, eventId) =>
    apiClient.post(`/api/games/${sessionId}/move/`, {
      payload,
      event_id: eventId,
    }),

  requestRematch: (sessionId) =>
    apiClient.post(`/api/games/${sessionId}/rematch/`, {}),

  getWallet: ({ includeCatalogs = true } = {}) =>
    apiClient.get(`/api/games/rewards/wallet/${includeCatalogs ? '' : '?include_catalogs=0'}`),

  unlockCosmetic: (category, itemKey, autoEquip = false) =>
    apiClient.post('/api/games/rewards/cosmetics/unlock/', {
      category,
      item_key: itemKey,
      auto_equip: autoEquip,
    }),

  equipCosmetic: (category, itemKey) =>
    apiClient.post('/api/games/rewards/cosmetics/equip/', {
      category,
      item_key: itemKey,
    }),

  toggleEffects: (enabled) =>
    apiClient.post('/api/games/rewards/effects/toggle/', {
      effects_enabled: enabled,
    }),

  sendGift: (conversationId, giftKey, idempotencyKey) =>
    apiClient.post('/api/games/rewards/gifts/send/', {
      conversation_id: conversationId,
      gift_key: giftKey,
      idempotency_key: idempotencyKey,
    }),
};

/**
 * Dedicated per-session WebSocket client for active multiplayer games.
 * Only opened when a game session is active; cleanly closed on minimize/exit/unmount.
 */
export class GameWebSocketClient {
  constructor(sessionId, token, handlers = {}) {
    this.sessionId = sessionId;
    this.token = token;
    this.handlers = handlers;
    this.ws = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.closedIntentionally = false;
  }

  getWsUrl() {
    const encodedToken = encodeURIComponent(this.token || '');
    const env = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {};
    if (env.VITE_WS_URL) {
      const base = env.VITE_WS_URL.replace(/\/+$/, '');
      return `${base}/ws/game/${this.sessionId}/?token=${encodedToken}`;
    }
    const apiUrl = env.VITE_API_URL;
    if (apiUrl && typeof apiUrl === 'string' && apiUrl.startsWith('http')) {
      const wsBase = apiUrl
        .replace(/^http:\/\//i, 'ws://')
        .replace(/^https:\/\//i, 'wss://')
        .replace(/\/+$/, '');
      return `${wsBase}/ws/game/${this.sessionId}/?token=${encodedToken}`;
    }
    const host = window.location.hostname || '127.0.0.1';
    const isViteDev = typeof window !== 'undefined' && window.location.port === '5173';
    const port = isViteDev ? ':8001' : (window.location.port ? `:${window.location.port}` : '');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${host}${port}/ws/game/${this.sessionId}/?token=${encodedToken}`;
  }

  connect() {
    if (this.closedIntentionally || !this.sessionId || !this.token) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      this.ws = new WebSocket(this.getWsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      this.reconnectAttempts = 0;
      this.handlers.onConnectionChange?.(true);
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 25000);
    };

    this.ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'pong') return;
        this.handlers.onMessage?.(data);
      } catch {
        // ignore malformed JSON
      }
    };

    this.ws.onclose = (event) => {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.handlers.onConnectionChange?.(false);
      if (!this.closedIntentionally && event.code !== 4001 && event.code !== 4003) {
        this.scheduleReconnect();
      }
    };
  }

  scheduleReconnect() {
    if (this.closedIntentionally) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = Math.min(1000 * Math.pow(1.5, this.reconnectAttempts), 8000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  sendMove(payload, eventId) {
    return this.send({ type: 'game.move', payload, event_id: eventId });
  }

  sendRematch() {
    return this.send({ type: 'game.rematch' });
  }

  sendAbandon() {
    return this.send({ type: 'game.abandon' });
  }

  disconnect() {
    this.closedIntentionally = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }
}

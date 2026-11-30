import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeForPersistence } from '../utils/localDb.js';
import { setCacheUserScope, cacheGet, cacheSet, cacheInvalidate } from '../utils/cache.js';

test('Local-first persistence sanitizes transient blobs, one-shot effects, and bounds history to 120 messages', () => {
  const msgs = Array.from({ length: 150 }, (_, idx) => ({
    id: idx + 1,
    content: `msg ${idx + 1}`,
    _playEffect: idx % 2 === 0 ? 'sparkles' : undefined,
    local_preview_url: idx === 149 ? 'blob:http://localhost/temp-preview' : undefined,
  }));

  const cleaned = sanitizeForPersistence('conv_msgs_42', msgs);
  assert.equal(cleaned.length, 120);
  // Item 149 (with local_preview_url) was stripped; latest persistent message is id 149 (index 148)
  assert.equal(cleaned[cleaned.length - 1].id, 149);
  assert.equal(cleaned[0].id, 30);
  assert.equal(cleaned.some((m) => Boolean(m._playEffect)), false);
  assert.equal(cleaned.some((m) => Boolean(m.local_preview_url)), false);
});

test('Cache strictly isolates user scopes and invalidates on switch or logout', () => {
  setCacheUserScope('LYNQ-USER1');
  cacheSet('conv_msgs_1', [{ id: 1, content: 'secret user1' }], 120);
  assert.equal(cacheGet('conv_msgs_1')?.[0]?.content, 'secret user1');

  // Switch user -> old scope must not be visible
  setCacheUserScope('LYNQ-USER2');
  assert.equal(cacheGet('conv_msgs_1'), null);

  cacheSet('conv_msgs_1', [{ id: 2, content: 'user2 msg' }], 120);
  assert.equal(cacheGet('conv_msgs_1')?.[0]?.content, 'user2 msg');

  // Logout invalidates everything cleanly
  cacheInvalidate();
  assert.equal(cacheGet('conv_msgs_1'), null);
});

test('Native performance guardrails: touch-action manipulation, Chat isolation from wallet updates, and connection_status recovery', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
  assert.equal(css.includes('touch-action: manipulation'), true);

  const chatSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Chat.jsx'), 'utf8');
  // Chat subscribes only to granular preferences context (prevents Chat re-renders when coins/wallet update)
  assert.equal(chatSrc.includes('useCosmeticsPrefs()'), true);
  assert.equal(chatSrc.includes('useCosmeticsWallet()'), false);
  assert.equal(chatSrc.includes('idbEnqueueOutbox'), true);
  assert.equal(chatSrc.includes('flushOutbox'), true);

  const gameContainerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/games/GameContainer.jsx'), 'utf8');
  assert.equal(gameContainerSrc.includes("wsService.on('connection_status'"), true);
  assert.equal(gameContainerSrc.includes('wsService.supportsGameActions'), true);

  const wsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/websocketService.js'), 'utf8');
  assert.equal(wsSrc.includes('serverCapabilities'), true);
  assert.equal(wsSrc.includes('supportsGameActions'), true);

  const composerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/chat/MessageComposer.jsx'), 'utf8');
  assert.equal(composerSrc.includes('absolute bottom-0 left-0 right-0 z-20'), true);
  assert.equal(composerSrc.includes('pointer-events-none'), true);

  const msgListSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/chat/MessageList.jsx'), 'utf8');
  assert.equal(msgListSrc.includes('composerHeight + 16'), true);
});

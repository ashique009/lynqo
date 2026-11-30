import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeMessages } from '../utils/messageUtils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, '..');

test('Instant Gift Sending: pending bubble reconciles idempotently with server message', () => {
  const idempotencyKey = 'gift-99-1700000-abc12';
  const pendingGift = {
    id: `temp-${idempotencyKey}`,
    client_message_id: idempotencyKey,
    conversation_id: 99,
    sender_profile_id: 'LYNQ-ALICE',
    content: 'Sent a Rose 🌹',
    message_type: 'gift',
    metadata: { gift_key: 'rose', gift_name: 'Rose', gift_emoji: '🌹', coin_cost: 5 },
    status: 'sending',
    created_at: '2026-11-30T10:00:00.000Z',
  };

  // Confirmed server payload & duplicate WS echo both reconcile cleanly without duplication
  const serverGift = {
    id: 404,
    client_message_id: idempotencyKey,
    conversation_id: 99,
    sender_profile_id: 'LYNQ-ALICE',
    content: 'Sent a Rose 🌹',
    message_type: 'gift',
    metadata: { gift_key: 'rose', gift_name: 'Rose', gift_emoji: '🌹', coin_cost: 5, animation: 'pulse' },
    status: 'sent',
    created_at: '2026-11-30T10:00:00.250Z',
  };

  const afterConfirm = mergeMessages([pendingGift], [serverGift]);
  assert.equal(afterConfirm.length, 1);
  assert.equal(afterConfirm[0].id, 404);
  assert.equal(afterConfirm[0].status, 'sent');
  assert.equal(afterConfirm[0].client_message_id, idempotencyKey);

  // Second WS broadcast of same confirmed gift produces zero duplicates
  const afterEcho = mergeMessages(afterConfirm, [{ ...serverGift, status: 'delivered' }]);
  assert.equal(afterEcho.length, 1);
  assert.equal(afterEcho[0].status, 'delivered');
});

test('Instant Gift Sending: GiftDrawer closes synchronously and Chat handles WS, HTTP fallback, and Retry', () => {
  const drawerSrc = fs.readFileSync(path.join(srcDir, 'components/games/GiftDrawer.jsx'), 'utf8');
  assert.match(drawerSrc, /DEFAULT_CATALOGS/);
  assert.match(drawerSrc, /onClose\(\);\s*onSendGift\?\.\(gift\);/);
  assert.equal(drawerSrc.includes('await onSendGift'), false);

  const chatSrc = fs.readFileSync(path.join(srcDir, 'pages/Chat.jsx'), 'utf8');
  assert.match(chatSrc, /message_type:\s*'gift'/);
  assert.match(chatSrc, /status:\s*'sending'/);
  assert.match(chatSrc, /failedMsg\.message_type === 'gift'/);
  assert.match(chatSrc, /wsService\.on\('gift\.confirmed'/);
  assert.match(chatSrc, /wsService\.on\('gift\.error'/);

  const itemSrc = fs.readFileSync(path.join(srcDir, 'components/SwipeableMessageItem.jsx'), 'utf8');
  assert.match(itemSrc, /Sending\.\.\./);
  assert.match(itemSrc, /lynqo-gift-pop/);
});

test('Instant Cosmetics & Cache: split contexts, static catalogs, optimistic equip with sequence guard, and logout cleanup', () => {
  const ctxSrc = fs.readFileSync(path.join(srcDir, 'context/CosmeticsContext.jsx'), 'utf8');
  assert.match(ctxSrc, /CosmeticsPrefsContext/);
  assert.match(ctxSrc, /CosmeticsWalletContext/);
  assert.match(ctxSrc, /export const DEFAULT_CATALOGS/);
  assert.match(ctxSrc, /equipSeqRef/);
  assert.match(ctxSrc, /inFlightEquipCountRef/);
  assert.match(ctxSrc, /confirmedPrefsRef/);
  assert.match(ctxSrc, /autoEquip/);

  const modalSrc = fs.readFileSync(path.join(srcDir, 'components/games/RewardsInventoryModal.jsx'), 'utf8');
  assert.match(modalSrc, /equipCosmetic\(category, itemKey/);
  assert.match(modalSrc, /unlockCosmetic\(category, itemKey/);
  assert.equal(modalSrc.includes('await refreshWallet()'), false);

  const authSrc = fs.readFileSync(path.join(srcDir, 'context/AuthContext.jsx'), 'utf8');
  assert.match(authSrc, /clearStoredCosmeticPrefs/);
});

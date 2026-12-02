import test from 'node:test';
import assert from 'node:assert/strict';

import {
  filterUnexpiredMessages,
  markIncomingMessagesRead,
  resolveInitialUnreadInfo,
  MESSAGE_RETENTION_MS,
} from '../utils/messageUtils.js';
import { validateVideoFile, MAX_VIDEO_SIZE_BYTES } from '../utils/videoUtils.js';
import {
  createCaptureGestureMachine,
  detectSupportedVideoMimeType,
  isVideoFile,
} from '../utils/cameraGesture.js';
import { getMediaDownloadFilename } from '../utils/mediaDownload.js';

test('Unread positioning: backend unread_count=0 reconciles stale cached unread messages and prevents stale divider', () => {
  const staleCached = [
    { id: 10, sender_profile_id: 'LYNQ-BOB', status: 'delivered', is_read: false, content: 'Hi' },
    { id: 11, sender_profile_id: 'LYNQ-ALICE', status: 'sent', is_read: false, content: 'My msg' },
  ];

  const { firstUnreadId, unreadCount, reconciledMsgs } = resolveInitialUnreadInfo({
    msgRes: { success: true, messages: [], unread_count: 0, first_unread_id: null },
    combinedMsgs: staleCached,
    currentProfileId: 'LYNQ-ALICE',
  });

  assert.equal(firstUnreadId, null);
  assert.equal(unreadCount, 0);
  assert.equal(reconciledMsgs[0].is_read, true);
  assert.equal(reconciledMsgs[0].status, 'seen');
  assert.equal(reconciledMsgs[1].status, 'sent');
});

test('Unread positioning: backend unread_count > 0 preserves first_unread_id even when outside initial page', () => {
  const pageMsgs = [
    { id: 100, sender_profile_id: 'LYNQ-BOB', status: 'delivered', is_read: false, content: 'Latest' },
  ];

  const { firstUnreadId, unreadCount } = resolveInitialUnreadInfo({
    msgRes: { success: true, messages: pageMsgs, unread_count: 65, first_unread_id: 35 },
    combinedMsgs: pageMsgs,
    currentProfileId: 'LYNQ-ALICE',
  });

  assert.equal(firstUnreadId, 35);
  assert.equal(unreadCount, 65);
});

test('markIncomingMessagesRead marks only incoming messages as seen/read', () => {
  const msgs = [
    { id: 1, sender_profile_id: 'LYNQ-BOB', status: 'delivered', is_read: false },
    { id: 2, sender_profile_id: 'LYNQ-ALICE', status: 'delivered', is_read: false },
  ];
  const updated = markIncomingMessagesRead(msgs, 'LYNQ-ALICE');
  assert.equal(updated[0].is_read, true);
  assert.equal(updated[0].status, 'seen');
  assert.equal(updated[1].is_read, false);
  assert.equal(updated[1].status, 'delivered');
});

test('48h retention: filterUnexpiredMessages removes expired messages and keeps valid & optimistic messages', () => {
  const now = Date.now();
  const expiredIso = new Date(now - MESSAGE_RETENTION_MS - 60_000).toISOString();
  const validIso = new Date(now - 60_000).toISOString();

  const list = [
    { id: 1, created_at: expiredIso, content: 'Expired' },
    { id: 2, created_at: validIso, content: 'Valid' },
    { id: 'temp-123', status: 'sending', created_at: expiredIso, content: 'Pending' },
  ];

  const filtered = filterUnexpiredMessages(list, now);
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered.map((m) => m.id), [2, 'temp-123']);
});

test('Video validation: camera enforces 50MB limit while gallery allows > 50MB', () => {
  assert.equal(validateVideoFile({ name: 'clip.mp4', type: 'video/mp4', size: 1024 * 1024 }, { source: 'camera' }).valid, true);
  assert.equal(validateVideoFile({ name: 'clip.mov', type: 'video/quicktime', size: 1024 }, { source: 'gallery' }).valid, true);
  assert.equal(validateVideoFile({ name: 'clip.webm', type: 'video/webm', size: 1024 }, { source: 'gallery' }).valid, true);

  const camTooBig = validateVideoFile({ name: 'big.mp4', type: 'video/mp4', size: MAX_VIDEO_SIZE_BYTES + 1 }, { source: 'camera' });
  assert.equal(camTooBig.valid, false);
  assert.match(camTooBig.error, /50 MB/);

  // Gallery-selected videos have no arbitrary 50MB cap
  const galLarge = validateVideoFile({ name: 'movie.mp4', type: 'video/mp4', size: MAX_VIDEO_SIZE_BYTES * 2 }, { source: 'gallery' });
  assert.equal(galLarge.valid, true);

  const badFmt = validateVideoFile({ name: 'bad.avi', type: 'video/x-msvideo', size: 1024 });
  assert.equal(badFmt.valid, false);
  assert.match(badFmt.error, /Unsupported video format/);
});

test('getMediaDownloadFilename preserves proper filenames and extensions', () => {
  assert.equal(getMediaDownloadFilename({ id: 10, message_type: 'image' }), 'lynqo_photo_10.jpg');
  assert.equal(getMediaDownloadFilename({ id: 20, message_type: 'video', video_format: 'mov' }), 'lynqo_video_20.mov');
  assert.equal(getMediaDownloadFilename({ id: 30, message_type: 'voice', audio_format: 'webm' }), 'lynqo_voice_30.webm');
});

test('Unified gallery detection: isVideoFile distinguishes photos and videos by MIME or extension', () => {
  assert.equal(isVideoFile({ name: 'vid.mp4', type: 'video/mp4' }), true);
  assert.equal(isVideoFile({ name: 'vid.mov', type: '' }), true);
  assert.equal(isVideoFile({ name: 'pic.jpg', type: 'image/jpeg' }), false);
  assert.equal(isVideoFile({ name: 'pic.webp', type: '' }), false);
});

test('Camera gesture state machine: single tap captures photo without triggering recording', () => {
  let photos = 0;
  let starts = 0;
  let stops = 0;

  const machine = createCaptureGestureMachine({
    holdThresholdMs: 50,
    onCapturePhoto: () => { photos += 1; },
    onStartRecording: () => { starts += 1; },
    onStopRecording: () => { stops += 1; },
  });

  assert.equal(machine.pointerDown(1), 'pressing');
  assert.equal(machine.pointerUp(1), 'preview_photo');
  assert.equal(photos, 1);
  assert.equal(starts, 0);
  assert.equal(stops, 0);
});

test('Camera gesture state machine: press-and-hold starts recording, release stops, and never captures photo', async () => {
  let photos = 0;
  let starts = 0;
  let stops = 0;

  const machine = createCaptureGestureMachine({
    holdThresholdMs: 30,
    onCapturePhoto: () => { photos += 1; },
    onStartRecording: () => { starts += 1; },
    onStopRecording: () => { stops += 1; },
  });

  machine.pointerDown(1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(machine.getState(), 'recording');
  assert.equal(starts, 1);
  assert.equal(photos, 0);

  machine.pointerUp(1);
  assert.equal(machine.getState(), 'preview_video');
  assert.equal(stops, 1);
  assert.equal(photos, 0);
});

test('Camera gesture state machine: forceStopRecording (60s limit) and cancel handle interruptions safely', async () => {
  let stops = [];
  const machine = createCaptureGestureMachine({
    holdThresholdMs: 20,
    onStopRecording: (info) => stops.push(info),
  });

  machine.pointerDown(1);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(machine.forceStopRecording(), 'preview_video');
  assert.equal(stops[0].reason, 'max_duration');

  machine.reset();
  machine.pointerDown(2);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(machine.cancel({ discard: true }), 'idle');
  assert.equal(stops[1].cancelled, true);
});

test('detectSupportedVideoMimeType selects best supported browser codec', () => {
  const mockRecorder = {
    isTypeSupported: (mime) => mime === 'video/webm;codecs=vp9,opus',
  };
  assert.equal(detectSupportedVideoMimeType(mockRecorder), 'video/webm;codecs=vp9,opus');
  assert.equal(detectSupportedVideoMimeType(null), '');
});

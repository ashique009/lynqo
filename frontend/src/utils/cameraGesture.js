export const HOLD_THRESHOLD_MS = 220;
export const MAX_RECORDING_MS = 60_000;

const VIDEO_MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

export const detectSupportedVideoMimeType = (MediaRecorderClass = globalThis.MediaRecorder) => {
  if (!MediaRecorderClass || typeof MediaRecorderClass.isTypeSupported !== 'function') {
    return '';
  }
  for (const mime of VIDEO_MIME_CANDIDATES) {
    try {
      if (MediaRecorderClass.isTypeSupported(mime)) {
        return mime;
      }
    } catch (_) {}
  }
  return '';
};

export const isVideoFile = (file) => {
  if (!file) return false;
  const type = String(file.type || '').toLowerCase();
  if (type.startsWith('video/')) return true;
  const ext = String(file.name || '').split('.').pop()?.toLowerCase() || '';
  return ['mp4', 'mov', 'webm', 'm4v'].includes(ext);
};

/**
 * Deterministic gesture state machine for unified Tap-for-Photo / Hold-for-Video button.
 * States: 'idle' | 'pressing' | 'recording' | 'preview_photo' | 'preview_video'
 */
export const createCaptureGestureMachine = ({
  onCapturePhoto,
  onStartRecording,
  onStopRecording,
  holdThresholdMs = HOLD_THRESHOLD_MS,
} = {}) => {
  let state = 'idle';
  let activePointerId = null;
  let holdTimer = null;

  const clearHoldTimer = () => {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  };

  return {
    getState: () => state,

    reset: () => {
      clearHoldTimer();
      activePointerId = null;
      state = 'idle';
    },

    pointerDown: (pointerId = 'default') => {
      if (state !== 'idle') return state;
      state = 'pressing';
      activePointerId = pointerId;
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (state === 'pressing') {
          state = 'recording';
          onStartRecording?.();
        }
      }, holdThresholdMs);
      return state;
    },

    pointerUp: (pointerId = 'default') => {
      if (activePointerId !== null && pointerId !== activePointerId) {
        return state;
      }
      clearHoldTimer();
      activePointerId = null;

      if (state === 'pressing') {
        state = 'preview_photo';
        onCapturePhoto?.();
      } else if (state === 'recording') {
        state = 'preview_video';
        onStopRecording?.({ cancelled: false });
      }
      return state;
    },

    forceStopRecording: () => {
      clearHoldTimer();
      activePointerId = null;
      if (state === 'recording') {
        state = 'preview_video';
        onStopRecording?.({ cancelled: false, reason: 'max_duration' });
      }
      return state;
    },

    cancel: ({ discard = false } = {}) => {
      clearHoldTimer();
      activePointerId = null;
      if (state === 'pressing') {
        state = 'idle';
      } else if (state === 'recording') {
        state = discard ? 'idle' : 'preview_video';
        onStopRecording?.({ cancelled: discard });
      }
      return state;
    },
  };
};

export const MAX_CAMERA_VIDEO_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB (camera recordings only)
export const MAX_CAMERA_VIDEO_DURATION_SECONDS = 60; // 60 seconds (camera recordings only)
export const MAX_VIDEO_SIZE_BYTES = MAX_CAMERA_VIDEO_SIZE_BYTES;
export const MAX_VIDEO_DURATION_SECONDS = MAX_CAMERA_VIDEO_DURATION_SECONDS;

export const ALLOWED_VIDEO_EXTENSIONS = ['mp4', 'mov', 'webm', 'm4v'];
export const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-m4v',
  'video/mp4v-es',
]);

export const formatVideoDuration = (seconds) => {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
};

export const formatFileSize = (bytes) => {
  const b = Number(bytes) || 0;
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
};

export const validateVideoFile = (file, { source = 'gallery' } = {}) => {
  if (!file) {
    return { valid: false, error: 'No video file selected.' };
  }
  if (source === 'camera' && file.size > MAX_CAMERA_VIDEO_SIZE_BYTES) {
    return { valid: false, error: 'Camera video too large. Maximum size is 50 MB.' };
  }
  if (file.size <= 0) {
    return { valid: false, error: 'Selected video file is empty.' };
  }

  const baseMime = String(file.type || '').split(';')[0].trim().toLowerCase();
  const ext = String(file.name || '').split('.').pop()?.toLowerCase() || '';
  const mimeOk = baseMime ? ALLOWED_VIDEO_MIMES.has(baseMime) : false;
  const extOk = ALLOWED_VIDEO_EXTENSIONS.includes(ext);

  if (!mimeOk && !extOk) {
    return {
      valid: false,
      error: 'Unsupported video format. Please choose MP4, MOV, WebM, or M4V.',
    };
  }

  return { valid: true, error: null };
};

/**
 * Extracts video duration, dimensions, and a lightweight JPEG thumbnail
 * using native browser <video> + <canvas> without heavy transcoding deps.
 */
export const extractVideoMetadataAndThumbnail = (file, { source = 'gallery' } = {}) =>
  new Promise((resolve, reject) => {
    if (typeof document === 'undefined' || typeof URL === 'undefined') {
      resolve({ durationSeconds: 0, width: null, height: null, thumbnailBlob: null });
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    let settled = false;
    const cleanup = () => {
      try {
        video.removeAttribute('src');
        video.load();
      } catch (_) {}
      URL.revokeObjectURL(objectUrl);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timeoutId = setTimeout(() => {
      finish({ durationSeconds: 0, width: null, height: null, thumbnailBlob: null });
    }, 8000);

    video.onerror = () => {
      clearTimeout(timeoutId);
      fail(new Error('Could not read video file. The format may be unsupported.'));
    };

    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth || null;
      const height = video.videoHeight || null;

      if (source === 'camera' && duration > MAX_CAMERA_VIDEO_DURATION_SECONDS) {
        clearTimeout(timeoutId);
        fail(new Error('Camera video is too long. Maximum duration is 60 seconds.'));
        return;
      }

      // Seek to a small offset for thumbnail capture
      const seekTime = duration > 0.6 ? 0.4 : 0;
      try {
        video.currentTime = seekTime;
      } catch (_) {
        clearTimeout(timeoutId);
        finish({ durationSeconds: Math.round(duration), width, height, thumbnailBlob: null });
      }
    };

    video.onseeked = () => {
      clearTimeout(timeoutId);
      const duration = Number.isFinite(video.duration) ? Math.round(video.duration) : 0;
      const width = video.videoWidth || null;
      const height = video.videoHeight || null;

      try {
        const maxW = 480;
        const scale = width && width > maxW ? maxW / width : 1;
        const canvasW = Math.max(1, Math.round((width || 480) * scale));
        const canvasH = Math.max(1, Math.round((height || 270) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = canvasW;
        canvas.height = canvasH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish({ durationSeconds: duration, width, height, thumbnailBlob: null });
          return;
        }
        ctx.drawImage(video, 0, 0, canvasW, canvasH);
        canvas.toBlob(
          (blob) => {
            finish({ durationSeconds: duration, width, height, thumbnailBlob: blob || null });
          },
          'image/jpeg',
          0.75
        );
      } catch (_) {
        finish({ durationSeconds: duration, width, height, thumbnailBlob: null });
      }
    };

    video.src = objectUrl;
  });

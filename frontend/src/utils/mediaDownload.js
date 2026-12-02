import client, { API_BASE_URL, isExternalUrl } from '../api/client.js';

export const getMediaDownloadFilename = (message) => {
  if (!message) return `lynqo_media_${Date.now()}`;
  const id = message.id || Date.now();
  if (message.message_type === 'video') {
    const ext = (message.video_format || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
    return `lynqo_video_${id}.${ext}`;
  }
  if (message.message_type === 'voice') {
    const ext = (message.audio_format || 'webm').toLowerCase().replace(/[^a-z0-9]/g, '') || 'webm';
    return `lynqo_voice_${id}.${ext}`;
  }
  return `lynqo_photo_${id}.jpg`;
};

const triggerAnchorDownload = (href, filename, { openInNewTabFallback = false } = {}) => {
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  if (openInNewTabFallback) {
    link.target = '_blank';
  }
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
};

const isIosSafariOrPwa = () => {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
};

/**
 * Downloads a photo, video, or voice message using authenticated backend URLs.
 * Large videos use direct signed Cloudinary attachment URLs so the browser
 * streams to disk without buffering the entire file in JS memory.
 */
export const downloadMessageMedia = async (message) => {
  if (!message || message.is_deleted) {
    throw new Error('Media is no longer available.');
  }

  const rawUrl =
    message.local_preview_url ||
    (message.message_type === 'video'
      ? message.video_url
      : message.message_type === 'voice'
      ? message.audio_url
      : message.image_url);

  if (!rawUrl) {
    throw new Error('Media URL not found.');
  }

  const fallbackFilename = getMediaDownloadFilename(message);

  if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) {
    triggerAnchorDownload(rawUrl, fallbackFilename);
    return;
  }

  const baseUrl = (API_BASE_URL || '').replace(/\/+$/, '');
  const path = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  const fullUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
    ? rawUrl
    : `${baseUrl}${path}`;

  const sep = fullUrl.includes('?') ? '&' : '?';
  const jsonDownloadUrl = `${fullUrl}${sep}json=1&download=1`;

  const res = await client.get(jsonDownloadUrl, { skipDeduplication: true });
  const targetUrl = res?.video_url || res?.image_url || res?.audio_url;
  const filename = res?.filename || fallbackFilename;

  if (!targetUrl) {
    throw new Error('Could not resolve download URL.');
  }

  // For external signed URLs (e.g., Cloudinary with flags=attachment), stream directly
  // via browser download manager without buffering large videos in JS memory.
  if (isExternalUrl(targetUrl)) {
    if (isIosSafariOrPwa()) {
      // iOS Safari / PWA ignores cross-origin `download` attribute; opening signed attachment URL
      // triggers native iOS download prompt / share sheet.
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    } else {
      triggerAnchorDownload(targetUrl, filename);
    }
    return;
  }

  // Local / same-origin fallback
  const internalPath = targetUrl.startsWith('/') ? targetUrl : `/${targetUrl}`;
  const internalFull = targetUrl.startsWith('http') ? targetUrl : `${baseUrl}${internalPath}`;
  if (message.message_type === 'video') {
    triggerAnchorDownload(internalFull, filename, { openInNewTabFallback: isIosSafariOrPwa() });
    return;
  }

  // Small photo/voice: fetch with credentials as Blob so custom headers/cookies apply cleanly
  const blobResp = await client.get(internalFull, { responseType: 'blob', skipDeduplication: true });
  const blob = blobResp instanceof Blob ? blobResp : (blobResp?.data instanceof Blob ? blobResp.data : new Blob([blobResp]));
  const blobUrl = URL.createObjectURL(blob);
  try {
    triggerAnchorDownload(blobUrl, filename);
  } finally {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch (_) {}
    }, 2000);
  }
};

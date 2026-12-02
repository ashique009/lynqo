import client, { API_BASE_URL } from '../api/client';

export const chatService = {
  async getConversations() {
    return client.get('/api/auth/conversations/');
  },

  async startConversation(profileId) {
    return client.post('/api/auth/conversations/', { profile_id: profileId });
  },

  async getConversationDetail(conversationId) {
    return client.get(`/api/auth/conversations/${conversationId}/`);
  },

  async getMessages(conversationId, params = {}) {
    const query = new URLSearchParams();
    if (params.limit) query.append('limit', params.limit);
    if (params.before_id) query.append('before_id', params.before_id);
    if (params.since_id) query.append('since_id', params.since_id);
    if (params.around_id) query.append('around_id', params.around_id);
    if (params.direction) query.append('direction', params.direction);
    if (params.mark_read !== undefined) query.append('mark_read', params.mark_read ? '1' : '0');
    const qs = query.toString() ? `?${query.toString()}` : '';
    return client.get(`/api/auth/conversations/${conversationId}/messages/${qs}`);
  },

  async markRead(conversationId) {
    return client.post(`/api/auth/conversations/${conversationId}/mark-read/`);
  },

  async sendMessage(conversationId, content, clientMessageId = null, replyToId = null) {
    const payload = {
      content,
      client_message_id: clientMessageId || `web-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
    };
    if (replyToId) {
      payload.reply_to_id = replyToId;
    }
    return client.post(`/api/auth/conversations/${conversationId}/messages/send/`, payload);
  },

  async sendImageMessage(conversationId, imageFile, clientMessageId = null, onProgress = null, replyToId = null) {
    const formData = new FormData();
    formData.append('image', imageFile);
    if (clientMessageId) {
      formData.append('client_message_id', clientMessageId);
    }
    if (replyToId) {
      formData.append('reply_to_id', replyToId);
    }

    return client.post(`/api/auth/conversations/${conversationId}/messages/image/`, formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
      onUploadProgress: onProgress,
    });
  },

  async sendVoiceMessage(conversationId, audioBlob, durationSeconds, clientMessageId = null, replyToId = null) {
    const formData = new FormData();
    const mime = audioBlob.type || 'audio/webm';
    let ext = 'webm';
    if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) ext = 'mp4';
    else if (mime.includes('ogg')) ext = 'ogg';
    else if (mime.includes('wav')) ext = 'wav';

    const filename = `recording_${Date.now()}.${ext}`;
    formData.append('audio', audioBlob, filename);
    formData.append('duration', String(Math.round(durationSeconds) || 1));
    if (clientMessageId) {
      formData.append('client_message_id', clientMessageId);
    }
    if (replyToId) {
      formData.append('reply_to_id', replyToId);
    }

    return client.post(`/api/auth/conversations/${conversationId}/messages/voice/`, formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    });
  },

  async editMessage(conversationId, messageId, content) {
    return client.put(`/api/auth/conversations/${conversationId}/messages/${messageId}/edit/`, { content });
  },

  async deleteMessage(conversationId, messageId, type = 'everyone') {
    return client.delete(`/api/auth/conversations/${conversationId}/messages/${messageId}/delete/?type=${type}`);
  },

  async getVideoStreamUrl(rawVideoUrl) {
    if (!rawVideoUrl) return null;
    if (rawVideoUrl.startsWith('blob:') || rawVideoUrl.startsWith('data:')) {
      return { url: rawVideoUrl, isDirect: true };
    }
    const baseUrl = (API_BASE_URL || '').replace(/\/+$/, '');
    const path = rawVideoUrl.startsWith('/') ? rawVideoUrl : `/${rawVideoUrl}`;
    const fullUrl = rawVideoUrl.startsWith('http://') || rawVideoUrl.startsWith('https://')
      ? rawVideoUrl
      : `${baseUrl}${path}`;
    const sep = fullUrl.includes('?') ? '&' : '?';
    const jsonUrl = fullUrl.includes('json=1') ? fullUrl : `${fullUrl}${sep}json=1`;
    const res = await client.get(jsonUrl, { skipDeduplication: true });
    if (res?.video_url) {
      const url = res.video_url.startsWith('http')
        ? res.video_url
        : `${baseUrl}${res.video_url.startsWith('/') ? res.video_url : `/${res.video_url}`}`;
      return { url, isDirect: Boolean(res.is_direct) };
    }
    return null;
  },

  async sendVideoMessage(
    conversationId,
    videoFile,
    {
      clientMessageId = null,
      replyToId = null,
      durationSeconds = 0,
      width = null,
      height = null,
      thumbnailBlob = null,
      uploadSource = 'gallery',
      onProgress = null,
      abortSignal = null,
    } = {}
  ) {
    const signRes = await client.post(`/api/auth/conversations/${conversationId}/messages/video/sign/`, {
      file_size: videoFile.size,
      duration_seconds: durationSeconds,
      mime_type: videoFile.type || '',
      filename: videoFile.name || 'video.mp4',
      upload_source: uploadSource,
    });

    if (!signRes?.success) {
      throw new Error(signRes?.message || 'Could not initialize video upload.');
    }

    const uploadWithXhr = (url, formData, { withCreds = false, trackProgress = true, extraHeaders = {}, loadedOffset = 0, totalSize = 0 } = {}) =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url, true);
        xhr.withCredentials = withCreds;

        if (withCreds) {
          try {
            const token = localStorage.getItem('lynqo_token');
            if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
          } catch (_) {}
        }

        for (const [hk, hv] of Object.entries(extraHeaders)) {
          xhr.setRequestHeader(hk, hv);
        }

        const onAbort = () => {
          try {
            xhr.abort();
          } catch (_) {}
        };
        if (abortSignal) {
          if (abortSignal.aborted) {
            reject(new DOMException('Upload cancelled', 'AbortError'));
            return;
          }
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }

        if (trackProgress && onProgress) {
          xhr.upload.onprogress = (ev) => {
            const denom = totalSize || ev.total;
            if (ev.lengthComputable && denom > 0) {
              const pct = Math.min(99, Math.round(((loadedOffset + ev.loaded) / denom) * 100));
              onProgress(pct);
            }
          };
        }

        xhr.onload = () => {
          if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
          let parsed = null;
          try {
            parsed = JSON.parse(xhr.responseText || '{}');
          } catch (_) {
            parsed = {};
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            const rawMsg = parsed?.message || parsed?.error?.message || `Upload failed (${xhr.status})`;
            if (xhr.status === 413 || /too large|maximum.*size|exceeds/i.test(rawMsg)) {
              reject(new Error(`Storage provider limit exceeded: ${rawMsg}`));
            } else {
              reject(new Error(rawMsg));
            }
          }
        };

        xhr.onerror = () => {
          if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
          reject(new Error('Network error during video upload.'));
        };

        xhr.onabort = () => {
          if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
          reject(new DOMException('Upload cancelled', 'AbortError'));
        };

        xhr.send(formData);
      });

    if (signRes.mode === 'cloudinary_direct') {
      let hasThumbnail = false;
      if (thumbnailBlob && signRes.thumbnail) {
        const thumbFd = new FormData();
        thumbFd.append('file', thumbnailBlob, 'thumb.jpg');
        thumbFd.append('api_key', signRes.thumbnail.api_key);
        thumbFd.append('timestamp', String(signRes.thumbnail.timestamp));
        thumbFd.append('signature', signRes.thumbnail.signature);
        thumbFd.append('public_id', signRes.thumbnail.public_id);
        thumbFd.append('type', signRes.thumbnail.type);
        try {
          await uploadWithXhr(signRes.thumbnail.upload_url, thumbFd, { withCreds: false, trackProgress: false });
          hasThumbnail = true;
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
        }
      }

      const CHUNK_THRESHOLD = 20 * 1024 * 1024; // 20 MB
      const CHUNK_SIZE = 6 * 1024 * 1024; // 6 MB chunks (>5 MB Cloudinary minimum)

      if (videoFile.size > CHUNK_THRESHOLD && typeof videoFile.slice === 'function') {
        const uniqueUploadId = `lynqo_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const total = videoFile.size;
        let start = 0;
        while (start < total) {
          const end = Math.min(start + CHUNK_SIZE, total);
          const chunkBlob = videoFile.slice(start, end);
          const chunkFd = new FormData();
          chunkFd.append('file', chunkBlob, videoFile.name || 'video.mp4');
          chunkFd.append('api_key', signRes.video.api_key);
          chunkFd.append('timestamp', String(signRes.video.timestamp));
          chunkFd.append('signature', signRes.video.signature);
          chunkFd.append('public_id', signRes.video.public_id);
          chunkFd.append('type', signRes.video.type);

          await uploadWithXhr(signRes.video.upload_url, chunkFd, {
            withCreds: false,
            trackProgress: true,
            loadedOffset: start,
            totalSize: total,
            extraHeaders: {
              'X-Unique-Upload-Id': uniqueUploadId,
              'Content-Range': `bytes ${start}-${end - 1}/${total}`,
            },
          });
          start = end;
        }
      } else {
        const vidFd = new FormData();
        vidFd.append('file', videoFile);
        vidFd.append('api_key', signRes.video.api_key);
        vidFd.append('timestamp', String(signRes.video.timestamp));
        vidFd.append('signature', signRes.video.signature);
        vidFd.append('public_id', signRes.video.public_id);
        vidFd.append('type', signRes.video.type);
        await uploadWithXhr(signRes.video.upload_url, vidFd, { withCreds: false, trackProgress: true });
      }

      if (onProgress) onProgress(100);
      return client.post(`/api/auth/conversations/${conversationId}/messages/video/complete/`, {
        upload_token: signRes.upload_token,
        has_thumbnail: hasThumbnail,
        client_message_id: clientMessageId,
        reply_to_id: replyToId,
        duration_seconds: durationSeconds,
      });
    }

    // Backend multipart fallback (local dev / tests)
    const baseUrl = (API_BASE_URL || '').replace(/\/+$/, '');
    const fd = new FormData();
    fd.append('video', videoFile);
    fd.append('upload_source', uploadSource);
    fd.append('duration_seconds', String(Math.round(durationSeconds) || 0));
    if (width) fd.append('width', String(width));
    if (height) fd.append('height', String(height));
    if (thumbnailBlob) fd.append('thumbnail', thumbnailBlob, 'thumb.jpg');
    if (clientMessageId) fd.append('client_message_id', clientMessageId);
    if (replyToId) fd.append('reply_to_id', String(replyToId));

    const res = await uploadWithXhr(`${baseUrl}${signRes.upload_url}`, fd, { withCreds: true, trackProgress: true });
    if (onProgress) onProgress(100);
    return res;
  },
};

export default chatService;

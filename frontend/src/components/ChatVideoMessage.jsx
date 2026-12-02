import React, { useState, useEffect, useRef } from 'react';
import { Play, Pause, Maximize2, RotateCcw, X, Film, AlertCircle, Download } from 'lucide-react';
import { getAuthenticatedMediaUrl, acquireMediaUrl, releaseMediaUrl } from '../utils/mediaUrl';
import { chatService } from '../services/chatService';
import { formatVideoDuration, formatFileSize } from '../utils/videoUtils';
import { downloadMessageMedia } from '../utils/mediaDownload';

export const ChatVideoMessage = React.memo(({
  message,
  isMe,
  optimizeOffscreen = false,
  onRetry,
  onCancelUpload,
}) => {
  const thumbRawUrl = message.local_thumb_url || message.thumbnail_url;
  const videoRawUrl = message.local_preview_url || message.video_url;

  const [thumbSrc, setThumbSrc] = useState(
    thumbRawUrl && (thumbRawUrl.startsWith('blob:') || thumbRawUrl.startsWith('data:'))
      ? thumbRawUrl
      : null
  );
  const [streamUrl, setStreamUrl] = useState(null);
  const [isLoadingStream, setIsLoadingStream] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [streamError, setStreamError] = useState(false);
  const [isFullscreenModalOpen, setIsFullscreenModalOpen] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);

  const videoRef = useRef(null);
  const fullscreenVideoRef = useRef(null);

  const isUploading = message.status === 'sending';
  const isFailed = message.status === 'failed';
  const uploadProgress = message.uploadProgress ?? 0;

  // Load lightweight thumbnail only (never preload video file)
  useEffect(() => {
    let active = true;
    if (!thumbRawUrl) return undefined;
    if (thumbRawUrl.startsWith('blob:') || thumbRawUrl.startsWith('data:')) {
      setThumbSrc(thumbRawUrl);
      return undefined;
    }

    acquireMediaUrl(thumbRawUrl);
    getAuthenticatedMediaUrl(thumbRawUrl)
      .then((resolved) => {
        if (active && resolved) setThumbSrc(resolved);
      })
      .catch(() => {});

    return () => {
      active = false;
      releaseMediaUrl(thumbRawUrl);
    };
  }, [thumbRawUrl]);

  const handlePlayClick = async (e) => {
    e.stopPropagation();
    if (isUploading || isFailed || !videoRawUrl) return;

    if (streamUrl && videoRef.current) {
      if (videoRef.current.paused) {
        videoRef.current.play().catch(() => {});
      } else {
        videoRef.current.pause();
      }
      return;
    }

    setIsLoadingStream(true);
    setStreamError(false);
    try {
      const res = await chatService.getVideoStreamUrl(videoRawUrl);
      if (res?.url) {
        setStreamUrl(res.url);
      } else {
        setStreamError(true);
      }
    } catch (_) {
      setStreamError(true);
    } finally {
      setIsLoadingStream(false);
    }
  };

  useEffect(() => {
    if (streamUrl && videoRef.current && !isFullscreenModalOpen) {
      videoRef.current.play().catch(() => {});
    }
  }, [streamUrl, isFullscreenModalOpen]);

  const handleOpenFullscreen = (e) => {
    e.stopPropagation();
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
    if (videoRef.current?.requestFullscreen) {
      videoRef.current.requestFullscreen().catch(() => setIsFullscreenModalOpen(true));
      return;
    }
    if (videoRef.current?.webkitEnterFullscreen) {
      try {
        videoRef.current.webkitEnterFullscreen();
        return;
      } catch (_) {}
    }
    setIsFullscreenModalOpen(true);
  };

  const handleDownload = async (e) => {
    e.stopPropagation();
    if (isDownloading || isUploading || isFailed) return;
    setIsDownloading(true);
    try {
      await downloadMessageMedia(message);
    } catch (_) {
      setStreamError(true);
    } finally {
      setIsDownloading(false);
    }
  };

  const aspectRatio =
    message.video_width && message.video_height
      ? Math.min(1.78, Math.max(0.56, message.video_width / message.video_height))
      : 16 / 9;

  return (
    <div className="relative overflow-hidden rounded-[18px] bg-[#140E22] select-none w-[240px] sm:w-[272px] max-w-full">
      <div
        className="relative w-full overflow-hidden bg-black/40"
        style={{ aspectRatio: String(aspectRatio) }}
      >
        {/* Offscreen optimization: never mount <video> for offscreen messages */}
        {streamUrl && !optimizeOffscreen ? (
          <div className="relative w-full h-full group">
            <video
              ref={videoRef}
              src={streamUrl}
              poster={thumbSrc || undefined}
              controls
              playsInline
              preload="metadata"
              autoPlay={false}
              onPlay={() => setIsPlaying(true)}
              onPause={() => setIsPlaying(false)}
              onEnded={() => setIsPlaying(false)}
              onError={() => setStreamError(true)}
              className="w-full h-full object-contain bg-black"
            />
            <button
              type="button"
              onClick={handleDownload}
              disabled={isDownloading}
              title="Download video"
              aria-label="Download video"
              className="absolute top-2 right-10 p-1.5 rounded-full bg-black/60 hover:bg-black/80 text-white opacity-0 group-hover:opacity-100 transition-opacity z-10 cursor-pointer disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleOpenFullscreen}
              title="Fullscreen"
              className="absolute top-2 right-2 p-1.5 rounded-full bg-black/60 hover:bg-black/80 text-white opacity-0 group-hover:opacity-100 transition-opacity z-10 cursor-pointer"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <div
            onClick={handlePlayClick}
            className="relative w-full h-full flex items-center justify-center cursor-pointer group"
          >
            {thumbSrc ? (
              <img
                src={thumbSrc}
                alt="Video thumbnail"
                loading="lazy"
                className={`w-full h-full object-cover transition-transform duration-200 ${
                  isUploading ? 'opacity-65 scale-[1.01]' : 'group-hover:scale-[1.02]'
                }`}
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-[#23183A] to-[#130D22] text-white/60 gap-1.5">
                <Film className="w-8 h-8 opacity-75" />
                <span className="text-[11px] font-medium">Private Video</span>
              </div>
            )}

            {/* Center Play / Loading / Upload / Retry Overlay */}
            {!isUploading && !isFailed && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/20 group-hover:bg-black/30 transition-colors">
                <div className="w-12 h-12 rounded-full bg-black/60 backdrop-blur-md border border-white/25 flex items-center justify-center text-white shadow-lg group-hover:scale-105 transition-transform">
                  {isLoadingStream ? (
                    <div className="w-5 h-5 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                  ) : isPlaying ? (
                    <Pause className="w-5 h-5 fill-current" />
                  ) : (
                    <Play className="w-5 h-5 fill-current ml-0.5" />
                  )}
                </div>
              </div>
            )}

            {isUploading && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/55 backdrop-blur-[2px] p-4 gap-2.5">
                <div className="flex items-center gap-2 text-white text-xs font-semibold">
                  <span>Uploading {uploadProgress}%</span>
                  {onCancelUpload && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCancelUpload(message);
                      }}
                      title="Cancel upload"
                      className="p-1 rounded-full bg-white/15 hover:bg-red-500/80 text-white transition-colors cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="w-full max-w-[160px] h-1.5 rounded-full bg-white/20 overflow-hidden">
                  <div
                    className="h-full bg-[#A78BFA] transition-all duration-150"
                    style={{ width: `${Math.max(4, uploadProgress)}%` }}
                  />
                </div>
              </div>
            )}

            {isFailed && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/65 backdrop-blur-[2px] p-3 gap-2">
                <AlertCircle className="w-6 h-6 text-red-400" />
                <span className="text-[11px] text-red-200 font-medium text-center">
                  {message.uploadError || 'Upload failed'}
                </span>
                {onRetry && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRetry(message);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-white/20 hover:bg-white/30 text-white text-xs font-semibold cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Retry
                  </button>
                )}
              </div>
            )}

            {streamError && !isUploading && !isFailed && (
              <div className="absolute bottom-8 left-2 right-2 px-2 py-1 rounded-lg bg-red-950/85 border border-red-400/30 text-[11px] text-red-200 text-center">
                Could not play video. Tap to retry.
              </div>
            )}

            {/* Duration & size badges */}
            <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between pointer-events-none">
              <span className="px-2 py-0.5 rounded-full bg-black/65 backdrop-blur-xs text-[11px] font-medium text-white tabular-nums">
                {formatVideoDuration(message.duration_seconds)}
              </span>
              {message.file_size ? (
                <span className="px-2 py-0.5 rounded-full bg-black/65 backdrop-blur-xs text-[10px] font-medium text-white/85 tabular-nums">
                  {formatFileSize(message.file_size)}
                </span>
              ) : null}
            </div>
          </div>
        )}
      </div>

      {message.content ? (
        <div className={`px-3 py-1.5 text-[14px] leading-snug ${isMe ? 'text-white' : 'text-[#F1F5F9]'}`}>
          {message.content}
        </div>
      ) : null}

      {/* Fullscreen Fallback Modal */}
      {isFullscreenModalOpen && streamUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/95 flex flex-col items-center justify-center p-4"
          onClick={() => setIsFullscreenModalOpen(false)}
        >
          <div className="absolute top-4 right-4 flex items-center gap-2">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleDownload(e);
              }}
              disabled={isDownloading}
              title="Download video"
              aria-label="Download video"
              className="p-2.5 rounded-full bg-white/15 hover:bg-white/25 text-white cursor-pointer disabled:opacity-50"
            >
              <Download className="w-5 h-5" />
            </button>
            <button
              type="button"
              onClick={() => setIsFullscreenModalOpen(false)}
              className="p-2.5 rounded-full bg-white/15 hover:bg-white/25 text-white cursor-pointer"
              aria-label="Close fullscreen"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <video
            ref={fullscreenVideoRef}
            src={streamUrl}
            controls
            autoPlay
            playsInline
            preload="metadata"
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-[85vh] rounded-xl"
          />
        </div>
      )}
    </div>
  );
});

export default ChatVideoMessage;

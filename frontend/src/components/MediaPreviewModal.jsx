import React, { useEffect, useState } from 'react';
import { X, Send } from 'lucide-react';
import { isVideoFile } from '../utils/cameraGesture';
import { formatFileSize } from '../utils/videoUtils';

export const MediaPreviewModal = ({ file, onCancel, onSend }) => {
  const [previewUrl, setPreviewUrl] = useState(null);
  const isVideo = isVideoFile(file);

  useEffect(() => {
    if (!file) {
      setPreviewUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {}
    };
  }, [file]);

  if (!file || !previewUrl) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/92 backdrop-blur-md flex flex-col justify-between select-none animate-in fade-in duration-150"
      onClick={onCancel}
    >
      <div
        className="px-4 py-3 sm:px-6 sm:py-4 bg-gradient-to-b from-black/80 to-transparent flex items-center justify-between z-10 shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2">
          <span className="font-bold text-sm text-white">
            {isVideo ? 'Preview Video' : 'Preview Photo'}
          </span>
          {file.size ? (
            <span className="text-xs text-white/60 tabular-nums">
              ({formatFileSize(file.size)})
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="p-2 rounded-xl bg-slate-800/80 hover:bg-rose-500/20 text-slate-300 hover:text-rose-400 transition-colors cursor-pointer"
          aria-label="Cancel preview"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <div
        className="flex-grow flex items-center justify-center p-3 sm:p-6 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative max-h-[78vh] max-w-[92vw] overflow-hidden rounded-2xl shadow-2xl border border-white/10">
          {isVideo ? (
            <video
              src={previewUrl}
              controls
              playsInline
              preload="metadata"
              className="max-h-[78vh] max-w-[92vw] object-contain rounded-2xl bg-black"
            />
          ) : (
            <img
              src={previewUrl}
              alt="Selected preview"
              className="max-h-[78vh] max-w-[92vw] object-contain rounded-2xl"
            />
          )}
        </div>
      </div>

      <div
        className="px-4 py-4 sm:px-6 sm:py-6 bg-gradient-to-t from-black/90 to-transparent flex items-center justify-center gap-4 z-10 shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onCancel}
          className="px-5 py-2.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs sm:text-sm transition-all cursor-pointer border border-white/10"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onSend(file)}
          className="px-6 py-2.5 rounded-full bg-gradient-to-r from-pink-500 to-indigo-600 hover:from-pink-600 hover:to-indigo-700 text-white font-bold text-xs sm:text-sm flex items-center gap-2 shadow-lg shadow-pink-500/25 transition-all cursor-pointer"
        >
          <span>{isVideo ? 'Send Video' : 'Send Photo'}</span>
          <Send className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};

export default MediaPreviewModal;

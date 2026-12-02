import React, { useState, useRef, useEffect, useCallback } from 'react';
import { X, Camera, RefreshCw, Send, FlipHorizontal, AlertCircle } from 'lucide-react';
import { markBusy } from '../utils/busyTracker';
import {
  createCaptureGestureMachine,
  detectSupportedVideoMimeType,
  isVideoFile,
  MAX_RECORDING_MS,
} from '../utils/cameraGesture';

const RING_RADIUS = 38;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const formatElapsed = (ms) => {
  const secs = Math.min(60, Math.floor(Math.max(0, ms) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
};

export const CameraCaptureModal = ({ isOpen, onClose, onCapture, onCaptureVideo }) => {
  const [stream, setStream] = useState(null);
  const [capturedBlob, setCapturedBlob] = useState(null);
  const [capturedKind, setCapturedKind] = useState(null); // 'photo' | 'video'
  const [capturedMime, setCapturedMime] = useState('image/jpeg');
  const [capturedPreviewUrl, setCapturedPreviewUrl] = useState(null);
  const [facingMode, setFacingMode] = useState('environment');
  const [hasMultipleCameras, setHasMultipleCameras] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);
  const [isLoadingCamera, setIsLoadingCamera] = useState(false);
  const [isRecording, setIsRecording] = useState(false);

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const audioStreamRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const recordedChunksRef = useRef([]);
  const recordedBytesRef = useRef(0);
  const recordingBusyClearRef = useRef(null);
  const rafIdRef = useRef(null);
  const maxTimerRef = useRef(null);
  const recordStartTimeRef = useRef(0);
  const progressCircleRef = useRef(null);
  const timerTextRef = useRef(null);
  const fallbackInputRef = useRef(null);
  const gestureRef = useRef(null);
  const isMountedRef = useRef(true);
  const discardOnStopRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const stopRafAndTimers = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (maxTimerRef.current !== null) {
      clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
  }, []);

  const stopAudioTrack = useCallback(() => {
    if (audioStreamRef.current) {
      try {
        audioStreamRef.current.getTracks().forEach((t) => t.stop());
      } catch (_) {}
      audioStreamRef.current = null;
    }
  }, []);

  const stopTracks = useCallback(() => {
    stopRafAndTimers();
    if (recordingBusyClearRef.current) {
      recordingBusyClearRef.current();
      recordingBusyClearRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        discardOnStopRef.current = true;
        mediaRecorderRef.current.stop();
      } catch (_) {}
    }
    mediaRecorderRef.current = null;
    stopAudioTrack();

    if (streamRef.current) {
      try {
        streamRef.current.getTracks().forEach((track) => track.stop());
      } catch (_) {}
      streamRef.current = null;
    }
    setStream(null);
    setIsRecording(false);
  }, [stopAudioTrack, stopRafAndTimers]);

  // Check if device has multiple video cameras
  useEffect(() => {
    if (!isOpen) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    navigator.mediaDevices
      .enumerateDevices()
      .then((devices) => {
        const videoDevices = devices.filter((d) => d.kind === 'videoinput');
        setHasMultipleCameras(videoDevices.length > 1);
      })
      .catch(() => {});
  }, [isOpen]);

  // Start camera stream (video only initially; mic requested only when recording starts)
  const startCamera = useCallback(
    async (mode = facingMode) => {
      stopTracks();
      setErrorMsg(null);
      setIsLoadingCamera(true);
      gestureRef.current?.reset();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setErrorMsg('Camera access is not supported by your browser.');
        setIsLoadingCamera(false);
        return;
      }

      try {
        const constraints = {
          audio: false,
          video: {
            facingMode: { ideal: mode },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
        };
        const mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
        if (!isMountedRef.current) {
          mediaStream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = mediaStream;
        setStream(mediaStream);
        if (videoRef.current) {
          videoRef.current.srcObject = mediaStream;
          videoRef.current.play().catch(() => {});
        }
      } catch (err) {
        try {
          const basicStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
          if (!isMountedRef.current) {
            basicStream.getTracks().forEach((t) => t.stop());
            return;
          }
          streamRef.current = basicStream;
          setStream(basicStream);
          if (videoRef.current) {
            videoRef.current.srcObject = basicStream;
            videoRef.current.play().catch(() => {});
          }
        } catch (fallbackErr) {
          let msg = 'Could not access camera.';
          if (fallbackErr.name === 'NotAllowedError' || fallbackErr.name === 'PermissionDeniedError') {
            msg = 'Camera permission was denied. Please allow camera access in your browser settings.';
          } else if (fallbackErr.name === 'NotFoundError' || fallbackErr.name === 'DevicesNotFoundError') {
            msg = 'No camera found on this device.';
          } else if (fallbackErr.name === 'NotReadableError' || fallbackErr.name === 'TrackStartError') {
            msg = 'Camera is already in use by another application.';
          }
          setErrorMsg(msg);
        }
      } finally {
        setIsLoadingCamera(false);
      }
    },
    [facingMode, stopTracks]
  );

  const revokePreviewUrl = useCallback((url) => {
    if (url && url.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {}
    }
  }, []);

  // Capture photo on single tap
  const handleCapturePhoto = useCallback(() => {
    const video = videoRef.current;
    if (!video || !streamRef.current) return;

    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth || 1280;
      canvas.height = video.videoHeight || 720;
      const ctx = canvas.getContext('2d');

      if (facingMode === 'user') {
        ctx.translate(canvas.width, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      canvas.toBlob(
        (blob) => {
          if (!blob) {
            setErrorMsg('Failed to process captured image.');
            return;
          }
          stopTracks();
          setCapturedBlob(blob);
          setCapturedKind('photo');
          setCapturedMime('image/jpeg');
          const url = URL.createObjectURL(blob);
          setCapturedPreviewUrl(url);
        },
        'image/jpeg',
        0.92
      );
    } catch (_) {
      setErrorMsg('Error capturing photo. Please try again.');
    }
  }, [facingMode, stopTracks]);

  // Update SVG ring & elapsed timer via DOM refs (no per-frame React state updates)
  const startProgressLoop = useCallback(() => {
    const tick = () => {
      const elapsed = Date.now() - recordStartTimeRef.current;
      const fraction = Math.min(1, elapsed / MAX_RECORDING_MS);
      if (progressCircleRef.current) {
        progressCircleRef.current.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - fraction));
      }
      if (timerTextRef.current) {
        timerTextRef.current.textContent = `${formatElapsed(elapsed)} / 1:00`;
      }
      if (fraction < 1 && mediaRecorderRef.current?.state === 'recording') {
        rafIdRef.current = requestAnimationFrame(tick);
      }
    };
    rafIdRef.current = requestAnimationFrame(tick);
  }, []);

  // Start video recording on press-and-hold
  const handleStartRecording = useCallback(async () => {
    if (!streamRef.current || typeof MediaRecorder === 'undefined') {
      // Fallback to native video capture if MediaRecorder is unavailable
      gestureRef.current?.reset();
      fallbackInputRef.current?.click();
      return;
    }

    discardOnStopRef.current = false;
    recordedChunksRef.current = [];
    recordedBytesRef.current = 0;
    recordingBusyClearRef.current = markBusy();

    // Request microphone permission only when recording video; fall back to video-only if denied
    let combinedTracks = [...streamRef.current.getVideoTracks()];
    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        if (gestureRef.current?.getState() !== 'recording') {
          audioStream.getTracks().forEach((t) => t.stop());
          if (recordingBusyClearRef.current) {
            recordingBusyClearRef.current();
            recordingBusyClearRef.current = null;
          }
          return;
        }
        audioStreamRef.current = audioStream;
        combinedTracks = [...combinedTracks, ...audioStream.getAudioTracks()];
      } catch (_) {
        // Proceed with video-only if mic permission is denied or unavailable
      }
    }

    const recordStream = new MediaStream(combinedTracks);
    const mimeType = detectSupportedVideoMimeType();
    let recorder;
    try {
      recorder = mimeType
        ? new MediaRecorder(recordStream, { mimeType })
        : new MediaRecorder(recordStream);
    } catch (_) {
      recorder = new MediaRecorder(recordStream);
    }

    const resolvedMime = recorder.mimeType || mimeType || 'video/webm';
    mediaRecorderRef.current = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        recordedChunksRef.current.push(ev.data);
        recordedBytesRef.current += ev.data.size;
        // Enforce 50 MB limit on in-app camera recordings
        if (recordedBytesRef.current >= 50 * 1024 * 1024) {
          gestureRef.current?.forceStopRecording();
        }
      }
    };

    recorder.onstop = () => {
      stopRafAndTimers();
      stopAudioTrack();
      if (recordingBusyClearRef.current) {
        recordingBusyClearRef.current();
        recordingBusyClearRef.current = null;
      }

      const chunks = recordedChunksRef.current;
      recordedChunksRef.current = [];
      const shouldDiscard = discardOnStopRef.current;
      discardOnStopRef.current = false;

      if (!isMountedRef.current || shouldDiscard || chunks.length === 0) {
        setIsRecording(false);
        return;
      }

      const baseMime = resolvedMime.split(';')[0].trim().toLowerCase() || 'video/webm';
      const blob = new Blob(chunks, { type: baseMime });
      stopTracks();
      setCapturedBlob(blob);
      setCapturedKind('video');
      setCapturedMime(baseMime);
      const url = URL.createObjectURL(blob);
      setCapturedPreviewUrl(url);
    };

    recordStartTimeRef.current = Date.now();
    setIsRecording(true);
    recorder.start(250);
    startProgressLoop();

    maxTimerRef.current = setTimeout(() => {
      gestureRef.current?.forceStopRecording();
    }, MAX_RECORDING_MS);
  }, [startProgressLoop, stopAudioTrack, stopRafAndTimers, stopTracks]);

  const handleStopRecording = useCallback(({ cancelled = false } = {}) => {
    stopRafAndTimers();
    if (cancelled) {
      discardOnStopRef.current = true;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch (_) {}
    } else {
      stopAudioTrack();
      setIsRecording(false);
      if (recordingBusyClearRef.current) {
        recordingBusyClearRef.current();
        recordingBusyClearRef.current = null;
      }
    }
  }, [stopAudioTrack, stopRafAndTimers]);

  // Initialize gesture state machine
  useEffect(() => {
    gestureRef.current = createCaptureGestureMachine({
      onCapturePhoto: handleCapturePhoto,
      onStartRecording: handleStartRecording,
      onStopRecording: handleStopRecording,
    });
  }, [handleCapturePhoto, handleStartRecording, handleStopRecording]);

  // Handle open / close lifecycle and backgrounding
  useEffect(() => {
    if (isOpen) {
      setCapturedBlob(null);
      setCapturedKind(null);
      setCapturedPreviewUrl((prev) => {
        revokePreviewUrl(prev);
        return null;
      });
      startCamera();
    } else {
      gestureRef.current?.cancel({ discard: true });
      stopTracks();
      setCapturedPreviewUrl((prev) => {
        revokePreviewUrl(prev);
        return null;
      });
      setCapturedBlob(null);
      setCapturedKind(null);
      setErrorMsg(null);
    }

    const handleVisibilityOrBlur = () => {
      if (document.visibilityState === 'hidden') {
        gestureRef.current?.cancel({ discard: false });
        stopTracks();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityOrBlur);
    window.addEventListener('pagehide', handleVisibilityOrBlur);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityOrBlur);
      window.removeEventListener('pagehide', handleVisibilityOrBlur);
      gestureRef.current?.cancel({ discard: true });
      stopTracks();
    };
  }, [isOpen]);

  const toggleCamera = () => {
    if (isRecording) return;
    const nextMode = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextMode);
    startCamera(nextMode);
  };

  const handleRetake = () => {
    revokePreviewUrl(capturedPreviewUrl);
    setCapturedPreviewUrl(null);
    setCapturedBlob(null);
    setCapturedKind(null);
    gestureRef.current?.reset();
    startCamera();
  };

  const handleSendCaptured = () => {
    if (!capturedBlob) return;
    stopTracks();
    if (capturedKind === 'video') {
      const ext = capturedMime.includes('mp4') ? 'mp4' : 'webm';
      const file = new File([capturedBlob], `video_${Date.now()}.${ext}`, { type: capturedMime });
      if (onCaptureVideo) {
        onCaptureVideo(file);
      } else {
        onCapture(file);
      }
    } else {
      const file = new File([capturedBlob], `photo_${Date.now()}.jpg`, { type: 'image/jpeg' });
      onCapture(file);
    }
    onClose();
  };

  const handleFallbackFileSelect = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    stopTracks();
    if (isVideoFile(file) && onCaptureVideo) {
      onCaptureVideo(file);
    } else {
      onCapture(file);
    }
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/95 backdrop-blur-md flex flex-col justify-between select-none animate-in fade-in duration-150"
      onClick={onClose}
    >
      <input
        ref={fallbackInputRef}
        type="file"
        accept="image/*,video/*"
        capture="environment"
        onChange={handleFallbackFileSelect}
        className="hidden"
      />

      {/* Top Controls Bar */}
      <div
        className="px-4 py-3 sm:px-6 sm:py-4 bg-gradient-to-b from-black/80 to-transparent flex items-center justify-between z-10 shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5">
          <Camera className="w-5 h-5 text-pink-400" />
          <span className="font-bold text-sm text-white">
            {capturedKind === 'video'
              ? 'Review Video'
              : capturedKind === 'photo'
              ? 'Review Photo'
              : isRecording
              ? 'Recording'
              : 'Camera'}
          </span>
          {isRecording && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-rose-500/20 border border-rose-500/40 text-rose-300 text-xs font-mono tabular-nums">
              <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
              <span ref={timerTextRef}>0:00 / 1:00</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {!capturedBlob && !isRecording && hasMultipleCameras && (
            <button
              type="button"
              onClick={toggleCamera}
              className="p-2 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
              title="Switch camera"
              aria-label="Switch camera"
            >
              <FlipHorizontal className="w-5 h-5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl bg-slate-800/80 hover:bg-rose-500/20 text-slate-300 hover:text-rose-400 transition-colors cursor-pointer ml-1"
            title="Close camera"
            aria-label="Close camera"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Main Viewport */}
      <div
        className="flex-grow flex items-center justify-center p-2 sm:p-6 overflow-hidden relative cursor-default"
        onClick={(e) => e.stopPropagation()}
      >
        {errorMsg ? (
          <div className="max-w-md p-6 rounded-2xl bg-slate-900/90 border border-slate-800 text-center flex flex-col items-center gap-3">
            <AlertCircle className="w-10 h-10 text-rose-400" />
            <h3 className="font-bold text-white text-base">Camera Unavailable</h3>
            <p className="text-xs text-slate-400 leading-relaxed">{errorMsg}</p>
            <div className="flex items-center gap-3 mt-2">
              <button
                type="button"
                onClick={() => fallbackInputRef.current?.click()}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-pink-500 to-indigo-600 text-white font-semibold text-xs flex items-center gap-2 shadow-lg hover:opacity-90 transition-opacity cursor-pointer"
              >
                <Camera className="w-4 h-4" />
                <span>Use Device Camera</span>
              </button>
              <button
                type="button"
                onClick={() => startCamera()}
                className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium text-xs transition-colors cursor-pointer"
              >
                Retry
              </button>
            </div>
          </div>
        ) : capturedPreviewUrl ? (
          <div className="relative max-h-[80vh] max-w-[92vw] overflow-hidden rounded-2xl shadow-2xl border border-white/10">
            {capturedKind === 'video' ? (
              <video
                src={capturedPreviewUrl}
                controls
                playsInline
                preload="metadata"
                className="max-h-[80vh] max-w-[92vw] object-contain rounded-2xl bg-black"
              />
            ) : (
              <img
                src={capturedPreviewUrl}
                alt="Captured preview"
                className="max-h-[80vh] max-w-[92vw] object-contain rounded-2xl"
              />
            )}
          </div>
        ) : (
          <div className="relative w-full max-w-xl h-full max-h-[75vh] flex items-center justify-center bg-black rounded-2xl overflow-hidden shadow-2xl border border-white/10">
            {isLoadingCamera && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950/80 z-10">
                <RefreshCw className="w-8 h-8 text-pink-400 animate-spin" />
                <span className="text-xs text-slate-400">Starting camera...</span>
              </div>
            )}
            <video
              ref={videoRef}
              playsInline
              autoPlay
              muted
              className={`w-full h-full object-cover rounded-2xl ${
                facingMode === 'user' ? '-scale-x-100' : ''
              }`}
            />
          </div>
        )}
      </div>

      {/* Bottom Controls Bar */}
      <div
        className="px-4 py-4 sm:px-6 sm:py-6 bg-gradient-to-t from-black/90 to-transparent flex flex-col items-center justify-center gap-3 z-10 shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        {capturedBlob ? (
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={handleRetake}
              className="px-5 py-2.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs sm:text-sm flex items-center gap-2 shadow-md transition-all cursor-pointer border border-white/10"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Retake</span>
            </button>
            <button
              type="button"
              onClick={handleSendCaptured}
              className="px-6 py-2.5 rounded-full bg-gradient-to-r from-pink-500 to-indigo-600 hover:from-pink-600 hover:to-indigo-700 text-white font-bold text-xs sm:text-sm flex items-center gap-2 shadow-lg shadow-pink-500/25 transition-all cursor-pointer"
            >
              <span>{capturedKind === 'video' ? 'Send Video' : 'Send Photo'}</span>
              <Send className="w-4 h-4" />
            </button>
          </div>
        ) : !errorMsg ? (
          <>
            {!isRecording && (
              <span className="text-[11px] font-medium text-white/65 tracking-wide">
                Tap for photo • Hold for video
              </span>
            )}
            <div className="flex items-center gap-8">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs text-slate-400 hover:text-white transition-colors cursor-pointer"
              >
                Cancel
              </button>

              {/* Unified Tap/Hold Capture Button with SVG Progress Ring */}
              <button
                type="button"
                disabled={isLoadingCamera || !stream}
                onPointerDown={(e) => {
                  if (isLoadingCamera || !stream) return;
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                  gestureRef.current?.pointerDown(e.pointerId);
                }}
                onPointerUp={(e) => {
                  gestureRef.current?.pointerUp(e.pointerId);
                }}
                onPointerCancel={() => {
                  gestureRef.current?.cancel({ discard: true });
                }}
                onContextMenu={(e) => e.preventDefault()}
                className={`relative w-20 h-20 rounded-full flex items-center justify-center touch-none select-none cursor-pointer disabled:opacity-50 transition-transform ${
                  isRecording ? 'scale-110' : 'hover:scale-105 active:scale-95'
                }`}
                title="Tap for photo, hold for video"
                aria-label="Tap for photo, hold for video"
              >
                <svg className="absolute inset-0 w-full h-full -rotate-90 pointer-events-none" viewBox="0 0 84 84">
                  <circle
                    cx="42"
                    cy="42"
                    r={RING_RADIUS}
                    fill="none"
                    stroke="rgba(255,255,255,0.28)"
                    strokeWidth="4"
                  />
                  {isRecording && (
                    <circle
                      ref={progressCircleRef}
                      cx="42"
                      cy="42"
                      r={RING_RADIUS}
                      fill="none"
                      stroke="#F43F5E"
                      strokeWidth="4.5"
                      strokeLinecap="round"
                      strokeDasharray={RING_CIRCUMFERENCE}
                      strokeDashoffset={RING_CIRCUMFERENCE}
                    />
                  )}
                </svg>
                <div
                  className={`transition-all duration-150 ${
                    isRecording
                      ? 'w-7 h-7 rounded-md bg-rose-500 shadow-lg shadow-rose-500/40'
                      : 'w-14 h-14 rounded-full bg-white shadow-inner'
                  }`}
                />
              </button>

              {hasMultipleCameras && !isRecording ? (
                <button
                  type="button"
                  onClick={toggleCamera}
                  className="p-3 rounded-full bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
                  title="Switch camera"
                  aria-label="Switch camera"
                >
                  <FlipHorizontal className="w-5 h-5" />
                </button>
              ) : (
                <div className="w-11" />
              )}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
};

export default CameraCaptureModal;

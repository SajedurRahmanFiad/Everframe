import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import Hls from 'hls.js';
import {
  Loader2,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { computeDriftCorrection } from '../../shared/syncEngine';
import { formatTimecode } from '../../shared/format';
import {
  ALLOWED_PLAYBACK_RATES,
  type MovieRecord,
  type StreamFormat,
} from '../../shared/types';

export interface VideoPlayerHandle {
  applyRemoteState: (params: {
    status: 'playing' | 'paused';
    position: number;
    playbackRate?: number;
    hardSeek?: boolean;
  }) => void;
  applyDriftCorrection: (
    expectedPosition: number,
    status: 'playing' | 'paused',
    playbackRate?: number
  ) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  isBuffering: () => boolean;
}

interface VideoPlayerProps {
  movie: MovieRecord;
  initialPosition: number;
  initialStatus: 'playing' | 'paused';
  initialPlaybackRate?: number;
  partnerInRoom: boolean;
  partnerName: string;
  waitingForPartnerBuffer: boolean;
  waitingBannerText: string | null;
  fullscreenOverlayNode?: ReactNode;
  onFullscreenChange?: (isFullscreen: boolean) => void;
  onUserPlay: (position: number) => void;
  onUserPause: (position: number) => void;
  onUserSeek: (position: number) => void;
  onUserRateChange: (rate: number) => void;
  onUserEnded?: (position: number) => void;
  onBlockedPlay?: () => void;
  onBufferingChange: (buffering: boolean, position: number) => void;
  onPositionSample?: (position: number) => void;
}

const SPEED_OPTIONS = ALLOWED_PLAYBACK_RATES;

export const VideoPlayer = forwardRef<VideoPlayerHandle, VideoPlayerProps>(function VideoPlayer(
  {
    movie,
    initialPosition,
    initialStatus,
    initialPlaybackRate = 1,
    partnerInRoom,
    partnerName,
    waitingForPartnerBuffer,
    waitingBannerText,
    fullscreenOverlayNode,
    onFullscreenChange,
    onUserPlay,
    onUserPause,
    onUserSeek,
    onUserRateChange,
    onUserEnded,
    onBlockedPlay,
    onBufferingChange,
    onPositionSample,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const isRemoteRef = useRef(false);
  const hasAppliedInitialRef = useRef(false);
  const partnerInRoomRef = useRef(partnerInRoom);
  const durationRef = useRef(movie.duration || 0);
  const endedRef = useRef(false);
  const lastSeekEmitRef = useRef(0);
  const pendingStateRef = useRef<{ status: 'playing' | 'paused'; position: number } | null>({
    status: initialStatus,
    position: initialPosition,
  });
  const baseRateRef = useRef(initialPlaybackRate);
  const localBufferingRef = useRef(false);

  const [streamFormat, setStreamFormat] = useState<StreamFormat>('mp4');
  const [playing, setPlaying] = useState(initialStatus === 'playing' && partnerInRoom);
  const [ended, setEnded] = useState(false);
  const [currentTime, setCurrentTime] = useState(initialPosition);
  const [duration, setDuration] = useState(movie.duration || 0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(initialPlaybackRate);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [pipSupported, setPipSupported] = useState(false);
  const [hoverTime, setHoverTime] = useState<{ xPct: number; time: number } | null>(null);

  useEffect(() => {
    partnerInRoomRef.current = partnerInRoom;
  }, [partnerInRoom]);

  useEffect(() => {
    durationRef.current = duration;
  }, [duration]);

  useEffect(() => {
    setPipSupported(
      typeof document !== 'undefined' && 'pictureInPictureEnabled' in document && document.pictureInPictureEnabled
    );
  }, []);

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
    }
    hideTimerRef.current = window.setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused) {
        setControlsVisible(false);
      }
    }, 2800);
  }, []);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    };
  }, []);

  const safePlayVideo = useCallback(async (video: HTMLVideoElement) => {
    if (!partnerInRoomRef.current) {
      video.pause();
      setPlaying(false);
      return;
    }
    try {
      await video.play();
      setAutoplayBlocked(false);
    } catch {
      setAutoplayBlocked(true);
      setPlaying(false);
    }
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    setMediaError(null);
    hasAppliedInitialRef.current = false;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const resumeTime = video.currentTime > 0 ? video.currentTime : pendingStateRef.current?.position ?? initialPosition;
    const mp4Url = `/api/stream/${encodeURIComponent(movie.id)}`;
    const hlsUrl = `/api/hls/${encodeURIComponent(movie.id)}/playlist.m3u8`;

    const applyPositionOnReady = () => {
      if (resumeTime > 0 && Number.isFinite(resumeTime)) {
        try {
          video.currentTime = resumeTime;
        } catch {
          // Wait for seekable range
        }
      }
    };

    if (streamFormat === 'hls' && movie.hasHls) {
      if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          maxBufferLength: 30,
          xhrSetup: (xhr) => {
            xhr.withCredentials = true;
          },
        });
        hlsRef.current = hls;
        hls.loadSource(hlsUrl);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, applyPositionOnReady);
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              hls.startLoad();
            } else {
              hls.destroy();
              hlsRef.current = null;
              setStreamFormat('mp4');
              setMediaError('HLS stream hit a snag. Switched back to direct MP4.');
            }
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = hlsUrl;
        video.addEventListener('loadedmetadata', applyPositionOnReady, { once: true });
      } else {
        setStreamFormat('mp4');
      }
    } else {
      video.src = mp4Url;
      video.load();
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [movie.id, movie.hasHls, streamFormat]);

  useImperativeHandle(
    ref,
    () => ({
      applyRemoteState: ({ status, position, playbackRate: remoteRate, hardSeek }) => {
        const video = videoRef.current;
        const dur = video?.duration && Number.isFinite(video.duration) ? video.duration : durationRef.current;
        const clampedPos = Math.max(0, dur > 0 ? Math.min(dur, position) : position);
        const atEnd = dur > 0 && clampedPos >= dur - 0.25;

        if (typeof remoteRate === 'number' && Number.isFinite(remoteRate) && remoteRate > 0) {
          baseRateRef.current = remoteRate;
          setPlaybackRate(remoteRate);
          if (video) video.playbackRate = remoteRate;
        }

        const effectiveStatus = atEnd && status === 'paused' ? 'paused' : status;
        pendingStateRef.current = { status: effectiveStatus, position: clampedPos };

        if (!video) return;

        isRemoteRef.current = true;
        try {
          if (video.readyState >= 1) {
            const diff = Math.abs(video.currentTime - clampedPos);
            if ((hardSeek && diff > 0.05) || diff > 1.5) {
              video.currentTime = clampedPos;
              setCurrentTime(clampedPos);
            }
          } else {
            setCurrentTime(clampedPos);
          }

          if (atEnd && effectiveStatus === 'paused') {
            endedRef.current = true;
            setEnded(true);
            localBufferingRef.current = false;
            setBuffering(false);
            setAutoplayBlocked(false);
            video.pause();
            setPlaying(false);
            setControlsVisible(true);
          } else if (effectiveStatus === 'playing') {
            endedRef.current = false;
            setEnded(false);
            if (partnerInRoomRef.current) {
              setPlaying(true);
              void safePlayVideo(video);
            } else {
              video.pause();
              setPlaying(false);
              setControlsVisible(true);
            }
          } else {
            if (!atEnd) {
              endedRef.current = false;
              setEnded(false);
            }
            video.pause();
            setPlaying(false);
            setControlsVisible(true);
          }
          video.playbackRate = baseRateRef.current;
        } finally {
          window.setTimeout(() => {
            isRemoteRef.current = false;
          }, 120);
        }
      },
      applyDriftCorrection: (expectedPosition, status, remoteRate) => {
        const video = videoRef.current;
        if (typeof remoteRate === 'number' && Number.isFinite(remoteRate) && remoteRate > 0) {
          if (baseRateRef.current !== remoteRate) {
            baseRateRef.current = remoteRate;
            setPlaybackRate(remoteRate);
          }
        }
        if (!video || video.readyState < 2 || localBufferingRef.current) return;

        const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : durationRef.current;
        const atEnd = dur > 0 && expectedPosition >= dur - 0.25;
        pendingStateRef.current = { status, position: expectedPosition };

        if (status === 'paused' || !partnerInRoomRef.current) {
          if (!video.paused) {
            isRemoteRef.current = true;
            video.pause();
            setPlaying(false);
            setControlsVisible(true);
            window.setTimeout(() => {
              isRemoteRef.current = false;
            }, 100);
          }
          if (atEnd) {
            endedRef.current = true;
            setEnded(true);
            setBuffering(false);
            localBufferingRef.current = false;
            setAutoplayBlocked(false);
            if (Math.abs(video.currentTime - dur) > 0.25) {
              video.currentTime = dur;
              setCurrentTime(dur);
            }
            return;
          }
          if (Math.abs(video.currentTime - expectedPosition) > 1.5) {
            video.currentTime = Math.max(0, expectedPosition);
            setCurrentTime(Math.max(0, expectedPosition));
          }
          if (video.playbackRate !== baseRateRef.current) {
            video.playbackRate = baseRateRef.current;
          }
          return;
        }

        // Never auto-restart playback when at EOF
        if (video.ended || endedRef.current || atEnd) {
          return;
        }

        if (video.paused) {
          isRemoteRef.current = true;
          void safePlayVideo(video).finally(() => {
            window.setTimeout(() => {
              isRemoteRef.current = false;
            }, 120);
          });
        }

        const correction = computeDriftCorrection(
          video.currentTime,
          expectedPosition,
          baseRateRef.current
        );

        if (correction.action === 'seek') {
          isRemoteRef.current = true;
          video.currentTime = correction.targetPosition;
          video.playbackRate = baseRateRef.current;
          window.setTimeout(() => {
            isRemoteRef.current = false;
          }, 120);
        } else if (correction.action === 'rate') {
          video.playbackRate = correction.playbackRate;
        } else if (video.playbackRate !== baseRateRef.current) {
          video.playbackRate = baseRateRef.current;
        }
      },
      getCurrentTime: () => videoRef.current?.currentTime ?? 0,
      getDuration: () => videoRef.current?.duration ?? durationRef.current,
      isBuffering: () => localBufferingRef.current,
    }),
    [safePlayVideo]
  );

  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsFullscreen(active);
      onFullscreenChange?.(active);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, [onFullscreenChange]);

  const togglePlayPause = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    revealControls();

    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : durationRef.current;
    const isAtEnd = video.ended || endedRef.current || (dur > 0 && video.currentTime >= dur - 0.25);

    if (video.paused || isAtEnd) {
      if (!partnerInRoomRef.current) {
        onBlockedPlay?.();
        return;
      }
      setAutoplayBlocked(false);
      let startPos = video.currentTime;
      if (isAtEnd) {
        startPos = 0;
        video.currentTime = 0;
        setCurrentTime(0);
        endedRef.current = false;
        setEnded(false);
      }
      pendingStateRef.current = { status: 'playing', position: startPos };
      void safePlayVideo(video);
      onUserPlay(startPos);
    } else {
      pendingStateRef.current = { status: 'paused', position: video.currentTime };
      video.pause();
      onUserPause(video.currentTime);
    }
  }, [onBlockedPlay, onUserPlay, onUserPause, revealControls, safePlayVideo]);

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      const video = videoRef.current;
      if (!video) return;
      revealControls();
      const max = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : durationRef.current;
      const next = Math.max(0, max > 0 ? Math.min(max, video.currentTime + deltaSeconds) : video.currentTime + deltaSeconds);
      video.currentTime = next;
      setCurrentTime(next);
      if (max > 0 && next < max - 0.25) {
        endedRef.current = false;
        setEnded(false);
      }
      if (pendingStateRef.current) {
        pendingStateRef.current = { ...pendingStateRef.current, position: next };
      }
      lastSeekEmitRef.current = Date.now();
      onUserSeek(next);
    },
    [onUserSeek, revealControls]
  );

  const handleSeekInput = useCallback(
    (value: number, forceEmit = false) => {
      const video = videoRef.current;
      if (!video) return;
      revealControls();
      const max = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : durationRef.current;
      const clamped = Math.max(0, max > 0 ? Math.min(max, value) : value);
      video.currentTime = clamped;
      setCurrentTime(clamped);
      if (max > 0 && clamped < max - 0.25) {
        endedRef.current = false;
        setEnded(false);
      }
      if (pendingStateRef.current) {
        pendingStateRef.current = { ...pendingStateRef.current, position: clamped };
      }
      const now = Date.now();
      if (forceEmit || now - lastSeekEmitRef.current >= 80) {
        lastSeekEmitRef.current = now;
        onUserSeek(clamped);
      }
    },
    [onUserSeek, revealControls]
  );

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !video.muted;
    video.muted = nextMuted;
    setMuted(nextMuted);
    if (!nextMuted && video.volume === 0) {
      video.volume = 0.7;
      setVolume(0.7);
    }
  }, []);

  const changeVolume = useCallback((nextVolume: number) => {
    const video = videoRef.current;
    if (!video) return;
    const clamped = Math.min(1, Math.max(0, nextVolume));
    video.volume = clamped;
    video.muted = clamped === 0;
    setVolume(clamped);
    setMuted(clamped === 0);
  }, []);

  const changeSpeed = useCallback(
    (rate: number) => {
      const video = videoRef.current;
      baseRateRef.current = rate;
      setPlaybackRate(rate);
      if (video) video.playbackRate = rate;
      onUserRateChange(rate);
    },
    [onUserRateChange]
  );

  const toggleFullscreen = useCallback(async () => {
    const container = containerRef.current;
    if (!container) return;
    if (!document.fullscreenElement) {
      await container.requestFullscreen?.();
    } else {
      await document.exitFullscreen?.();
    }
  }, []);

  const togglePiP = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await video.requestPictureInPicture();
      }
    } catch {
      // PiP declined or unsupported
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.code === 'Space' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        togglePlayPause();
      } else if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
        e.preventDefault();
        seekBy(-10);
      } else if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') {
        e.preventDefault();
        seekBy(10);
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        toggleMute();
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        changeVolume(volume + 0.1);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        changeVolume(volume - 0.1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [changeVolume, seekBy, toggleFullscreen, toggleMute, togglePlayPause, volume]);

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;

  return (
    <div
      ref={containerRef}
      data-testid="cinema-player"
      className="group relative aspect-video w-full overflow-hidden bg-black select-none"
      onMouseMove={revealControls}
      onMouseLeave={() => {
        if (playing) setControlsVisible(false);
      }}
      onTouchStart={revealControls}
    >
      <video
        ref={videoRef}
        className="h-full w-full bg-black object-contain"
        playsInline
        preload="metadata"
        crossOrigin="use-credentials"
        onClick={togglePlayPause}
        onDoubleClick={() => void toggleFullscreen()}
        onLoadedMetadata={(e) => {
          const video = e.currentTarget;
          if (Number.isFinite(video.duration) && video.duration > 0) {
            setDuration(video.duration);
            durationRef.current = video.duration;
          }
          video.playbackRate = baseRateRef.current;
          if (!hasAppliedInitialRef.current && pendingStateRef.current) {
            hasAppliedInitialRef.current = true;
            const targetPos = pendingStateRef.current.position;
            if (targetPos > 0.25) {
              const clamped = Math.min(video.duration || targetPos, targetPos);
              video.currentTime = clamped;
              setCurrentTime(clamped);
              if (video.duration > 0 && clamped >= video.duration - 0.25) {
                endedRef.current = true;
                setEnded(true);
              }
            }
          }
        }}
        onCanPlay={(e) => {
          const video = e.currentTarget;
          if (localBufferingRef.current) {
            localBufferingRef.current = false;
            setBuffering(false);
            onBufferingChange(false, video.currentTime);
          }
          const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : durationRef.current;
          const atEnd = video.ended || endedRef.current || (dur > 0 && video.currentTime >= dur - 0.25);
          if (
            pendingStateRef.current?.status === 'playing' &&
            video.paused &&
            !atEnd &&
            partnerInRoomRef.current
          ) {
            isRemoteRef.current = true;
            void safePlayVideo(video).finally(() => {
              window.setTimeout(() => {
                isRemoteRef.current = false;
              }, 120);
            });
          }
        }}
        onWaiting={(e) => {
          const video = e.currentTarget;
          const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : durationRef.current;
          // Never report buffering when at the end of the video
          if (video.ended || endedRef.current || (dur > 0 && video.currentTime >= dur - 0.25)) {
            return;
          }
          localBufferingRef.current = true;
          setBuffering(true);
          onBufferingChange(true, video.currentTime);
        }}
        onPlaying={(e) => {
          endedRef.current = false;
          setEnded(false);
          setPlaying(true);
          setAutoplayBlocked(false);
          if (localBufferingRef.current) {
            localBufferingRef.current = false;
            setBuffering(false);
            onBufferingChange(false, e.currentTarget.currentTime);
          }
        }}
        onPause={(e) => {
          setPlaying(false);
          setControlsVisible(true);
          if (localBufferingRef.current && e.currentTarget.ended) {
            localBufferingRef.current = false;
            setBuffering(false);
          }
        }}
        onEnded={(e) => {
          const video = e.currentTarget;
          const endPos =
            Number.isFinite(video.duration) && video.duration > 0
              ? video.duration
              : durationRef.current || video.currentTime;
          endedRef.current = true;
          setEnded(true);
          setPlaying(false);
          setAutoplayBlocked(false);
          setControlsVisible(true);
          setCurrentTime(endPos);
          pendingStateRef.current = { status: 'paused', position: endPos };
          if (localBufferingRef.current) {
            localBufferingRef.current = false;
            setBuffering(false);
            onBufferingChange(false, endPos);
          }
          if (!isRemoteRef.current) {
            onUserEnded?.(endPos);
          }
        }}
        onTimeUpdate={(e) => {
          const video = e.currentTarget;
          setCurrentTime(video.currentTime);
          onPositionSample?.(video.currentTime);
          if (video.buffered.length > 0) {
            setBufferedEnd(video.buffered.end(video.buffered.length - 1));
          }
        }}
        onError={() => {
          setMediaError('Could not play this video stream. Verify the file is valid MP4 (H.264 / AAC).');
        }}
      />

      {/* Buffering / waiting together banner (never shown once ended) */}
      {(buffering || waitingForPartnerBuffer) && !ended && !mediaError && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/45">
          <div className="flex items-center gap-2.5 rounded-lg border border-[#26262D] bg-[#0B0B0D]/90 px-4 py-2.5 text-sm text-[#F4F1EC] backdrop-blur-sm">
            <Loader2 className="h-4 w-4 animate-spin text-[#C9A26B]" aria-hidden="true" />
            <span>{waitingBannerText || 'Buffering together...'}</span>
          </div>
        </div>
      )}

      {/* Autoplay permission prompt */}
      {autoplayBlocked && !ended && partnerInRoom && !mediaError && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/60 p-4">
          <button
            type="button"
            onClick={togglePlayPause}
            className="inline-flex items-center gap-2.5 rounded-lg bg-[#C9A26B] px-6 py-3 text-sm font-medium text-[#0B0B0D] shadow-xl hover:bg-[#D8B580]"
          >
            <Play className="h-4 w-4 fill-current" aria-hidden="true" />
            <span>Tap to join playback</span>
          </button>
        </div>
      )}

      {/* Steady center Replay / Play / Waiting control (no jitter at video end) */}
      {!playing && !buffering && !waitingForPartnerBuffer && !autoplayBlocked && !mediaError && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          {!partnerInRoom ? (
            <button
              type="button"
              onClick={togglePlayPause}
              className="pointer-events-auto inline-flex items-center gap-2.5 rounded-full border border-[#26262D] bg-[#0B0B0D]/80 px-5 py-2.5 text-sm text-[#D4CFC6] backdrop-blur-sm transition-colors hover:bg-[#141418]"
            >
              <Play className="h-4 w-4 text-[#9E9990]" aria-hidden="true" />
              <span>Waiting for {partnerName} to join</span>
            </button>
          ) : ended ? (
            <button
              type="button"
              onClick={togglePlayPause}
              aria-label="Replay video"
              className="pointer-events-auto inline-flex items-center gap-2 rounded-full bg-[#C9A26B] px-5 py-3 text-sm font-medium text-[#0B0B0D] shadow-xl transition-transform hover:scale-105 hover:bg-[#D8B580]"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              <span>Replay</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={togglePlayPause}
              aria-label="Play video"
              className="pointer-events-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#C9A26B]/95 text-[#0B0B0D] shadow-xl transition-transform hover:scale-105 hover:bg-[#D8B580]"
            >
              <Play className="ml-0.5 h-6 w-6 fill-current" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* Streaming error banner */}
      {mediaError && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80 p-6 text-center">
          <div className="max-w-sm rounded-xl border border-[#B43C3C]/50 bg-[#141418] p-5">
            <p className="text-sm text-[#F2B8B8]">{mediaError}</p>
            <button
              type="button"
              onClick={() => {
                setMediaError(null);
                const video = videoRef.current;
                if (video) {
                  video.load();
                  if (partnerInRoomRef.current) {
                    void safePlayVideo(video);
                  }
                }
              }}
              className="mt-4 rounded-lg bg-[#C9A26B] px-4 py-2 text-xs font-medium text-[#0B0B0D]"
            >
              Retry playback
            </button>
          </div>
        </div>
      )}

      {/* Draggable floating live camera overlay while fullscreened on desktop */}
      {isFullscreen && fullscreenOverlayNode}

      {/* Custom fading controls overlay */}
      <div
        className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-3 pb-3 pt-10 transition-opacity duration-200 sm:px-5 sm:pb-4 ${
          controlsVisible || !playing ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        <div
          className="relative mb-2.5 flex h-6 cursor-pointer items-center sm:mb-3 sm:h-5"
          onMouseMove={(e) => {
            if (!duration) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
            setHoverTime({ xPct: ratio * 100, time: ratio * duration });
          }}
          onMouseLeave={() => setHoverTime(null)}
        >
          {hoverTime && (
            <div
              className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded bg-[#0B0B0D]/95 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-[#F4F1EC]"
              style={{ left: `${hoverTime.xPct}%` }}
            >
              {formatTimecode(hoverTime.time)}
            </div>
          )}
          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-white/25">
            <div className="absolute inset-y-0 left-0 bg-white/30" style={{ width: `${bufferedPct}%` }} />
            <div className="absolute inset-y-0 left-0 bg-[#C9A26B]" style={{ width: `${progressPct}%` }} />
          </div>
          <input
            type="range"
            min={0}
            max={duration || 1}
            step={0.1}
            value={Math.min(currentTime, duration || 1)}
            aria-label="Seek position"
            onChange={(e) => handleSeekInput(Number(e.target.value), false)}
            onPointerUp={(e) => handleSeekInput(Number(e.currentTarget.value), true)}
            onKeyUp={(e) => handleSeekInput(Number(e.currentTarget.value), true)}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
        </div>

        <div className="flex items-center justify-between gap-1 text-[#F4F1EC] sm:gap-2">
          <div className="flex items-center gap-0.5 sm:gap-2">
            <button
              type="button"
              onClick={togglePlayPause}
              aria-label={playing ? 'Pause' : ended ? 'Replay' : 'Play'}
              className={`flex h-10 w-10 items-center justify-center rounded-lg hover:bg-white/15 sm:h-9 sm:w-9 ${
                !partnerInRoom && !playing ? 'opacity-50' : ''
              }`}
            >
              {playing ? (
                <Pause className="h-5 w-5" />
              ) : ended ? (
                <RotateCcw className="h-4 w-4" />
              ) : (
                <Play className="h-5 w-5 fill-current" />
              )}
            </button>

            <button
              type="button"
              onClick={() => seekBy(-10)}
              aria-label="Rewind 10 seconds"
              className="hidden h-9 w-9 items-center justify-center rounded-lg hover:bg-white/15 sm:flex"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => seekBy(10)}
              aria-label="Forward 10 seconds"
              className="hidden h-9 w-9 items-center justify-center rounded-lg hover:bg-white/15 sm:flex"
            >
              <RotateCw className="h-4 w-4" />
            </button>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={muted ? 'Unmute' : 'Mute'}
                className="flex h-10 w-10 items-center justify-center rounded-lg hover:bg-white/15 sm:h-9 sm:w-9"
              >
                {muted || volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                aria-label="Volume"
                onChange={(e) => changeVolume(Number(e.target.value))}
                className="cinema-slider hidden w-20 sm:block"
              />
            </div>

            <span className="ml-1 font-mono text-xs tabular-nums text-[#F4F1EC]/95">
              {formatTimecode(currentTime)}
              <span className="text-[#D4CFC6]/75"> / {formatTimecode(duration)}</span>
            </span>
          </div>

          <div className="flex items-center gap-1 sm:gap-2">
            {movie.hasHls && (
              <div className="hidden items-center rounded-md bg-white/10 p-0.5 text-[11px] sm:flex">
                <button
                  type="button"
                  onClick={() => setStreamFormat('mp4')}
                  className={`rounded px-2 py-1 font-medium transition-colors ${
                    streamFormat === 'mp4' ? 'bg-[#C9A26B] text-[#0B0B0D]' : 'text-[#F4F1EC]/80 hover:text-white'
                  }`}
                >
                  MP4
                </button>
                <button
                  type="button"
                  onClick={() => setStreamFormat('hls')}
                  className={`rounded px-2 py-1 font-medium transition-colors ${
                    streamFormat === 'hls' ? 'bg-[#C9A26B] text-[#0B0B0D]' : 'text-[#F4F1EC]/80 hover:text-white'
                  }`}
                >
                  HLS
                </button>
              </div>
            )}

            <label className="sr-only" htmlFor="playback-speed-select">
              Playback speed
            </label>
            <select
              id="playback-speed-select"
              value={playbackRate}
              onChange={(e) => changeSpeed(Number(e.target.value))}
              className="rounded-md bg-white/15 px-2 py-1.5 font-mono text-xs text-[#F4F1EC] focus:outline-none focus:ring-2 focus:ring-[#C9A26B] sm:py-1"
            >
              {SPEED_OPTIONS.map((rate) => (
                <option key={rate} value={rate} className="bg-[#141418] text-[#F4F1EC]">
                  {rate}x
                </option>
              ))}
            </select>

            {pipSupported && (
              <button
                type="button"
                onClick={() => void togglePiP()}
                aria-label="Picture in picture"
                className="hidden h-9 w-9 items-center justify-center rounded-lg hover:bg-white/15 sm:flex"
              >
                <PictureInPicture2 className="h-4 w-4" />
              </button>
            )}

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
              className="flex h-10 w-10 items-center justify-center rounded-lg hover:bg-white/15 sm:h-9 sm:w-9"
            >
              {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

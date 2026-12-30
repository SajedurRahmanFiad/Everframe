import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { GripHorizontal, Mic, MicOff, Video, VideoOff } from 'lucide-react';
import { getInitials } from '../../shared/format';

interface LiveCameraPanelProps {
  mode: 'docked' | 'floating';
  userName: string;
  partnerName: string;
  cameraOn: boolean;
  micOn: boolean;
  remoteCameraOn: boolean;
  remoteMicOn: boolean;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  containedInFullscreen?: boolean;
  onToggleCamera: () => void;
  onToggleMic: () => void;
}

export function LiveCameraPanel({
  mode,
  userName,
  partnerName,
  cameraOn,
  micOn,
  remoteCameraOn,
  remoteMicOn,
  localStream,
  remoteStream,
  containedInFullscreen = false,
  onToggleCamera,
  onToggleMic,
}: LiveCameraPanelProps) {
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const floatRef = useRef<HTMLDivElement>(null);

  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    dragging: boolean;
  } | null>(null);

  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = cameraOn ? localStream : null;
    }
  }, [localStream, cameraOn]);

  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteCameraOn ? remoteStream : null;
    }
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteMicOn ? remoteStream : null;
      if (remoteMicOn && remoteStream) {
        void remoteAudioRef.current.play().catch(() => {});
      }
    }
  }, [remoteStream, remoteCameraOn, remoteMicOn]);

  const anyActive = cameraOn || micOn || remoteCameraOn || remoteMicOn;
  if (!anyActive) return null;

  const hasRemoteActive = remoteCameraOn || remoteMicOn;
  const showSelfAsMain = !hasRemoteActive;

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (mode !== 'floating') return;
    const el = floatRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const parent = containedInFullscreen ? el.offsetParent?.getBoundingClientRect() : null;
    const currentX = rect.left - (parent?.left ?? 0);
    const currentY = rect.top - (parent?.top ?? 0);

    dragStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: currentX,
      originY: currentY,
      dragging: true,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragStateRef.current?.dragging || mode !== 'floating') return;
    const el = floatRef.current;
    if (!el) return;

    const parentWidth = containedInFullscreen
      ? el.offsetParent?.clientWidth ?? window.innerWidth
      : window.innerWidth;
    const parentHeight = containedInFullscreen
      ? el.offsetParent?.clientHeight ?? window.innerHeight
      : window.innerHeight;

    const nextX = dragStateRef.current.originX + (e.clientX - dragStateRef.current.startX);
    const nextY = dragStateRef.current.originY + (e.clientY - dragStateRef.current.startY);

    const maxX = Math.max(8, parentWidth - el.offsetWidth - 8);
    const maxY = Math.max(8, parentHeight - el.offsetHeight - 8);

    setPosition({
      x: Math.min(maxX, Math.max(8, nextX)),
      y: Math.min(maxY, Math.max(8, nextY)),
    });
  };

  const handlePointerUp = () => {
    if (dragStateRef.current) {
      dragStateRef.current.dragging = false;
    }
  };

  const innerContent = (
    <div className="relative aspect-[16/10] w-full overflow-hidden bg-[#0B0B0D]">
      {/* Hidden audio element ensures partner voice plays even when partner camera is off */}
      <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />

      {/* Main video slot: partner when active, otherwise self */}
      {showSelfAsMain ? (
        cameraOn && localStream ? (
          <video
            ref={localVideoRef}
            autoPlay
            playsInline
            muted
            className="h-full w-full -scale-x-100 object-cover"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#C9A26B]/20 text-sm font-medium text-[#C9A26B]">
              {getInitials(userName)}
            </div>
            <span className="text-xs text-[#9E9990]">You · mic on</span>
          </div>
        )
      ) : remoteCameraOn && remoteStream ? (
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          muted
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#26262D] text-sm font-medium text-[#F4F1EC]">
            {getInitials(partnerName)}
          </div>
          <span className="text-xs text-[#9E9990]">{partnerName} · speaking</span>
        </div>
      )}

      {/* Corner self-preview PiP when partner is main and your camera is also on */}
      {!showSelfAsMain && cameraOn && localStream && (
        <div className="absolute right-2 top-2 h-14 w-20 overflow-hidden rounded-lg border border-white/20 bg-black shadow-lg">
          <video
            ref={localVideoRef}
            autoPlay
            playsInline
            muted
            className="h-full w-full -scale-x-100 object-cover"
          />
        </div>
      )}

      {/* Bottom status & quick controls overlay */}
      <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2.5 pb-2 pt-6">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[#F4F1EC]">
          <span className="truncate font-medium">
            {showSelfAsMain ? 'You' : partnerName}
          </span>
          {(!showSelfAsMain && remoteMicOn) || (showSelfAsMain && micOn) ? (
            <Mic className="h-3 w-3 shrink-0 text-[#C9A26B]" aria-label="Microphone on" />
          ) : (
            <MicOff className="h-3 w-3 shrink-0 text-[#9E9990]" aria-label="Microphone muted" />
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleCamera}
            aria-label={cameraOn ? 'Turn camera off' : 'Turn camera on'}
            aria-pressed={cameraOn}
            className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
              cameraOn
                ? 'bg-[#C9A26B] text-[#0B0B0D]'
                : 'bg-black/60 text-[#F4F1EC] hover:bg-black/80'
            }`}
          >
            {cameraOn ? <Video className="h-3.5 w-3.5" /> : <VideoOff className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={onToggleMic}
            aria-label={micOn ? 'Mute microphone' : 'Unmute microphone'}
            aria-pressed={micOn}
            className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
              micOn
                ? 'bg-[#C9A26B] text-[#0B0B0D]'
                : 'bg-black/60 text-[#F4F1EC] hover:bg-black/80'
            }`}
          >
            {micOn ? <Mic className="h-3.5 w-3.5" /> : <MicOff className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>
    </div>
  );

  if (mode === 'docked') {
    return (
      <div
        data-testid="live-camera-docked"
        className="shrink-0 border-b border-[#26262D] bg-[#0B0B0D]"
      >
        {innerContent}
      </div>
    );
  }

  // Floating draggable mini-window (mobile & desktop fullscreen)
  const positionStyle = position
    ? { left: `${position.x}px`, top: `${position.y}px` }
    : { right: '14px', bottom: '84px' };

  return (
    <div
      ref={floatRef}
      data-testid="live-camera-floating"
      style={positionStyle}
      className={`${
        containedInFullscreen ? 'absolute' : 'fixed'
      } z-40 w-[196px] overflow-hidden rounded-xl border border-[#26262D] bg-[#141418] shadow-2xl sm:w-[240px]`}
    >
      <div
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        aria-label="Drag live camera window"
        className="flex cursor-grab items-center justify-between bg-[#141418] px-2.5 py-1.5 text-[11px] text-[#9E9990] active:cursor-grabbing touch-none select-none"
      >
        <span className="truncate font-medium text-[#F4F1EC]">Live view</span>
        <GripHorizontal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      </div>
      {innerContent}
    </div>
  );
}

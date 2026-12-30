import { useEffect, useState, type RefObject } from 'react';
import { ArrowLeft, Mic, MicOff, Upload, Video, VideoOff, X } from 'lucide-react';
import { VideoPlayer, type VideoPlayerHandle } from './VideoPlayer';
import { ChatPanel } from './ChatPanel';
import { LiveCameraPanel } from './LiveCameraPanel';
import { formatBytes, formatTimecode } from '../../shared/format';
import type {
  ChatMessage,
  MovieRecord,
  PublicUser,
  ReactionEmoji,
  RoomStatePayload,
} from '../../shared/types';
import type { LiveMediaState } from '../lib/useLiveMedia';

interface WatchRoomProps {
  user: PublicUser;
  partnerName: string;
  movie: MovieRecord | null;
  roomState: RoomStatePayload | null;
  messages: ChatMessage[];
  unreadCount: number;
  connected: boolean;
  liveMedia: LiveMediaState;
  playerRef: RefObject<VideoPlayerHandle | null>;
  onBackHome: () => void;
  onOpenUpload: () => void;
  onUserPlay: (position: number) => void;
  onUserPause: (position: number) => void;
  onUserSeek: (position: number) => void;
  onUserRateChange: (rate: number) => void;
  onUserEnded: (position: number) => void;
  onBlockedPlay: () => void;
  onBufferingChange: (buffering: boolean, position: number) => void;
  onSendMessage: (message: string) => Promise<{ ok: boolean; error?: string }>;
  onReactMessage: (messageId: string, emoji: ReactionEmoji) => void;
  onClearUnread: () => void;
  onMobileTabChange: (tab: 'chat' | 'room') => void;
}

export function WatchRoom({
  user,
  partnerName,
  movie,
  roomState,
  messages,
  unreadCount,
  connected,
  liveMedia,
  playerRef,
  onBackHome,
  onOpenUpload,
  onUserPlay,
  onUserPause,
  onUserSeek,
  onUserRateChange,
  onUserEnded,
  onBlockedPlay,
  onBufferingChange,
  onSendMessage,
  onReactMessage,
  onClearUnread,
  onMobileTabChange,
}: WatchRoomProps) {
  const [mobileTab, setMobileTab] = useState<'chat' | 'room'>('chat');
  const [isDesktop, setIsDesktop] = useState(
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const update = () => setIsDesktop(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  const participants = roomState?.participants || [];
  const self = participants.find((p) => p.userId === user.id);
  const partner = participants.find((p) => p.userId !== user.id);
  const partnerInRoom = Boolean(partner?.connected && partner?.inRoom);

  const bufferingNames = participants
    .filter((p) => p.connected && p.inRoom && p.buffering)
    .map((p) => (p.userId === user.id ? 'You' : p.displayName));

  const waitingForPartnerBuffer = Boolean(
    roomState?.waitingForBuffer && bufferingNames.length > 0
  );
  const waitingBannerText = waitingForPartnerBuffer
    ? `Waiting for ${bufferingNames.join(' & ')}...`
    : null;

  const anyMediaActive =
    liveMedia.cameraOn || liveMedia.micOn || liveMedia.remoteCameraOn || liveMedia.remoteMicOn;

  const useFloatingCamera = anyMediaActive && (!isDesktop || isFullscreen);
  const useDockedCamera = anyMediaActive && isDesktop && !isFullscreen;

  function switchTab(next: 'chat' | 'room') {
    setMobileTab(next);
    onMobileTabChange(next);
    if (next === 'chat') {
      onClearUnread();
    }
  }

  const cameraPanelDocked = useDockedCamera ? (
    <LiveCameraPanel
      mode="docked"
      userName={user.displayName}
      partnerName={partnerName}
      cameraOn={liveMedia.cameraOn}
      micOn={liveMedia.micOn}
      remoteCameraOn={liveMedia.remoteCameraOn}
      remoteMicOn={liveMedia.remoteMicOn}
      localStream={liveMedia.localStream}
      remoteStream={liveMedia.remoteStream}
      onToggleCamera={() => void liveMedia.toggleCamera()}
      onToggleMic={() => void liveMedia.toggleMic()}
    />
  ) : null;

  const cameraPanelFloating = useFloatingCamera ? (
    <LiveCameraPanel
      mode="floating"
      userName={user.displayName}
      partnerName={partnerName}
      cameraOn={liveMedia.cameraOn}
      micOn={liveMedia.micOn}
      remoteCameraOn={liveMedia.remoteCameraOn}
      remoteMicOn={liveMedia.remoteMicOn}
      localStream={liveMedia.localStream}
      remoteStream={liveMedia.remoteStream}
      containedInFullscreen={isFullscreen}
      onToggleCamera={() => void liveMedia.toggleCamera()}
      onToggleMic={() => void liveMedia.toggleMic()}
    />
  ) : null;

  return (
    <div className="flex min-h-[100dvh] flex-col bg-[#0B0B0D] lg:h-screen lg:overflow-hidden">
      {/* Compact header */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[#26262D] bg-[#0B0B0D] px-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <button
            type="button"
            onClick={onBackHome}
            aria-label="Back to home"
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#9E9990] transition-colors hover:bg-[#141418] hover:text-[#F4F1EC] sm:h-9 sm:w-auto sm:gap-1.5 sm:px-2.5 shrink-0"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span className="hidden text-sm sm:inline">Everframe</span>
          </button>
          <span aria-hidden="true" className="hidden text-[#26262D] sm:inline">/</span>
          <h1 className="truncate font-display text-base font-medium text-[#F4F1EC] sm:text-lg">
            Our little corner
          </h1>
          {movie && (
            <span className="hidden truncate text-xs text-[#9E9990] xl:inline">
              · {movie.title}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <span className="mr-1 hidden text-xs text-[#9E9990] md:inline whitespace-nowrap">
            {connected
              ? partner?.inRoom
                ? partner.buffering
                  ? `${partnerName}: Buffering...`
                  : `${partnerName}: Here`
                : `${partnerName}: Away`
              : 'Reconnecting...'}
          </span>

          <button
            type="button"
            onClick={() => void liveMedia.toggleCamera()}
            aria-label={liveMedia.cameraOn ? 'Turn camera off' : 'Turn camera on'}
            aria-pressed={liveMedia.cameraOn}
            className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
              liveMedia.cameraOn
                ? 'border-[#C9A26B] bg-[#C9A26B] text-[#0B0B0D]'
                : 'border-[#26262D] text-[#9E9990] hover:bg-[#141418] hover:text-[#F4F1EC]'
            }`}
          >
            {liveMedia.cameraOn ? <Video className="h-4 w-4" /> : <VideoOff className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={() => void liveMedia.toggleMic()}
            aria-label={liveMedia.micOn ? 'Mute microphone' : 'Turn microphone on'}
            aria-pressed={liveMedia.micOn}
            className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
              liveMedia.micOn
                ? 'border-[#C9A26B] bg-[#C9A26B] text-[#0B0B0D]'
                : 'border-[#26262D] text-[#9E9990] hover:bg-[#141418] hover:text-[#F4F1EC]'
            }`}
          >
            {liveMedia.micOn ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
          </button>
        </div>
      </header>

      {/* Inline camera/mic permission notice */}
      {liveMedia.error && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-[#B43C3C]/40 bg-[#B43C3C]/12 px-4 py-2 text-xs text-[#F2B8B8]"
        >
          <span>{liveMedia.error}</span>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={liveMedia.clearError}
            className="rounded p-1 hover:bg-black/20"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Main layout: 75% video + 25% Whispers side panel on desktop, stacked tabs on mobile */}
      <div className="flex flex-1 flex-col lg:min-h-0 lg:flex-row">
        {/* Video column */}
        <div className="flex min-w-0 shrink-0 flex-col bg-black lg:flex-1 lg:justify-center">
          {movie ? (
            <div className="w-full lg:px-6 lg:py-4">
              <div className="mx-auto w-full max-w-[1280px] overflow-hidden bg-black lg:rounded-xl lg:border lg:border-[#26262D]">
                <VideoPlayer
                  ref={playerRef}
                  movie={movie}
                  initialPosition={roomState?.position ?? 0}
                  initialStatus={roomState?.status ?? 'paused'}
                  initialPlaybackRate={roomState?.playbackRate ?? 1}
                  partnerInRoom={partnerInRoom}
                  partnerName={partnerName}
                  waitingForPartnerBuffer={waitingForPartnerBuffer}
                  waitingBannerText={waitingBannerText}
                  fullscreenOverlayNode={isFullscreen ? cameraPanelFloating : null}
                  onFullscreenChange={setIsFullscreen}
                  onUserPlay={onUserPlay}
                  onUserPause={onUserPause}
                  onUserSeek={onUserSeek}
                  onUserRateChange={onUserRateChange}
                  onUserEnded={onUserEnded}
                  onBlockedPlay={onBlockedPlay}
                  onBufferingChange={onBufferingChange}
                />
              </div>

              <div className="mx-auto mt-3 hidden max-w-[1280px] items-center justify-between gap-4 px-1 text-xs text-[#9E9990] lg:flex">
                <div className="flex items-center gap-2 font-mono tabular-nums">
                  {movie.duration > 0 && <span>{formatTimecode(movie.duration)}</span>}
                  {movie.duration > 0 && <span aria-hidden="true">·</span>}
                  <span>{formatBytes(movie.fileSize)}</span>
                  {movie.codecInfo?.height && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{movie.codecInfo.height}p</span>
                    </>
                  )}
                  {movie.codecInfo?.videoCodec && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="uppercase">{movie.codecInfo.videoCodec}</span>
                    </>
                  )}
                </div>
                <span>Always in sync · pauses together if either buffers</span>
              </div>
            </div>
          ) : (
            <div className="flex aspect-video w-full flex-col items-center justify-center bg-[#0B0B0D] px-6 text-center lg:h-full lg:aspect-auto">
              <h2 className="font-display text-xl font-medium text-[#F4F1EC] sm:text-2xl">
                It&apos;s a little quiet here. Invite {partnerName}.
              </h2>
              <p className="mt-2 max-w-md text-sm text-[#9E9990]">
                Bring an MP4 movie whenever you&apos;re ready and it&apos;ll appear here for both of you.
              </p>
              <button
                type="button"
                onClick={onOpenUpload}
                className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#C9A26B] px-5 py-2.5 text-sm font-medium text-[#0B0B0D] hover:bg-[#D8B580]"
              >
                <Upload className="h-4 w-4" aria-hidden="true" />
                <span>Bring a movie</span>
              </button>
            </div>
          )}
        </div>

        {/* Side panel (~25% width on desktop, tabbed bottom panel on mobile) */}
        <div className="flex min-h-0 flex-1 flex-col border-t border-[#26262D] bg-[#141418] lg:w-[340px] lg:flex-none lg:shrink-0 lg:border-l lg:border-t-0 xl:w-[380px]">
          <div className="flex shrink-0 border-b border-[#26262D] lg:hidden" role="tablist" aria-label="Corner panel">
            <button
              type="button"
              role="tab"
              aria-selected={mobileTab === 'chat'}
              onClick={() => switchTab('chat')}
              className={`flex-1 py-3 text-sm font-medium transition-colors ${
                mobileTab === 'chat'
                  ? 'border-b-2 border-[#C9A26B] text-[#F4F1EC]'
                  : 'text-[#9E9990]'
              }`}
            >
              Whispers{unreadCount > 0 && mobileTab !== 'chat' ? ` (${unreadCount})` : ''}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mobileTab === 'room'}
              onClick={() => switchTab('room')}
              className={`flex-1 py-3 text-sm font-medium transition-colors ${
                mobileTab === 'room'
                  ? 'border-b-2 border-[#C9A26B] text-[#F4F1EC]'
                  : 'text-[#9E9990]'
              }`}
            >
              Corner
            </button>
          </div>

          <div className={`${mobileTab === 'chat' ? 'flex min-h-[300px]' : 'hidden'} min-h-0 flex-1 flex-col lg:flex`}>
            <ChatPanel
              user={user}
              partnerName={partnerName}
              roomState={roomState}
              messages={messages}
              connected={connected}
              cameraSlot={cameraPanelDocked}
              onSendMessage={onSendMessage}
              onReactMessage={onReactMessage}
            />
          </div>

          {mobileTab === 'room' && (
            <div className="space-y-5 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-sm lg:hidden">
              <div className="space-y-2.5 border-b border-[#26262D] pb-4">
                <p className="text-xs text-[#9E9990]">Who&apos;s here</p>
                <div className="flex items-center justify-between">
                  <span className="text-[#F4F1EC]">You ({user.displayName})</span>
                  <span className="text-xs text-[#9E9990]">
                    {self?.buffering ? 'Buffering...' : roomState?.status === 'playing' ? 'Watching' : 'Ready'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#F4F1EC]">{partnerName}</span>
                  <span className="text-xs text-[#9E9990]">
                    {!partner?.connected
                      ? 'Offline'
                      : !partner?.inRoom
                      ? 'Away'
                      : partner?.buffering
                      ? 'Buffering...'
                      : roomState?.status === 'playing'
                      ? 'Watching'
                      : 'Ready'}
                  </span>
                </div>
              </div>

              <div>
                <p className="text-xs text-[#9E9990]">Sync</p>
                <p className="mt-1 text-sm text-[#F4F1EC]">Always in step</p>
                <p className="mt-1 text-xs text-[#9E9990]">
                  If either of you buffers, Everframe pauses until both are ready to resume together.
                </p>
              </div>

              {movie && (
                <div className="border-t border-[#26262D] pt-4 text-xs text-[#9E9990] font-mono tabular-nums">
                  <p className="mb-1 font-sans text-sm font-medium text-[#F4F1EC]">{movie.title}</p>
                  {movie.duration > 0 && <span>{formatTimecode(movie.duration)} · </span>}
                  <span>{formatBytes(movie.fileSize)}</span>
                  {movie.codecInfo?.height && <span> · {movie.codecInfo.height}p</span>}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Floating draggable live camera window on mobile (and non-fullscreen fallback) */}
      {!isFullscreen && cameraPanelFloating}
    </div>
  );
}

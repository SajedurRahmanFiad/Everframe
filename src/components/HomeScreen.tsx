import { useState } from 'react';
import { HardDrive, LogOut, Play, Trash2, Upload } from 'lucide-react';
import type {
  MovieRecord,
  PublicUser,
  RoomStatePayload,
  StorageSummary,
} from '../../shared/types';
import { formatBytes, formatTimecode } from '../../shared/format';

interface HomeScreenProps {
  user: PublicUser;
  partner: Pick<PublicUser, 'id' | 'displayName' | 'username'> | null;
  movies: MovieRecord[];
  roomState: RoomStatePayload | null;
  storage: StorageSummary | null;
  connected: boolean;
  onEnterRoom: () => void;
  onOpenUpload: () => void;
  onRequestDeleteMovie: (movie: MovieRecord) => void;
  onLogout: () => void;
}

const EMPTY_POSTER_URL = '/src/assets/images/cinema_empty_poster_1798642629520.jpg';

export function HomeScreen({
  user,
  partner,
  movies,
  roomState,
  storage,
  connected,
  onEnterRoom,
  onOpenUpload,
  onRequestDeleteMovie,
  onLogout,
}: HomeScreenProps) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const currentMovie = movies[0] || null;

  const partnerParticipant = roomState?.participants.find((p) => p.userId !== user.id);
  const partnerOnline = Boolean(partnerParticipant?.connected);
  const partnerInRoom = Boolean(partnerParticipant?.inRoom);
  const partnerName = partnerParticipant?.displayName || partner?.displayName || 'your person';

  const progressPct =
    currentMovie && roomState && roomState.movieId === currentMovie.id && currentMovie.duration > 0
      ? Math.min(100, Math.max(0, (roomState.position / currentMovie.duration) * 100))
      : 0;

  const usedPct =
    storage && storage.maxBytes > 0
      ? Math.min(100, Math.max(0, (storage.usedBytes / storage.maxBytes) * 100))
      : 0;

  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6 sm:py-8 lg:px-8">
      {/* Greeting row */}
      <section className="flex flex-col justify-between gap-4 border-b border-[#26262D] pb-5 sm:flex-row sm:items-end">
        <div>
          <p className="text-sm text-[#9E9990]">Welcome back, {user.displayName}</p>
          <h1 className="mt-1.5 font-display text-2xl font-medium tracking-tight text-[#F4F1EC] sm:text-4xl">
            Hey, you two! Ready for another movie night?
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-[#9E9990] shrink-0">
          <span>
            {partnerName}:{' '}
            <span className="text-[#F4F1EC]">
              {partnerInRoom ? 'In our little corner' : partnerOnline ? 'Around' : 'Offline'}
            </span>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Sync:{' '}
            <span className="text-[#F4F1EC]">{connected ? 'Connected' : 'Reconnecting'}</span>
          </span>
        </div>
      </section>

      {/* Dominant feature section */}
      <section className="mt-6 sm:mt-7" aria-label="Tonight's feature">
        {currentMovie ? (
          <div className="overflow-hidden rounded-xl border border-[#26262D] bg-[#141418]">
            <div className="grid lg:grid-cols-12 lg:items-stretch">
              <div className="relative aspect-video bg-[#0B0B0D] lg:col-span-7 lg:aspect-auto lg:min-h-[340px]">
                {currentMovie.hasThumbnail && !thumbFailed ? (
                  <img
                    src={`/api/movies/${encodeURIComponent(currentMovie.id)}/thumbnail`}
                    alt={currentMovie.title}
                    referrerPolicy="no-referrer"
                    onError={() => setThumbFailed(true)}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <img
                    src={EMPTY_POSTER_URL}
                    alt={currentMovie.title}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover opacity-90"
                  />
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-[#141418]/75 via-transparent to-transparent lg:bg-gradient-to-r lg:from-transparent lg:via-transparent lg:via-75% lg:to-[#141418]" />
                {progressPct > 0.5 && (
                  <div className="absolute inset-x-0 bottom-0 h-1 bg-white/15">
                    <div
                      className="h-full bg-[#C9A26B] transition-all"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                )}
              </div>

              <div className="flex flex-col justify-between p-5 sm:p-8 lg:col-span-5">
                <div>
                  <p className="text-xs text-[#9E9990]">
                    Queued up for tonight
                    <span aria-hidden="true"> · </span>
                    Brought by {currentMovie.createdByName}
                  </p>
                  <h2 className="mt-2 font-display text-2xl font-medium tracking-tight text-[#F4F1EC] sm:text-3xl">
                    {currentMovie.title}
                  </h2>

                  <div className="mt-4 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#9E9990] font-mono tabular-nums">
                    {currentMovie.duration > 0 && <span>{formatTimecode(currentMovie.duration)}</span>}
                    {currentMovie.duration > 0 && <span aria-hidden="true">·</span>}
                    <span>{formatBytes(currentMovie.fileSize)}</span>
                    {currentMovie.codecInfo?.height && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{currentMovie.codecInfo.height}p</span>
                      </>
                    )}
                    {currentMovie.codecInfo?.videoCodec && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="uppercase">{currentMovie.codecInfo.videoCodec}</span>
                      </>
                    )}
                    {currentMovie.codecInfo?.audioCodec && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="uppercase">{currentMovie.codecInfo.audioCodec}</span>
                      </>
                    )}
                    {currentMovie.hasHls && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>HLS ready</span>
                      </>
                    )}
                  </div>

                  {roomState && roomState.movieId === currentMovie.id && roomState.position > 1 && (
                    <p className="mt-5 text-sm text-[#9E9990]">
                      Paused together at{' '}
                      <span className="font-mono tabular-nums text-[#F4F1EC]">
                        {formatTimecode(roomState.position)}
                      </span>
                      {currentMovie.duration > 0 && (
                        <> of {formatTimecode(currentMovie.duration)}</>
                      )}
                    </p>
                  )}
                </div>

                <div className="mt-7 flex flex-col gap-3 sm:mt-8 sm:flex-row sm:flex-wrap sm:items-center">
                  <button
                    type="button"
                    onClick={onEnterRoom}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#C9A26B] px-5 py-3 text-sm font-medium text-[#0B0B0D] transition-colors hover:bg-[#D8B580] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] sm:w-auto sm:py-2.5 whitespace-nowrap shrink-0"
                  >
                    <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                    <span>{progressPct > 0.5 ? 'Head back to our corner' : 'Our little corner'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onRequestDeleteMovie(currentMovie)}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-[#26262D] px-4 py-3 text-sm font-medium text-[#9E9990] transition-colors hover:border-[#B43C3C]/60 hover:text-[#F2B8B8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] sm:w-auto sm:py-2.5 whitespace-nowrap shrink-0"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                    <span>Clear movie</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-[#26262D] bg-[#141418]">
            {/* Responsive empty state: image on top + copy below on mobile; cinematic overlay on desktop */}
            <div className="relative aspect-[16/9] w-full bg-[#0B0B0D] sm:max-h-[380px]">
              <img
                src={EMPTY_POSTER_URL}
                alt="Empty Everframe cinema screen"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover opacity-80"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-[#141418] via-transparent to-transparent sm:from-[#0B0B0D] sm:via-[#0B0B0D]/45" />
              <div className="hidden sm:absolute sm:inset-x-0 sm:bottom-0 sm:flex sm:flex-col sm:items-start sm:justify-end sm:p-10">
                <h2 className="font-display text-3xl font-medium tracking-tight text-[#F4F1EC]">
                  It&apos;s a little quiet here. Invite {partnerName}.
                </h2>
                <p className="mt-2 max-w-xl text-sm leading-relaxed text-[#9E9990]">
                  Bring a compatible MP4 (H.264 video, AAC audio) whenever you&apos;re ready. Playback stays locked in step for both of you, pause for pause.
                </p>
                <div className="mt-6 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={onOpenUpload}
                    className="inline-flex items-center gap-2 rounded-lg bg-[#C9A26B] px-5 py-2.5 text-sm font-medium text-[#0B0B0D] transition-colors hover:bg-[#D8B580] whitespace-nowrap shrink-0"
                  >
                    <Upload className="h-4 w-4" aria-hidden="true" />
                    <span>Bring a movie</span>
                  </button>
                  <button
                    type="button"
                    onClick={onEnterRoom}
                    className="rounded-lg border border-[#26262D] bg-[#0B0B0D]/60 px-4 py-2.5 text-sm font-medium text-[#F4F1EC] transition-colors hover:bg-[#1C1C22] whitespace-nowrap shrink-0"
                  >
                    Our little corner
                  </button>
                </div>
              </div>
            </div>

            {/* Mobile stacked copy so nothing ever clips */}
            <div className="p-5 sm:hidden">
              <h2 className="font-display text-2xl font-medium tracking-tight text-[#F4F1EC]">
                It&apos;s a little quiet here. Invite {partnerName}.
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-[#9E9990]">
                Bring an MP4 movie (H.264 / AAC) whenever you&apos;re ready. Playback stays locked together for both of you.
              </p>
              <div className="mt-5 flex flex-col gap-2.5">
                <button
                  type="button"
                  onClick={onOpenUpload}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#C9A26B] px-5 py-3 text-sm font-medium text-[#0B0B0D]"
                >
                  <Upload className="h-4 w-4" aria-hidden="true" />
                  <span>Bring a movie</span>
                </button>
                <button
                  type="button"
                  onClick={onEnterRoom}
                  className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-4 py-3 text-sm font-medium text-[#F4F1EC]"
                >
                  Our little corner
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Quiet room & storage summary strip */}
      <section
        aria-label="Room and storage overview"
        className="mt-6 grid gap-6 border-t border-[#26262D] pt-6 sm:mt-7 sm:grid-cols-2"
      >
        <div>
          <p className="text-xs text-[#9E9990]">Your co-viewer</p>
          <p className="mt-1 text-base font-medium text-[#F4F1EC]">{partnerName}</p>
          <p className="mt-1 text-xs text-[#9E9990]">
            {partnerInRoom
              ? 'Waiting inside our little corner'
              : partnerOnline
              ? 'Signed in right now'
              : 'Not around just yet'}
          </p>
        </div>

        <div>
          <div className="flex items-center justify-between text-xs text-[#9E9990]">
            <span className="inline-flex items-center gap-1.5">
              <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
              Room shelf space
            </span>
            {storage && (
              <span className="font-mono tabular-nums">
                {formatBytes(storage.usedBytes)} / {formatBytes(storage.maxBytes)}
              </span>
            )}
          </div>
          <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[#26262D]">
            <div
              className="h-full rounded-full bg-[#C9A26B] transition-all"
              style={{ width: `${usedPct}%` }}
            />
          </div>
          <p className="mt-2 text-xs text-[#9E9990] font-mono tabular-nums">
            {storage ? `${formatBytes(storage.availableBytes)} free` : 'Checking space...'}
          </p>
        </div>
      </section>

      {/* Quiet footer with sign out (keeps top header ultra minimal) */}
      <footer className="mt-8 flex items-center justify-between gap-4 border-t border-[#26262D]/70 pt-5 pb-[env(safe-area-inset-bottom)] text-xs text-[#9E9990]">
        <span>Everframe · Made for two</span>
        <button
          type="button"
          onClick={onLogout}
          className="inline-flex items-center gap-1.5 py-1 text-[#9E9990] transition-colors hover:text-[#F4F1EC]"
        >
          <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Sign out</span>
        </button>
      </footer>
    </main>
  );
}

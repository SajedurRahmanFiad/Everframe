import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { api } from './lib/api';
import { useLiveMedia } from './lib/useLiveMedia';
import { AuthScreen } from './components/AuthScreen';
import { TopBar } from './components/TopBar';
import { HomeScreen } from './components/HomeScreen';
import { WatchRoom } from './components/WatchRoom';
import { UploadModal } from './components/UploadModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import type { VideoPlayerHandle } from './components/VideoPlayer';
import { computeExpectedPosition, estimateServerClockOffset } from '../shared/syncEngine';
import type {
  BufferEventPayload,
  ChatMessage,
  ChatReactionPayload,
  ChatSeenPayload,
  MediaStatePayload,
  MovieRecord,
  PlaybackBlockedPayload,
  PlaybackEventPayload,
  PresenceEventPayload,
  PublicUser,
  ReactionEmoji,
  RoomStatePayload,
  StorageSummary,
} from '../shared/types';
import type { UploadProgressState } from './lib/uploadClient';

export default function App() {
  const [loading, setLoading] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [partner, setPartner] = useState<Pick<PublicUser, 'id' | 'displayName' | 'username'> | null>(null);
  const [activeView, setActiveView] = useState<'home' | 'room'>('home');

  const [movies, setMovies] = useState<MovieRecord[]>([]);
  const [storage, setStorage] = useState<StorageSummary | null>(null);
  const [roomState, setRoomState] = useState<RoomStatePayload | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [connected, setConnected] = useState(false);
  const [socketState, setSocketState] = useState<Socket | null>(null);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [serverProcessingPhase, setServerProcessingPhase] = useState<UploadProgressState['phase'] | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MovieRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const playerRef = useRef<VideoPlayerHandle | null>(null);
  const activeViewRef = useRef<'home' | 'room'>('home');
  const mobileTabRef = useRef<'chat' | 'room'>('chat');
  const lastSeqRef = useRef<number>(-1);
  const clockOffsetRef = useRef<number>(0);

  useEffect(() => {
    activeViewRef.current = activeView;
  }, [activeView]);

  const partnerParticipant = roomState?.participants.find((p) => p.userId !== user?.id);
  const partnerName = partnerParticipant?.displayName || partner?.displayName || 'your person';
  const partnerId = partnerParticipant?.userId || partner?.id || null;

  const liveMedia = useLiveMedia({
    socket: socketState,
    enabled: Boolean(user && activeView === 'room'),
    userId: user?.id ?? '',
    partnerId,
    remoteCameraOn: Boolean(partnerParticipant?.cameraOn),
    remoteMicOn: Boolean(partnerParticipant?.micOn),
  });

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => {
      setToast((prev) => (prev === message ? null : prev));
    }, 3800);
  }, []);

  const refreshLibraryAndStorage = useCallback(async () => {
    try {
      const [movieRes, storageRes] = await Promise.all([api.listMovies(), api.getStorage()]);
      setMovies(movieRes.movies);
      setStorage(storageRes);
    } catch {
      // Handled gracefully
    }
  }, []);

  const markUnseenPartnerMessages = useCallback(
    (msgs: ChatMessage[]) => {
      if (!user || !socketRef.current?.connected) return;
      const isViewingWhispers =
        activeViewRef.current === 'room' &&
        (window.innerWidth >= 1024 || mobileTabRef.current === 'chat');
      if (!isViewingWhispers) return;
      const hasUnseen = msgs.some((m) => m.senderId !== user.id && !m.seenAt);
      if (hasUnseen) {
        socketRef.current.emit('chat:seen');
      }
    },
    [user]
  );

  // Bootstrap auth status on mount
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const status = await api.getAuthStatus();
        if (!active) return;
        setSetupRequired(status.setupRequired);
        setUser(status.user);
        setPartner(status.partner);
      } catch {
        // Leave logged-out view
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Connect Socket.IO & load initial library when authenticated
  useEffect(() => {
    if (!user) {
      socketRef.current?.disconnect();
      socketRef.current = null;
      setSocketState(null);
      setConnected(false);
      return;
    }

    void refreshLibraryAndStorage();
    void api
      .getRoom('cinema')
      .then(({ room, messages: history }) => {
        setRoomState(room);
        setMessages(history);
        lastSeqRef.current = room.seq;
      })
      .catch(() => {});

    const socket = io({
      withCredentials: true,
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    socketRef.current = socket;
    setSocketState(socket);

    socket.on('connect', () => {
      setConnected(true);
      if (activeViewRef.current === 'room') {
        socket.emit('room:join');
        socket.emit('sync:request');
      }
    });

    socket.on('disconnect', () => {
      setConnected(false);
    });

    socket.on('room:state', (state: RoomStatePayload) => {
      clockOffsetRef.current = state.serverTime - Date.now();
      lastSeqRef.current = state.seq;
      setRoomState(state);
      if (activeViewRef.current === 'room') {
        const expected = computeExpectedPosition(state, Date.now() + clockOffsetRef.current);
        playerRef.current?.applyRemoteState({
          status: state.status,
          position: expected,
          playbackRate: state.playbackRate,
          hardSeek: true,
        });
      }
    });

    const handlePlayback = (event: PlaybackEventPayload) => {
      if (event.seq < lastSeqRef.current) return;
      lastSeqRef.current = event.seq;
      clockOffsetRef.current = event.serverTime - Date.now();

      setRoomState((prev) =>
        prev
          ? {
              ...prev,
              status: event.status,
              position: event.position,
              playbackRate: event.playbackRate ?? prev.playbackRate,
              updatedAt: event.updatedAt,
              serverTime: event.serverTime,
              seq: event.seq,
              waitingForBuffer: event.reason === 'buffering',
            }
          : prev
      );

      if (event.reason === 'partner_left' && event.actorUserId !== user.id) {
        showToast(`${event.actorName} stepped out of our little corner — paused together.`);
      } else if (event.reason === 'rate' && event.actorUserId !== user.id) {
        showToast(`${event.actorName} set speed to ${event.playbackRate}x.`);
      }

      if (
        event.actorUserId !== user.id ||
        event.reason === 'buffering' ||
        event.reason === 'ready' ||
        event.reason === 'sync' ||
        event.reason === 'partner_left' ||
        event.reason === 'partner_absent' ||
        event.reason === 'ended'
      ) {
        const expected = computeExpectedPosition(event, Date.now() + clockOffsetRef.current);
        playerRef.current?.applyRemoteState({
          status: event.status,
          position: expected,
          playbackRate: event.playbackRate,
          hardSeek: event.reason === 'user' || event.reason === 'ended' || event.reason === 'partner_left',
        });
      }
    };

    socket.on('playback:play', handlePlayback);
    socket.on('playback:pause', handlePlayback);
    socket.on('playback:seek', handlePlayback);
    socket.on('playback:rate', handlePlayback);

    socket.on('playback:blocked', (payload: PlaybackBlockedPayload) => {
      showToast(payload.message);
      playerRef.current?.applyRemoteState({
        status: 'paused',
        position: playerRef.current?.getCurrentTime() ?? 0,
        hardSeek: false,
      });
    });

    socket.on(
      'playback:sync',
      (payload: {
        roomId: string;
        position: number;
        status: 'playing' | 'paused';
        playbackRate?: number;
        updatedAt: number;
        serverTime: number;
        clientSentAt?: number;
        seq: number;
        waitingForBuffer: boolean;
        pausedByBufferingUserIds: string[];
      }) => {
        if (payload.clientSentAt) {
          clockOffsetRef.current = estimateServerClockOffset(
            payload.clientSentAt,
            payload.serverTime,
            Date.now()
          );
        } else {
          clockOffsetRef.current = payload.serverTime - Date.now();
        }
        if (payload.seq < lastSeqRef.current) return;
        lastSeqRef.current = payload.seq;

        setRoomState((prev) =>
          prev
            ? {
                ...prev,
                status: payload.status,
                position: payload.position,
                playbackRate: payload.playbackRate ?? prev.playbackRate,
                updatedAt: payload.updatedAt,
                serverTime: payload.serverTime,
                seq: payload.seq,
                syncMode: 'together',
                waitingForBuffer: payload.waitingForBuffer,
                pausedByBufferingUserIds: payload.pausedByBufferingUserIds,
              }
            : prev
        );

        if (activeViewRef.current === 'room') {
          playerRef.current?.applyDriftCorrection(
            payload.position,
            payload.status,
            payload.playbackRate
          );
        }
      }
    );

    const handleBufferUpdate = (payload: BufferEventPayload) => {
      if (payload.seq >= lastSeqRef.current) {
        lastSeqRef.current = payload.seq;
      }
      setRoomState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          status: payload.status,
          waitingForBuffer: payload.waitingForBuffer,
          pausedByBufferingUserIds: payload.pausedByBufferingUserIds,
          participants: prev.participants.map((p) =>
            p.userId === payload.userId
              ? { ...p, buffering: payload.buffering, ready: payload.ready, position: payload.position }
              : p
          ),
        };
      });
    };

    socket.on('playback:buffering', handleBufferUpdate);
    socket.on('playback:ready', handleBufferUpdate);

    const handlePresence = (payload: PresenceEventPayload) => {
      setRoomState((prev) => (prev ? { ...prev, participants: payload.participants } : prev));
    };
    socket.on('user:joined', handlePresence);
    socket.on('user:left', handlePresence);

    socket.on('media:state', (payload: MediaStatePayload) => {
      setRoomState((prev) =>
        prev
          ? {
              ...prev,
              participants: prev.participants.map((p) =>
                p.userId === payload.userId
                  ? { ...p, cameraOn: payload.cameraOn, micOn: payload.micOn }
                  : p
              ),
            }
          : prev
      );
    });

    socket.on('chat:message', (msg: ChatMessage) => {
      setMessages((prev) => {
        if (prev.some((existing) => existing.id === msg.id)) return prev;
        return [...prev, msg];
      });
      if (msg.senderId !== user.id) {
        const isSmallScreen = window.innerWidth < 1024;
        const isViewingChat =
          activeViewRef.current === 'room' && (!isSmallScreen || mobileTabRef.current === 'chat');
        if (isViewingChat) {
          socket.emit('chat:seen');
        } else {
          setUnreadCount((c) => c + 1);
        }
      }
    });

    socket.on('chat:seen', (payload: ChatSeenPayload) => {
      const seenSet = new Set(payload.messageIds);
      setMessages((prev) =>
        prev.map((m) => (seenSet.has(m.id) ? { ...m, seenAt: payload.seenAt } : m))
      );
    });

    socket.on('chat:reaction', (payload: ChatReactionPayload) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === payload.messageId ? { ...m, reactions: payload.reactions } : m))
      );
    });

    socket.on('upload:status', (payload: { uploadId: string; status: UploadProgressState['phase'] }) => {
      setServerProcessingPhase(payload.status);
    });

    socket.on('movie:uploaded', (movie: MovieRecord) => {
      setMovies([movie]);
      setServerProcessingPhase(null);
      void refreshLibraryAndStorage();
      showToast(`"${movie.title}" is queued up in our little corner.`);
    });

    socket.on('movie:deleted', (payload: { movieId: string }) => {
      setMovies((prev) => prev.filter((m) => m.id !== payload.movieId));
      void refreshLibraryAndStorage();
      showToast('Cleared the movie and freed up shelf space.');
    });

    const heartbeatTimer = window.setInterval(() => {
      if (activeViewRef.current !== 'room' || !socket.connected) return;
      const position = playerRef.current?.getCurrentTime() ?? 0;
      const buffering = playerRef.current?.isBuffering() ?? false;
      socket.emit('playback:heartbeat', {
        position,
        buffering,
        ready: !buffering,
        clientSentAt: Date.now(),
      });
    }, 3000);

    return () => {
      window.clearInterval(heartbeatTimer);
      socket.disconnect();
      socketRef.current = null;
      setSocketState(null);
    };
  }, [user, refreshLibraryAndStorage, showToast]);

  const enterRoom = useCallback(async () => {
    setActiveView('room');
    activeViewRef.current = 'room';
    setUnreadCount(0);
    try {
      const { room, messages: history } = await api.joinRoom('cinema');
      setRoomState(room);
      setMessages(history);
      lastSeqRef.current = room.seq;
      markUnseenPartnerMessages(history);
    } catch {
      // Fallback to existing state
    }
    socketRef.current?.emit('room:join');
    socketRef.current?.emit('chat:seen');
  }, [markUnseenPartnerMessages]);

  const leaveRoomToHome = useCallback(() => {
    liveMedia.stopAll();
    setActiveView('home');
    activeViewRef.current = 'home';
    socketRef.current?.emit('room:leave');
    void api.leaveRoom('cinema').catch(() => {});
    void refreshLibraryAndStorage();
  }, [liveMedia, refreshLibraryAndStorage]);

  const handleLogout = useCallback(async () => {
    liveMedia.stopAll();
    try {
      await api.logout();
    } finally {
      socketRef.current?.disconnect();
      setUser(null);
      setPartner(null);
      setMovies([]);
      setRoomState(null);
      setMessages([]);
      setActiveView('home');
    }
  }, [liveMedia]);

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteMovie(deleteTarget.id);
      setMovies((prev) => prev.filter((m) => m.id !== deleteTarget.id));
      setDeleteTarget(null);
      void refreshLibraryAndStorage();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not clear movie.');
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, refreshLibraryAndStorage, showToast]);

  const handleSendMessage = useCallback(
    (message: string): Promise<{ ok: boolean; error?: string }> => {
      return new Promise((resolve) => {
        const socket = socketRef.current;
        if (!socket || !socket.connected) {
          resolve({ ok: false, error: 'Still connecting — try again in a second.' });
          return;
        }
        socket.emit('chat:send', { message }, (res: { ok: boolean; error?: string }) => {
          resolve(res || { ok: true });
        });
      });
    },
    []
  );

  const handleReactMessage = useCallback((messageId: string, emoji: ReactionEmoji) => {
    socketRef.current?.emit('chat:react', { messageId, emoji });
  }, []);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0B0B0D]">
        <p className="font-display text-xl text-[#9E9990]">Everframe</p>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthScreen
        setupRequired={setupRequired}
        onAuthenticated={(signedInUser, signedInPartner) => {
          setSetupRequired(false);
          setUser(signedInUser);
          setPartner(signedInPartner);
          setActiveView('home');
        }}
      />
    );
  }

  const currentMovie = movies[0] || null;

  return (
    <div className="min-h-screen bg-[#0B0B0D] text-[#F4F1EC]">
      {activeView === 'home' ? (
        <>
          <TopBar
            hasMovie={Boolean(currentMovie)}
            onHome={() => setActiveView('home')}
            onOpenRoom={() => void enterRoom()}
            onOpenUpload={() => {
              void refreshLibraryAndStorage();
              setUploadOpen(true);
            }}
          />
          <HomeScreen
            user={user}
            partner={partner}
            movies={movies}
            roomState={roomState}
            storage={storage}
            connected={connected}
            onEnterRoom={() => void enterRoom()}
            onOpenUpload={() => {
              void refreshLibraryAndStorage();
              setUploadOpen(true);
            }}
            onRequestDeleteMovie={setDeleteTarget}
            onLogout={() => void handleLogout()}
          />
        </>
      ) : (
        <WatchRoom
          user={user}
          partnerName={partnerName}
          movie={currentMovie}
          roomState={roomState}
          messages={messages}
          unreadCount={unreadCount}
          connected={connected}
          liveMedia={liveMedia}
          playerRef={playerRef}
          onBackHome={leaveRoomToHome}
          onOpenUpload={() => {
            void refreshLibraryAndStorage();
            setUploadOpen(true);
          }}
          onUserPlay={(position) => {
            socketRef.current?.emit('playback:play', { position });
          }}
          onUserPause={(position) => {
            socketRef.current?.emit('playback:pause', { position });
          }}
          onUserSeek={(position) => {
            socketRef.current?.emit('playback:seek', { position });
          }}
          onUserRateChange={(rate) => {
            socketRef.current?.emit('playback:rate', { rate });
          }}
          onUserEnded={(position) => {
            socketRef.current?.emit('playback:pause', { position });
          }}
          onBlockedPlay={() => {
            showToast(`Waiting for ${partnerName} to join our little corner before starting.`);
          }}
          onBufferingChange={(buffering, position) => {
            socketRef.current?.emit(buffering ? 'playback:buffering' : 'playback:ready', { position });
          }}
          onSendMessage={handleSendMessage}
          onReactMessage={handleReactMessage}
          onClearUnread={() => {
            setUnreadCount(0);
            socketRef.current?.emit('chat:seen');
          }}
          onMobileTabChange={(tab) => {
            mobileTabRef.current = tab;
            if (tab === 'chat') {
              markUnseenPartnerMessages(messages);
            }
          }}
        />
      )}

      <UploadModal
        open={uploadOpen}
        storage={storage}
        serverProcessingPhase={serverProcessingPhase}
        onClose={() => {
          setUploadOpen(false);
          setServerProcessingPhase(null);
          void refreshLibraryAndStorage();
        }}
        onUploaded={(movie) => {
          setMovies([movie]);
          void refreshLibraryAndStorage();
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Clear this movie?"
        description={
          deleteTarget
            ? `This removes "${deleteTarget.title}", its thumbnail, any HLS segments, and resets your shared timestamp.`
            : ''
        }
        confirmLabel="Clear movie"
        destructive
        busy={deleting}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
      />

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 left-1/2 z-50 max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-lg border border-[#26262D] bg-[#141418]/95 px-4 py-2.5 text-center text-sm text-[#F4F1EC] shadow-2xl backdrop-blur-sm"
        >
          {toast}
        </div>
      )}
    </div>
  );
}

import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { z } from 'zod';
import { authenticateCookieHeader, isAllowedOrigin } from './auth';
import {
  DEFAULT_ROOM_CODE,
  ensureDefaultRoom,
  getMovieRow,
  insertChatMessage,
  listUsers,
  markMessagesSeen,
  saveRoomState,
  toggleMessageReaction,
} from './db';
import {
  computeExpectedPosition,
  resolveBufferTransition,
  type AuthoritativePlayback,
} from '../shared/syncEngine';
import {
  ALLOWED_PLAYBACK_RATES,
  ALLOWED_REACTIONS,
  type BufferEventPayload,
  type ChatReactionPayload,
  type ChatSeenPayload,
  type MediaStatePayload,
  type MovieRecord,
  type PlaybackBlockedPayload,
  type PlaybackEventPayload,
  type PresenceEventPayload,
  type PublicUser,
  type RoomParticipant,
  type RoomStatePayload,
  type WebRtcSignalPayload,
} from '../shared/types';

interface RuntimeParticipant {
  userId: string;
  username: string;
  displayName: string;
  socketIds: Set<string>;
  roomSocketIds: Set<string>;
  buffering: boolean;
  ready: boolean;
  position: number;
  lastHeartbeatAt: number | null;
  cameraOn: boolean;
  micOn: boolean;
}

interface RuntimeRoom {
  id: string;
  roomCode: string;
  movieId: string | null;
  hostUserId: string | null;
  playback: AuthoritativePlayback;
  participants: Map<string, RuntimeParticipant>;
}

const playSchema = z.object({
  roomId: z.string().min(1).max(80).optional(),
  position: z.number().finite().min(0).max(86400 * 5).optional(),
});

const seekSchema = z.object({
  roomId: z.string().min(1).max(80).optional(),
  position: z.number().finite().min(0).max(86400 * 5),
});

const rateSchema = z.object({
  rate: z.number().finite().refine((val) => (ALLOWED_PLAYBACK_RATES as readonly number[]).includes(val), {
    message: 'Unsupported playback speed.',
  }),
});

const heartbeatSchema = z.object({
  roomId: z.string().min(1).max(80).optional(),
  position: z.number().finite().min(0).max(86400 * 5),
  buffering: z.boolean().optional(),
  ready: z.boolean().optional(),
  clientSentAt: z.number().finite().optional(),
});

const bufferSchema = z.object({
  roomId: z.string().min(1).max(80).optional(),
  position: z.number().finite().min(0).max(86400 * 5).optional(),
});

const chatSchema = z.object({
  roomId: z.string().min(1).max(80).optional(),
  message: z.string().trim().min(1).max(1000),
});

const reactionSchema = z.object({
  messageId: z.string().min(1).max(100),
  emoji: z.enum(ALLOWED_REACTIONS),
});

const mediaStateSchema = z.object({
  cameraOn: z.boolean(),
  micOn: z.boolean(),
});

const sdpSignalSchema = z.object({
  sdp: z.object({
    type: z.enum(['offer', 'answer', 'pranswer', 'rollback']),
    sdp: z.string().max(64_000).optional(),
  }),
});

const iceSignalSchema = z.object({
  candidate: z.object({
    candidate: z.string().max(4096).optional(),
    sdpMid: z.string().nullable().optional(),
    sdpMLineIndex: z.number().int().nullable().optional(),
    usernameFragment: z.string().nullable().optional(),
  }),
});

export interface RealtimeHub {
  io: SocketIOServer;
  emitMovieUploaded: (movie: MovieRecord) => void;
  emitMovieDeleted: (movieId: string) => void;
  getRoomStatePayload: () => RoomStatePayload;
  isMovieActivelyPlaying: (movieId: string) => boolean;
}

const chatRateBuckets = new Map<string, number[]>();

function checkChatRateLimit(userId: string): boolean {
  const now = Date.now();
  const windowMs = 10_000;
  const maxMessages = 15;
  const recent = (chatRateBuckets.get(userId) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= maxMessages) {
    chatRateBuckets.set(userId, recent);
    return false;
  }
  recent.push(now);
  chatRateBuckets.set(userId, recent);
  return true;
}

export function attachSocketServer(httpServer: HttpServer): RealtimeHub {
  const dbRoom = ensureDefaultRoom();

  const room: RuntimeRoom = {
    id: dbRoom.id,
    roomCode: dbRoom.room_code || DEFAULT_ROOM_CODE,
    movieId: dbRoom.movie_id,
    hostUserId: dbRoom.host_user_id,
    playback: {
      status: 'paused',
      position: dbRoom.playback_position || 0,
      playbackRate: 1,
      updatedAt: dbRoom.updated_at || Date.now(),
      seq: dbRoom.seq || 0,
      syncMode: 'together',
      waitingForBuffer: false,
      resumeOnReady: false,
    },
    participants: new Map(),
  };

  function getCurrentMovieDuration(): number | undefined {
    if (!room.movieId) return undefined;
    const movie = getMovieRow(room.movieId);
    return movie && movie.duration > 0 ? movie.duration : undefined;
  }

  function syncParticipantsFromDb(): void {
    const users = listUsers();
    for (const u of users) {
      if (!room.participants.has(u.id)) {
        room.participants.set(u.id, {
          userId: u.id,
          username: u.username,
          displayName: u.display_name,
          socketIds: new Set(),
          roomSocketIds: new Set(),
          buffering: false,
          ready: true,
          position: room.playback.position,
          lastHeartbeatAt: null,
          cameraOn: false,
          micOn: false,
        });
      } else {
        const existing = room.participants.get(u.id)!;
        existing.displayName = u.display_name;
        existing.username = u.username;
      }
    }
  }

  function buildParticipantsList(): RoomParticipant[] {
    syncParticipantsFromDb();
    return Array.from(room.participants.values()).map((p) => ({
      userId: p.userId,
      displayName: p.displayName,
      username: p.username,
      connected: p.socketIds.size > 0,
      inRoom: p.roomSocketIds.size > 0,
      buffering: p.buffering,
      ready: p.ready,
      position: p.position,
      lastHeartbeatAt: p.lastHeartbeatAt,
      cameraOn: p.cameraOn,
      micOn: p.micOn,
    }));
  }

  function getBufferingIds(): string[] {
    return buildParticipantsList()
      .filter((p) => p.connected && p.inRoom && p.buffering)
      .map((p) => p.userId);
  }

  function areBothInRoom(): boolean {
    syncParticipantsFromDb();
    const list = Array.from(room.participants.values());
    if (list.length < 2) return false;
    return list.every((p) => p.socketIds.size > 0 && p.roomSocketIds.size > 0);
  }

  function getPartnerName(actorUserId: string): string {
    syncParticipantsFromDb();
    const other = Array.from(room.participants.values()).find((p) => p.userId !== actorUserId);
    return other?.displayName || 'your partner';
  }

  function buildRoomState(): RoomStatePayload {
    const now = Date.now();
    const duration = getCurrentMovieDuration();
    const effectivePosition = computeExpectedPosition(room.playback, now, duration);
    return {
      roomId: room.id,
      roomCode: room.roomCode,
      movieId: room.movieId,
      status: room.playback.status,
      position: effectivePosition,
      playbackRate: room.playback.playbackRate ?? 1,
      updatedAt: room.playback.updatedAt,
      serverTime: now,
      seq: room.playback.seq,
      hostUserId: room.hostUserId,
      syncMode: 'together',
      waitingForBuffer: room.playback.waitingForBuffer,
      pausedByBufferingUserIds: getBufferingIds(),
      participants: buildParticipantsList(),
    };
  }

  function persistRoom(): void {
    saveRoomState({
      roomId: room.id,
      movieId: room.movieId,
      status: room.playback.status,
      position: room.playback.position,
      updatedAt: room.playback.updatedAt,
      seq: room.playback.seq,
      syncMode: 'together',
      hostUserId: room.hostUserId,
    });
  }

  function reconcileBuffering(actor: RuntimeParticipant, io: SocketIOServer): void {
    const now = Date.now();
    const duration = getCurrentMovieDuration();
    const snapshots = Array.from(room.participants.values()).map((p) => ({
      userId: p.userId,
      inRoom: p.roomSocketIds.size > 0,
      connected: p.socketIds.size > 0,
      buffering: p.buffering,
      ready: p.ready,
    }));

    const transition = resolveBufferTransition(room.playback, snapshots, now, duration);
    room.playback = transition.nextState;

    const bufferPayload: BufferEventPayload = {
      roomId: room.id,
      userId: actor.userId,
      displayName: actor.displayName,
      buffering: actor.buffering,
      ready: actor.ready,
      position: actor.position,
      waitingForBuffer: room.playback.waitingForBuffer,
      pausedByBufferingUserIds: transition.pausedByBufferingUserIds,
      status: room.playback.status,
      updatedAt: room.playback.updatedAt,
      serverTime: now,
      seq: room.playback.seq,
    };

    if (actor.buffering) {
      io.to(room.id).emit('playback:buffering', bufferPayload);
    } else {
      io.to(room.id).emit('playback:ready', bufferPayload);
    }

    if (transition.changedPlayback) {
      persistRoom();
      const playbackPayload: PlaybackEventPayload = {
        roomId: room.id,
        position: room.playback.position,
        status: room.playback.status,
        playbackRate: room.playback.playbackRate ?? 1,
        updatedAt: room.playback.updatedAt,
        serverTime: now,
        seq: room.playback.seq,
        actorUserId: actor.userId,
        actorName: actor.displayName,
        reason: transition.reason,
      };
      if (room.playback.status === 'paused') {
        io.to(room.id).emit('playback:pause', playbackPayload);
      } else {
        io.to(room.id).emit('playback:play', playbackPayload);
      }
    }
  }

  function pauseForPartnerDeparture(actor: RuntimeParticipant, io: SocketIOServer): void {
    if (room.playback.status !== 'playing' && !room.playback.waitingForBuffer) return;
    const now = Date.now();
    const duration = getCurrentMovieDuration();
    const frozenPosition = computeExpectedPosition(room.playback, now, duration);
    room.playback = {
      ...room.playback,
      status: 'paused',
      position: frozenPosition,
      updatedAt: now,
      seq: room.playback.seq + 1,
      waitingForBuffer: false,
      resumeOnReady: false,
    };
    persistRoom();
    const playbackPayload: PlaybackEventPayload = {
      roomId: room.id,
      position: frozenPosition,
      status: 'paused',
      playbackRate: room.playback.playbackRate ?? 1,
      updatedAt: now,
      serverTime: now,
      seq: room.playback.seq,
      actorUserId: actor.userId,
      actorName: actor.displayName,
      reason: 'partner_left',
    };
    io.to(room.id).emit('playback:pause', playbackPayload);
  }

  function pauseAtEnd(io: SocketIOServer, actorUserId: string, actorName: string, duration: number): void {
    const now = Date.now();
    room.playback = {
      ...room.playback,
      status: 'paused',
      position: duration,
      updatedAt: now,
      seq: room.playback.seq + 1,
      waitingForBuffer: false,
      resumeOnReady: false,
    };
    persistRoom();
    io.to(room.id).emit('playback:pause', {
      roomId: room.id,
      position: duration,
      status: 'paused',
      playbackRate: room.playback.playbackRate ?? 1,
      updatedAt: now,
      serverTime: now,
      seq: room.playback.seq,
      actorUserId,
      actorName,
      reason: 'ended',
    } satisfies PlaybackEventPayload);
  }

  const io = new SocketIOServer(httpServer, {
    allowRequest: (req, callback) => {
      const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
      if (!isAllowedOrigin(req.headers.origin, host)) {
        callback('Origin not allowed', false);
        return;
      }
      callback(null, true);
    },
  });

  io.engine.on('headers', (headers, req) => {
    const origin = req.headers.origin;
    const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
    if (origin && isAllowedOrigin(origin, host)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Credentials'] = 'true';
    }
  });

  io.use((socket, next) => {
    const auth = authenticateCookieHeader(socket.handshake.headers.cookie);
    if (!auth) {
      next(new Error('Unauthorized'));
      return;
    }
    socket.data.user = auth.user;
    next();
  });

  io.on('connection', (socket: Socket) => {
    const user = socket.data.user as PublicUser;
    syncParticipantsFromDb();

    let participant = room.participants.get(user.id);
    if (!participant) {
      participant = {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        socketIds: new Set(),
        roomSocketIds: new Set(),
        buffering: false,
        ready: true,
        position: room.playback.position,
        lastHeartbeatAt: null,
        cameraOn: false,
        micOn: false,
      };
      room.participants.set(user.id, participant);
    }

    participant.socketIds.add(socket.id);
    socket.join('app:global');

    const emitPresence = (eventName: 'user:joined' | 'user:left') => {
      const payload: PresenceEventPayload = {
        roomId: room.id,
        userId: user.id,
        displayName: user.displayName,
        username: user.username,
        participants: buildParticipantsList(),
      };
      io.to('app:global').emit(eventName, payload);
    };

    const emitMediaState = () => {
      const payload: MediaStatePayload = {
        roomId: room.id,
        userId: user.id,
        displayName: user.displayName,
        cameraOn: participant!.cameraOn,
        micOn: participant!.micOn,
      };
      io.to(room.id).emit('media:state', payload);
    };

    emitPresence('user:joined');
    socket.emit('room:state', buildRoomState());

    socket.on('room:join', () => {
      socket.join(room.id);
      participant!.roomSocketIds.add(socket.id);
      if (!room.hostUserId) {
        room.hostUserId = user.id;
        persistRoom();
      }
      socket.emit('room:state', buildRoomState());
      emitPresence('user:joined');
    });

    socket.on('room:leave', () => {
      socket.leave(room.id);
      participant!.roomSocketIds.delete(socket.id);
      if (participant!.roomSocketIds.size === 0) {
        const hadMedia = participant!.cameraOn || participant!.micOn;
        participant!.cameraOn = false;
        participant!.micOn = false;
        participant!.buffering = false;
        participant!.ready = true;
        if (hadMedia) emitMediaState();
        pauseForPartnerDeparture(participant!, io);
        reconcileBuffering(participant!, io);
      }
      emitPresence('user:left');
    });

    socket.on('sync:request', () => {
      socket.emit('room:state', buildRoomState());
    });

    socket.on('playback:play', (raw) => {
      const parsed = playSchema.safeParse(raw ?? {});
      if (!parsed.success) return;
      const now = Date.now();
      const duration = getCurrentMovieDuration();

      if (!areBothInRoom()) {
        const partnerName = getPartnerName(user.id);
        const blocked: PlaybackBlockedPayload = {
          roomId: room.id,
          reason: 'partner_absent',
          message: `Waiting for ${partnerName} to join our little corner before starting.`,
        };
        socket.emit('playback:blocked', blocked);
        socket.emit('playback:pause', {
          roomId: room.id,
          position: computeExpectedPosition(room.playback, now, duration),
          status: 'paused',
          playbackRate: room.playback.playbackRate ?? 1,
          updatedAt: room.playback.updatedAt,
          serverTime: now,
          seq: room.playback.seq,
          actorUserId: user.id,
          actorName: user.displayName,
          reason: 'partner_absent',
        } satisfies PlaybackEventPayload);
        return;
      }

      let position =
        typeof parsed.data.position === 'number'
          ? Math.max(0, duration ? Math.min(duration, parsed.data.position) : parsed.data.position)
          : computeExpectedPosition(room.playback, now, duration);

      // If starting at or very close to the end, replay smoothly from 0
      if (duration && position >= duration - 0.25) {
        position = 0;
      }

      room.playback = {
        ...room.playback,
        status: 'playing',
        position,
        updatedAt: now,
        seq: room.playback.seq + 1,
        waitingForBuffer: false,
        resumeOnReady: false,
      };
      participant!.position = position;
      participant!.buffering = false;
      participant!.ready = true;
      persistRoom();

      const payload: PlaybackEventPayload = {
        roomId: room.id,
        position,
        status: 'playing',
        playbackRate: room.playback.playbackRate ?? 1,
        updatedAt: now,
        serverTime: now,
        seq: room.playback.seq,
        actorUserId: user.id,
        actorName: user.displayName,
        reason: 'user',
      };
      io.to(room.id).emit('playback:play', payload);
    });

    socket.on('playback:pause', (raw) => {
      const parsed = playSchema.safeParse(raw ?? {});
      if (!parsed.success) return;
      const now = Date.now();
      const duration = getCurrentMovieDuration();
      let position =
        typeof parsed.data.position === 'number'
          ? Math.max(0, duration ? Math.min(duration, parsed.data.position) : parsed.data.position)
          : computeExpectedPosition(room.playback, now, duration);

      const isEnded = Boolean(duration && position >= duration - 0.25);
      if (isEnded && duration) {
        position = duration;
      }

      room.playback = {
        ...room.playback,
        status: 'paused',
        position,
        updatedAt: now,
        seq: room.playback.seq + 1,
        waitingForBuffer: false,
        resumeOnReady: false,
      };
      participant!.position = position;
      participant!.buffering = false;
      participant!.ready = true;
      persistRoom();

      const payload: PlaybackEventPayload = {
        roomId: room.id,
        position,
        status: 'paused',
        playbackRate: room.playback.playbackRate ?? 1,
        updatedAt: now,
        serverTime: now,
        seq: room.playback.seq,
        actorUserId: user.id,
        actorName: user.displayName,
        reason: isEnded ? 'ended' : 'user',
      };
      io.to(room.id).emit('playback:pause', payload);
    });

    socket.on('playback:seek', (raw) => {
      const parsed = seekSchema.safeParse(raw);
      if (!parsed.success) return;
      const now = Date.now();
      const duration = getCurrentMovieDuration();
      const position = Math.max(
        0,
        duration ? Math.min(duration, parsed.data.position) : parsed.data.position
      );

      room.playback = {
        ...room.playback,
        position,
        updatedAt: now,
        seq: room.playback.seq + 1,
      };
      participant!.position = position;
      participant!.buffering = false;
      participant!.ready = true;
      persistRoom();

      const payload: PlaybackEventPayload = {
        roomId: room.id,
        position,
        status: room.playback.status,
        playbackRate: room.playback.playbackRate ?? 1,
        updatedAt: now,
        serverTime: now,
        seq: room.playback.seq,
        actorUserId: user.id,
        actorName: user.displayName,
        reason: 'user',
      };
      io.to(room.id).emit('playback:seek', payload);
    });

    socket.on('playback:rate', (raw) => {
      const parsed = rateSchema.safeParse(raw);
      if (!parsed.success) return;
      const now = Date.now();
      const duration = getCurrentMovieDuration();
      const position = computeExpectedPosition(room.playback, now, duration);

      room.playback = {
        ...room.playback,
        position,
        playbackRate: parsed.data.rate,
        updatedAt: now,
        seq: room.playback.seq + 1,
      };
      persistRoom();

      const payload: PlaybackEventPayload = {
        roomId: room.id,
        position,
        status: room.playback.status,
        playbackRate: room.playback.playbackRate ?? 1,
        updatedAt: now,
        serverTime: now,
        seq: room.playback.seq,
        actorUserId: user.id,
        actorName: user.displayName,
        reason: 'rate',
      };
      io.to(room.id).emit('playback:rate', payload);
    });

    socket.on('playback:buffering', (raw) => {
      const parsed = bufferSchema.safeParse(raw ?? {});
      if (!parsed.success) return;
      const duration = getCurrentMovieDuration();
      const pos = typeof parsed.data.position === 'number' ? parsed.data.position : participant!.position;
      // Ignore spurious buffering reports at the very end of the video
      if (duration && pos >= duration - 0.25) return;
      if (typeof parsed.data.position === 'number') {
        participant!.position = parsed.data.position;
      }
      participant!.buffering = true;
      participant!.ready = false;
      reconcileBuffering(participant!, io);
    });

    socket.on('playback:ready', (raw) => {
      const parsed = bufferSchema.safeParse(raw ?? {});
      if (!parsed.success) return;
      if (typeof parsed.data.position === 'number') {
        participant!.position = parsed.data.position;
      }
      participant!.buffering = false;
      participant!.ready = true;
      reconcileBuffering(participant!, io);
    });

    socket.on('playback:heartbeat', (raw) => {
      const parsed = heartbeatSchema.safeParse(raw);
      if (!parsed.success) return;
      const now = Date.now();
      const duration = getCurrentMovieDuration();
      const atEnd = Boolean(duration && parsed.data.position >= duration - 0.25);

      participant!.position = parsed.data.position;
      participant!.lastHeartbeatAt = now;
      if (atEnd) {
        participant!.buffering = false;
        participant!.ready = true;
      } else {
        if (typeof parsed.data.buffering === 'boolean') {
          participant!.buffering = parsed.data.buffering;
        }
        if (typeof parsed.data.ready === 'boolean') {
          participant!.ready = parsed.data.ready;
        }
      }

      if (room.playback.status === 'playing' && !areBothInRoom()) {
        pauseForPartnerDeparture(participant!, io);
      } else if (room.playback.status === 'playing' && duration && (atEnd || computeExpectedPosition(room.playback, now, duration) >= duration - 0.15)) {
        pauseAtEnd(io, 'system', 'Everframe', duration);
      }

      const expected = computeExpectedPosition(room.playback, now, duration);
      socket.emit('playback:sync', {
        roomId: room.id,
        position: expected,
        status: room.playback.status,
        playbackRate: room.playback.playbackRate ?? 1,
        updatedAt: room.playback.updatedAt,
        serverTime: now,
        clientSentAt: parsed.data.clientSentAt ?? now,
        seq: room.playback.seq,
        syncMode: 'together',
        waitingForBuffer: room.playback.waitingForBuffer,
        pausedByBufferingUserIds: getBufferingIds(),
      });
    });

    // ---- Whispers chat: send, seen receipts, reactions ----

    socket.on('chat:send', (raw, ack?: (res: { ok: boolean; error?: string }) => void) => {
      const parsed = chatSchema.safeParse(raw);
      if (!parsed.success) {
        ack?.({ ok: false, error: 'Whispers must be between 1 and 1,000 characters.' });
        return;
      }
      if (!checkChatRateLimit(user.id)) {
        ack?.({ ok: false, error: 'Easy there — wait a moment before sending another whisper.' });
        return;
      }
      const saved = insertChatMessage(room.id, user.id, parsed.data.message);
      io.to(room.id).emit('chat:message', saved);
      ack?.({ ok: true });
    });

    socket.on('chat:seen', () => {
      const result = markMessagesSeen(room.id, user.id);
      if (result.messageIds.length === 0) return;
      const payload: ChatSeenPayload = {
        roomId: room.id,
        seenByUserId: user.id,
        seenAt: result.seenAt,
        messageIds: result.messageIds,
      };
      io.to(room.id).emit('chat:seen', payload);
    });

    socket.on('chat:react', (raw) => {
      const parsed = reactionSchema.safeParse(raw);
      if (!parsed.success) return;
      const reactions = toggleMessageReaction(room.id, parsed.data.messageId, user.id, parsed.data.emoji);
      if (!reactions) return;
      const payload: ChatReactionPayload = {
        roomId: room.id,
        messageId: parsed.data.messageId,
        reactions,
      };
      io.to(room.id).emit('chat:reaction', payload);
    });

    // ---- Live camera & microphone WebRTC signaling ----

    socket.on('media:state', (raw) => {
      const parsed = mediaStateSchema.safeParse(raw);
      if (!parsed.success) return;
      participant!.cameraOn = parsed.data.cameraOn;
      participant!.micOn = parsed.data.micOn;
      emitMediaState();
      emitPresence('user:joined');
    });

    socket.on('webrtc:offer', (raw) => {
      const parsed = sdpSignalSchema.safeParse(raw);
      if (!parsed.success) return;
      const payload: WebRtcSignalPayload = {
        roomId: room.id,
        fromUserId: user.id,
        sdp: parsed.data.sdp as RTCSessionDescriptionInit,
      };
      socket.to(room.id).emit('webrtc:offer', payload);
    });

    socket.on('webrtc:answer', (raw) => {
      const parsed = sdpSignalSchema.safeParse(raw);
      if (!parsed.success) return;
      const payload: WebRtcSignalPayload = {
        roomId: room.id,
        fromUserId: user.id,
        sdp: parsed.data.sdp as RTCSessionDescriptionInit,
      };
      socket.to(room.id).emit('webrtc:answer', payload);
    });

    socket.on('webrtc:ice-candidate', (raw) => {
      const parsed = iceSignalSchema.safeParse(raw);
      if (!parsed.success) return;
      const payload: WebRtcSignalPayload = {
        roomId: room.id,
        fromUserId: user.id,
        candidate: parsed.data.candidate as RTCIceCandidateInit,
      };
      socket.to(room.id).emit('webrtc:ice-candidate', payload);
    });

    socket.on('disconnect', () => {
      participant!.socketIds.delete(socket.id);
      participant!.roomSocketIds.delete(socket.id);
      if (participant!.roomSocketIds.size === 0) {
        const hadMedia = participant!.cameraOn || participant!.micOn;
        participant!.cameraOn = false;
        participant!.micOn = false;
        participant!.buffering = false;
        participant!.ready = true;
        if (hadMedia) emitMediaState();
        pauseForPartnerDeparture(participant!, io);
        reconcileBuffering(participant!, io);
      }
      if (participant!.socketIds.size === 0) {
        emitPresence('user:left');
      } else {
        emitPresence('user:joined');
      }
    });
  });

  const tickTimer = setInterval(() => {
    const anyInRoom = Array.from(room.participants.values()).some((p) => p.roomSocketIds.size > 0);
    if (!anyInRoom) return;
    const now = Date.now();
    const duration = getCurrentMovieDuration();
    const expected = computeExpectedPosition(room.playback, now, duration);

    if (duration && room.playback.status === 'playing' && expected >= duration - 0.15) {
      pauseAtEnd(io, 'system', 'Everframe', duration);
      return;
    }

    if (room.playback.status === 'playing' && !areBothInRoom()) {
      const dummy = Array.from(room.participants.values())[0];
      if (dummy) pauseForPartnerDeparture(dummy, io);
      return;
    }

    io.to(room.id).emit('playback:sync', {
      roomId: room.id,
      position: expected,
      status: room.playback.status,
      playbackRate: room.playback.playbackRate ?? 1,
      updatedAt: room.playback.updatedAt,
      serverTime: now,
      seq: room.playback.seq,
      syncMode: 'together',
      waitingForBuffer: room.playback.waitingForBuffer,
      pausedByBufferingUserIds: getBufferingIds(),
    });
  }, 5000);
  tickTimer.unref();

  return {
    io,
    emitMovieUploaded: (movie: MovieRecord) => {
      const now = Date.now();
      room.movieId = movie.id;
      room.playback = {
        ...room.playback,
        status: 'paused',
        position: 0,
        playbackRate: 1,
        updatedAt: now,
        seq: room.playback.seq + 1,
        waitingForBuffer: false,
        resumeOnReady: false,
      };
      persistRoom();
      io.to('app:global').emit('movie:uploaded', movie);
      io.to(room.id).emit('room:state', buildRoomState());
    },
    emitMovieDeleted: (movieId: string) => {
      const now = Date.now();
      if (room.movieId === movieId) {
        room.movieId = null;
        room.playback = {
          ...room.playback,
          status: 'paused',
          position: 0,
          playbackRate: 1,
          updatedAt: now,
          seq: room.playback.seq + 1,
          waitingForBuffer: false,
          resumeOnReady: false,
        };
        persistRoom();
      }
      io.to('app:global').emit('movie:deleted', { movieId });
      io.to(room.id).emit('room:state', buildRoomState());
    },
    getRoomStatePayload: () => buildRoomState(),
    isMovieActivelyPlaying: (movieId: string) => {
      if (room.movieId !== movieId || room.playback.status !== 'playing') return false;
      return Array.from(room.participants.values()).some((p) => p.roomSocketIds.size > 0);
    },
  };
}

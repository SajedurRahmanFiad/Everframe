import type { PlaybackStatus, SyncMode } from './types';

export interface AuthoritativePlayback {
  status: PlaybackStatus;
  position: number;
  playbackRate?: number;
  updatedAt: number;
  seq: number;
  syncMode: SyncMode;
  waitingForBuffer: boolean;
  resumeOnReady: boolean;
}

export interface DriftCorrection {
  action: 'none' | 'rate' | 'seek';
  driftSeconds: number;
  targetPosition: number;
  playbackRate: number;
}

export interface BufferParticipantSnapshot {
  userId: string;
  inRoom: boolean;
  connected: boolean;
  buffering: boolean;
  ready: boolean;
}

export const DRIFT_IGNORE_THRESHOLD = 0.5;
export const DRIFT_SEEK_THRESHOLD = 1.5;

/**
 * Computes the expected authoritative playback position given a server snapshot
 * and a target timestamp (`nowMs`). Clamps to `[0, duration]` when duration > 0.
 */
export function computeExpectedPosition(
  state: Pick<AuthoritativePlayback, 'status' | 'position' | 'updatedAt' | 'playbackRate'>,
  nowMs: number,
  duration?: number
): number {
  const base = Math.max(0, Number.isFinite(state.position) ? state.position : 0);
  const rate =
    typeof state.playbackRate === 'number' && Number.isFinite(state.playbackRate) && state.playbackRate > 0
      ? state.playbackRate
      : 1;
  const elapsedSec =
    state.status === 'playing' && nowMs > state.updatedAt
      ? ((nowMs - state.updatedAt) / 1000) * rate
      : 0;
  const raw = base + elapsedSec;
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    return Math.min(duration, Math.max(0, raw));
  }
  return Math.max(0, raw);
}

/**
 * Evaluates drift between a client's actual media currentTime and the expected
 * server position.
 * - |drift| < 0.5s: do nothing (rate = 1)
 * - 0.5s <= |drift| <= 1.5s: gently nudge playbackRate (0.95 or 1.05)
 * - |drift| > 1.5s: hard seek to expected position
 */
export function computeDriftCorrection(
  actualPosition: number,
  expectedPosition: number,
  baseRate = 1
): DriftCorrection {
  const safeActual = Number.isFinite(actualPosition) ? actualPosition : 0;
  const safeExpected = Math.max(0, Number.isFinite(expectedPosition) ? expectedPosition : 0);
  const safeBaseRate = Number.isFinite(baseRate) && baseRate > 0 ? baseRate : 1;
  const driftSeconds = safeExpected - safeActual;
  const absDrift = Math.abs(driftSeconds);

  if (absDrift < DRIFT_IGNORE_THRESHOLD) {
    return {
      action: 'none',
      driftSeconds,
      targetPosition: safeExpected,
      playbackRate: safeBaseRate,
    };
  }

  if (absDrift <= DRIFT_SEEK_THRESHOLD) {
    const nudgeFactor = driftSeconds > 0 ? 1.05 : 0.95;
    return {
      action: 'rate',
      driftSeconds,
      targetPosition: safeExpected,
      playbackRate: Number((safeBaseRate * nudgeFactor).toFixed(3)),
    };
  }

  return {
    action: 'seek',
    driftSeconds,
    targetPosition: safeExpected,
    playbackRate: safeBaseRate,
  };
}

/**
 * Returns true if an incoming synchronization event should be accepted based on
 * its monotonic sequence number and timestamp.
 */
export function isEventFresh(
  currentSeq: number,
  currentUpdatedAt: number,
  incomingSeq: number,
  incomingUpdatedAt?: number
): boolean {
  if (incomingSeq < currentSeq) return false;
  if (incomingSeq === currentSeq) {
    if (typeof incomingUpdatedAt === 'number' && incomingUpdatedAt < currentUpdatedAt) {
      return false;
    }
    return false;
  }
  return true;
}

/**
 * Together buffering state machine:
 * - If either active viewer buffers while playing, pause the room for both.
 * - Resume from the synchronized position only when every active viewer reports ready.
 */
export function resolveBufferTransition(
  state: AuthoritativePlayback,
  participants: BufferParticipantSnapshot[],
  nowMs: number,
  duration?: number
): {
  nextState: AuthoritativePlayback;
  pausedByBufferingUserIds: string[];
  changedPlayback: boolean;
  reason?: 'buffering' | 'ready';
} {
  const activeViewers = participants.filter((p) => p.connected && p.inRoom);
  const bufferingUsers = activeViewers.filter((p) => p.buffering);
  const bufferingIds = bufferingUsers.map((p) => p.userId);

  if (bufferingUsers.length > 0) {
    if (state.status === 'playing') {
      const frozenPosition = computeExpectedPosition(state, nowMs, duration);
      return {
        nextState: {
          ...state,
          syncMode: 'together',
          status: 'paused',
          position: frozenPosition,
          updatedAt: nowMs,
          seq: state.seq + 1,
          waitingForBuffer: true,
          resumeOnReady: true,
        },
        pausedByBufferingUserIds: bufferingIds,
        changedPlayback: true,
        reason: 'buffering',
      };
    }

    if (!state.waitingForBuffer) {
      return {
        nextState: {
          ...state,
          syncMode: 'together',
          waitingForBuffer: true,
        },
        pausedByBufferingUserIds: bufferingIds,
        changedPlayback: false,
      };
    }

    return {
      nextState: state,
      pausedByBufferingUserIds: bufferingIds,
      changedPlayback: false,
    };
  }

  const bothViewersPresent = activeViewers.length >= 2;
  const everyoneReady = bothViewersPresent && activeViewers.every((p) => p.ready && !p.buffering);
  if (state.waitingForBuffer && state.resumeOnReady && everyoneReady) {
    return {
      nextState: {
        ...state,
        syncMode: 'together',
        status: 'playing',
        updatedAt: nowMs,
        seq: state.seq + 1,
        waitingForBuffer: false,
        resumeOnReady: false,
      },
      pausedByBufferingUserIds: [],
      changedPlayback: true,
      reason: 'ready',
    };
  }

  if (state.waitingForBuffer && (!bothViewersPresent || everyoneReady)) {
    return {
      nextState: {
        ...state,
        syncMode: 'together',
        waitingForBuffer: false,
        resumeOnReady: false,
      },
      pausedByBufferingUserIds: [],
      changedPlayback: false,
    };
  }

  return {
    nextState: state,
    pausedByBufferingUserIds: [],
    changedPlayback: false,
  };
}

/**
 * Computes client clock offset using a lightweight server round-trip sample.
 */
export function estimateServerClockOffset(
  clientSentMs: number,
  serverTimeMs: number,
  clientReceivedMs: number
): number {
  const midpoint = (clientSentMs + clientReceivedMs) / 2;
  return serverTimeMs - midpoint;
}

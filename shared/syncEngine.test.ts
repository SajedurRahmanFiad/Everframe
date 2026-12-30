import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeExpectedPosition,
  computeDriftCorrection,
  isEventFresh,
  resolveBufferTransition,
  estimateServerClockOffset,
  type AuthoritativePlayback,
} from './syncEngine';
import { formatTimecode, formatBytes, deriveMovieTitle, getInitials } from './format';

test('computeExpectedPosition advances while playing and clamps to duration', () => {
  const playing = { status: 'playing' as const, position: 120, updatedAt: 10_000 };
  assert.equal(computeExpectedPosition(playing, 13_500, 500), 123.5);
  assert.equal(computeExpectedPosition(playing, 900_000, 500), 500);

  const paused = { status: 'paused' as const, position: 120, updatedAt: 10_000 };
  assert.equal(computeExpectedPosition(paused, 25_000, 500), 120);

  const fast = { status: 'playing' as const, position: 10, playbackRate: 1.5, updatedAt: 10_000 };
  assert.equal(computeExpectedPosition(fast, 14_000, 500), 16);
});

test('computeDriftCorrection obeys 0.5s ignore, 0.5-1.5s rate nudge, and >1.5s seek thresholds', () => {
  const small = computeDriftCorrection(100.0, 100.3, 1);
  assert.equal(small.action, 'none');
  assert.equal(small.playbackRate, 1);

  const behindNudge = computeDriftCorrection(100.0, 101.0, 1);
  assert.equal(behindNudge.action, 'rate');
  assert.equal(behindNudge.playbackRate, 1.05);

  const aheadNudge = computeDriftCorrection(101.1, 100.0, 1);
  assert.equal(aheadNudge.action, 'rate');
  assert.equal(aheadNudge.playbackRate, 0.95);

  const bigBehind = computeDriftCorrection(100.0, 102.4, 1);
  assert.equal(bigBehind.action, 'seek');
  assert.equal(bigBehind.targetPosition, 102.4);
  assert.equal(bigBehind.playbackRate, 1);
});

test('isEventFresh rejects outdated or duplicate sequence numbers', () => {
  assert.equal(isEventFresh(5, 1000, 4, 2000), false);
  assert.equal(isEventFresh(5, 1000, 5, 1500), false);
  assert.equal(isEventFresh(5, 1000, 6, 900), true);
});

test('resolveBufferTransition always pauses together and resumes only when both are ready', () => {
  const playing: AuthoritativePlayback = {
    status: 'playing',
    position: 60,
    updatedAt: 10_000,
    seq: 3,
    syncMode: 'together',
    waitingForBuffer: false,
    resumeOnReady: false,
  };

  const pausedRes = resolveBufferTransition(
    playing,
    [
      { userId: 'u1', inRoom: true, connected: true, buffering: true, ready: false },
      { userId: 'u2', inRoom: true, connected: true, buffering: false, ready: true },
    ],
    12_500,
    1200
  );
  assert.equal(pausedRes.changedPlayback, true);
  assert.equal(pausedRes.nextState.status, 'paused');
  assert.equal(pausedRes.nextState.position, 62.5);
  assert.equal(pausedRes.nextState.waitingForBuffer, true);
  assert.equal(pausedRes.nextState.resumeOnReady, true);
  assert.equal(pausedRes.reason, 'buffering');

  // One viewer still not ready -> stay paused
  const stillWaiting = resolveBufferTransition(
    pausedRes.nextState,
    [
      { userId: 'u1', inRoom: true, connected: true, buffering: false, ready: false },
      { userId: 'u2', inRoom: true, connected: true, buffering: false, ready: true },
    ],
    15_000,
    1200
  );
  assert.equal(stillWaiting.changedPlayback, false);
  assert.equal(stillWaiting.nextState.status, 'paused');

  // Both ready -> resume from synchronized paused position
  const resumed = resolveBufferTransition(
    pausedRes.nextState,
    [
      { userId: 'u1', inRoom: true, connected: true, buffering: false, ready: true },
      { userId: 'u2', inRoom: true, connected: true, buffering: false, ready: true },
    ],
    16_000,
    1200
  );
  assert.equal(resumed.changedPlayback, true);
  assert.equal(resumed.nextState.status, 'playing');
  assert.equal(resumed.nextState.position, 62.5);
  assert.equal(resumed.nextState.waitingForBuffer, false);
  assert.equal(resumed.reason, 'ready');
});

test('resolveBufferTransition clears waiting flag if buffering viewer disconnects', () => {
  const waiting: AuthoritativePlayback = {
    status: 'paused',
    position: 80,
    updatedAt: 5000,
    seq: 4,
    syncMode: 'together',
    waitingForBuffer: true,
    resumeOnReady: true,
  };
  const next = resolveBufferTransition(
    waiting,
    [
      { userId: 'u1', inRoom: false, connected: false, buffering: false, ready: true },
      { userId: 'u2', inRoom: true, connected: true, buffering: false, ready: true },
    ],
    7000,
    1200
  );
  assert.equal(next.changedPlayback, false);
  assert.equal(next.nextState.status, 'paused');
  assert.equal(next.nextState.waitingForBuffer, false);
  assert.equal(next.nextState.resumeOnReady, false);
});

test('estimateServerClockOffset computes midpoint delta', () => {
  assert.equal(estimateServerClockOffset(1000, 1550, 1100), 500);
});

test('format helpers output clean human strings', () => {
  assert.equal(formatTimecode(0), '0:00');
  assert.equal(formatTimecode(125.9), '2:05');
  assert.equal(formatTimecode(3661), '1:01:01');
  assert.equal(formatBytes(1024 * 1024 * 2.5), '2.50 MB');
  assert.equal(deriveMovieTitle('in_the_mood_for_love.1080p.mp4'), 'In The Mood For Love 1080P');
  assert.equal(getInitials('Habiba Rahman'), 'HR');
  assert.equal(getInitials('fiad'), 'FI');
  assert.equal(getInitials('Habi'), 'HA');
});

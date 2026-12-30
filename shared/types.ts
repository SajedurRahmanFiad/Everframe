export type SyncMode = 'together';

export type PlaybackStatus = 'paused' | 'playing';

export type StreamFormat = 'mp4' | 'hls';

export const ALLOWED_REACTIONS = ['❤️', '😂', '😮', '😢', '👏', '✨'] as const;
export type ReactionEmoji = (typeof ALLOWED_REACTIONS)[number];

export const ALLOWED_PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;
export type PlaybackRate = (typeof ALLOWED_PLAYBACK_RATES)[number];

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  createdAt: string;
}

export interface CodecInfo {
  container: string;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
}

export interface MovieRecord {
  id: string;
  title: string;
  originalFilename: string;
  fileSize: number;
  mimeType: string;
  duration: number;
  codecInfo: CodecInfo | null;
  hasHls: boolean;
  hasThumbnail: boolean;
  uploadStatus: 'ready' | 'processing' | 'failed';
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

export interface RoomParticipant {
  userId: string;
  displayName: string;
  username: string;
  connected: boolean;
  inRoom: boolean;
  buffering: boolean;
  ready: boolean;
  position: number;
  lastHeartbeatAt: number | null;
  cameraOn: boolean;
  micOn: boolean;
}

export interface RoomStatePayload {
  roomId: string;
  roomCode: string;
  movieId: string | null;
  status: PlaybackStatus;
  position: number;
  playbackRate: number;
  updatedAt: number;
  serverTime: number;
  seq: number;
  hostUserId: string | null;
  syncMode: SyncMode;
  waitingForBuffer: boolean;
  pausedByBufferingUserIds: string[];
  participants: RoomParticipant[];
}

export type MessageReactions = Record<string, string[]>;

export interface ChatMessage {
  id: string;
  roomId: string;
  senderId: string;
  senderName: string;
  message: string;
  createdAt: string;
  seenAt: string | null;
  reactions: MessageReactions;
}

export interface ChatSeenPayload {
  roomId: string;
  seenByUserId: string;
  seenAt: string;
  messageIds: string[];
}

export interface ChatReactionPayload {
  roomId: string;
  messageId: string;
  reactions: MessageReactions;
}

export interface MediaStatePayload {
  roomId: string;
  userId: string;
  displayName: string;
  cameraOn: boolean;
  micOn: boolean;
}

export interface WebRtcSignalPayload {
  roomId: string;
  fromUserId: string;
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

export interface UploadSessionInfo {
  id: string;
  filename: string;
  title: string;
  totalSize: number;
  uploadedSize: number;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: number[];
  generateHls: boolean;
  status: 'uploading' | 'merging' | 'validating' | 'packaging' | 'completed' | 'failed' | 'cancelled';
  errorMessage: string | null;
  expiresAt: string;
}

export interface StorageSummary {
  usedBytes: number;
  maxBytes: number;
  availableBytes: number;
  activeUploadId: string | null;
  hasActiveMovie: boolean;
  ffmpegAvailable: boolean;
  hlsEnabled: boolean;
  chunkSize: number;
  maxUploadBytes: number;
}

export interface AuthBootstrapStatus {
  setupRequired: boolean;
  configuredViaEnv: boolean;
  userCount: number;
  user: PublicUser | null;
  partner: Pick<PublicUser, 'id' | 'displayName' | 'username'> | null;
}

export interface PlaybackEventPayload {
  roomId: string;
  position: number;
  status: PlaybackStatus;
  playbackRate: number;
  updatedAt: number;
  serverTime: number;
  seq: number;
  actorUserId: string;
  actorName: string;
  reason?: 'user' | 'buffering' | 'ready' | 'sync' | 'partner_left' | 'partner_absent' | 'ended' | 'rate';
}

export interface PlaybackBlockedPayload {
  roomId: string;
  reason: 'partner_absent';
  message: string;
}

export interface BufferEventPayload {
  roomId: string;
  userId: string;
  displayName: string;
  buffering: boolean;
  ready: boolean;
  position: number;
  waitingForBuffer: boolean;
  pausedByBufferingUserIds: string[];
  status: PlaybackStatus;
  updatedAt: number;
  serverTime: number;
  seq: number;
}

export interface PresenceEventPayload {
  roomId: string;
  userId: string;
  displayName: string;
  username: string;
  participants: RoomParticipant[];
}

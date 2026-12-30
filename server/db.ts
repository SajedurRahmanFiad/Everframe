import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { config, ensureStorageDirectories } from './config';
import type {
  ChatMessage,
  CodecInfo,
  MessageReactions,
  MovieRecord,
  PublicUser,
  SyncMode,
  PlaybackStatus,
} from '../shared/types';

export const DEFAULT_ROOM_CODE = 'cinema';

let dbInstance: DatabaseSync | null = null;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  try {
    const expected = Buffer.from(hexHash, 'hex');
    const actual = crypto.scryptSync(password, salt, expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  ensureStorageDirectories();
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS movies (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      mime_type TEXT NOT NULL,
      duration REAL NOT NULL DEFAULT 0,
      codec_info TEXT,
      hls_path TEXT,
      thumbnail_path TEXT,
      upload_status TEXT NOT NULL DEFAULT 'ready',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      room_code TEXT NOT NULL UNIQUE,
      movie_id TEXT,
      status TEXT NOT NULL DEFAULT 'paused',
      playback_position REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      sync_mode TEXT NOT NULL DEFAULT 'together',
      host_user_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (movie_id) REFERENCES movies(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      message TEXT NOT NULL,
      seen_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
      FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS message_reactions (
      message_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      emoji TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (message_id, user_id, emoji),
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS upload_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      title TEXT NOT NULL,
      total_size INTEGER NOT NULL,
      uploaded_size INTEGER NOT NULL DEFAULT 0,
      chunk_size INTEGER NOT NULL,
      total_chunks INTEGER NOT NULL,
      generate_hls INTEGER NOT NULL DEFAULT 0,
      temporary_path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'uploading',
      error_message TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages(room_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_reactions_message ON message_reactions(message_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_upload_sessions_status ON upload_sessions(status);
  `);

  // Safe migration for existing databases created before seen_at column existed
  const msgCols = db.prepare('PRAGMA table_info(messages)').all() as unknown as Array<{ name: string }>;
  if (!msgCols.some((c) => c.name === 'seen_at')) {
    db.exec('ALTER TABLE messages ADD COLUMN seen_at TEXT;');
  }

  // Always standardize rooms to together buffering mode
  db.exec("UPDATE rooms SET sync_mode = 'together' WHERE sync_mode != 'together';");

  dbInstance = db;
  syncEnvUsers(db);
  ensureDefaultRoom(db);
  return db;
}

export function hasEnvConfiguredUsers(): boolean {
  return config.envUsers.every((u) => u.username.length > 0 && u.password.length >= 6);
}

function syncEnvUsers(db: DatabaseSync): void {
  if (!hasEnvConfiguredUsers()) return;
  const now = new Date().toISOString();
  const findStmt = db.prepare('SELECT id FROM users WHERE username = ?');
  const updateStmt = db.prepare(
    'UPDATE users SET password_hash = ?, display_name = ? WHERE id = ?'
  );
  const insertStmt = db.prepare(
    'INSERT INTO users (id, username, password_hash, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  const countRow = db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number };

  db.exec('BEGIN TRANSACTION');
  try {
    for (let i = 0; i < config.envUsers.length; i += 1) {
      const envUser = config.envUsers[i];
      const existing = findStmt.get(envUser.username) as { id: string } | undefined;
      const displayName = envUser.displayName || envUser.username;
      const passwordHash = hashPassword(envUser.password);
      if (existing) {
        updateStmt.run(passwordHash, displayName, existing.id);
      } else if (countRow.count < 2) {
        const id = `user_${i + 1}`;
        insertStmt.run(id, envUser.username, passwordHash, displayName, now);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function ensureDefaultRoom(db: DatabaseSync = getDb()): RoomRow {
  const existing = db
    .prepare('SELECT * FROM rooms WHERE room_code = ?')
    .get(DEFAULT_ROOM_CODE) as unknown as RoomRow | undefined;
  if (existing) return existing;

  const id = 'room_primary';
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  db.prepare(
    `INSERT INTO rooms (id, room_code, movie_id, status, playback_position, updated_at, seq, sync_mode, host_user_id, created_at)
     VALUES (?, ?, NULL, 'paused', 0, ?, 0, 'together', NULL, ?)`
  ).run(id, DEFAULT_ROOM_CODE, nowMs, nowIso);

  return db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) as unknown as RoomRow;
}

export interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  display_name: string;
  created_at: string;
}

export interface MovieRow {
  id: string;
  title: string;
  original_filename: string;
  file_path: string;
  file_size: number;
  mime_type: string;
  duration: number;
  codec_info: string | null;
  hls_path: string | null;
  thumbnail_path: string | null;
  upload_status: 'ready' | 'processing' | 'failed';
  created_by: string;
  created_by_name?: string;
  created_at: string;
}

export interface RoomRow {
  id: string;
  room_code: string;
  movie_id: string | null;
  status: PlaybackStatus;
  playback_position: number;
  updated_at: number;
  seq: number;
  sync_mode: SyncMode;
  host_user_id: string | null;
  created_at: string;
}

export interface UploadSessionRow {
  id: string;
  user_id: string;
  filename: string;
  title: string;
  total_size: number;
  uploaded_size: number;
  chunk_size: number;
  total_chunks: number;
  generate_hls: number;
  temporary_path: string;
  status: 'uploading' | 'merging' | 'validating' | 'packaging' | 'completed' | 'failed' | 'cancelled';
  error_message: string | null;
  expires_at: string;
  created_at: string;
}

export function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
}

export function toMovieRecord(row: MovieRow): MovieRecord {
  let codecInfo: CodecInfo | null = null;
  if (row.codec_info) {
    try {
      codecInfo = JSON.parse(row.codec_info) as CodecInfo;
    } catch {
      codecInfo = null;
    }
  }
  return {
    id: row.id,
    title: row.title,
    originalFilename: row.original_filename,
    fileSize: row.file_size,
    mimeType: row.mime_type,
    duration: row.duration,
    codecInfo,
    hasHls: Boolean(row.hls_path),
    hasThumbnail: Boolean(row.thumbnail_path),
    uploadStatus: row.upload_status,
    createdBy: row.created_by,
    createdByName: row.created_by_name || 'Member',
    createdAt: row.created_at,
  };
}

export function listUsers(): UserRow[] {
  return getDb()
    .prepare('SELECT * FROM users ORDER BY created_at ASC')
    .all() as unknown as UserRow[];
}

export function getUserById(id: string): UserRow | undefined {
  return getDb()
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(id) as unknown as UserRow | undefined;
}

export function getUserByUsername(username: string): UserRow | undefined {
  return getDb()
    .prepare('SELECT * FROM users WHERE username = ?')
    .get(username) as unknown as UserRow | undefined;
}

export function listMovies(): MovieRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT m.*, u.display_name AS created_by_name
       FROM movies m
       LEFT JOIN users u ON u.id = m.created_by
       ORDER BY m.created_at DESC`
    )
    .all() as unknown as MovieRow[];
  return rows.map(toMovieRecord);
}

export function getMovieRow(movieId: string): MovieRow | undefined {
  return getDb()
    .prepare(
      `SELECT m.*, u.display_name AS created_by_name
       FROM movies m
       LEFT JOIN users u ON u.id = m.created_by
       WHERE m.id = ?`
    )
    .get(movieId) as unknown as MovieRow | undefined;
}

export function getRoomByIdOrCode(idOrCode: string): RoomRow | undefined {
  return getDb()
    .prepare('SELECT * FROM rooms WHERE id = ? OR room_code = ?')
    .get(idOrCode, idOrCode) as unknown as RoomRow | undefined;
}

export function saveRoomState(params: {
  roomId: string;
  movieId: string | null;
  status: PlaybackStatus;
  position: number;
  updatedAt: number;
  seq: number;
  syncMode: SyncMode;
  hostUserId: string | null;
}): void {
  getDb()
    .prepare(
      `UPDATE rooms
       SET movie_id = ?, status = ?, playback_position = ?, updated_at = ?, seq = ?, sync_mode = 'together', host_user_id = ?
       WHERE id = ?`
    )
    .run(
      params.movieId,
      params.status,
      params.position,
      params.updatedAt,
      params.seq,
      params.hostUserId,
      params.roomId
    );
}

export function getReactionsForMessage(messageId: string): MessageReactions {
  const rows = getDb()
    .prepare('SELECT emoji, user_id FROM message_reactions WHERE message_id = ? ORDER BY created_at ASC')
    .all(messageId) as unknown as Array<{ emoji: string; user_id: string }>;
  const map: MessageReactions = {};
  for (const row of rows) {
    if (!map[row.emoji]) map[row.emoji] = [];
    map[row.emoji].push(row.user_id);
  }
  return map;
}

export function listRoomMessages(roomId: string, limit = 150): ChatMessage[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT msg.id, msg.room_id, msg.sender_id, u.display_name AS sender_name, msg.message, msg.seen_at, msg.created_at
       FROM messages msg
       JOIN users u ON u.id = msg.sender_id
       WHERE msg.room_id = ?
       ORDER BY msg.created_at DESC
       LIMIT ?`
    )
    .all(roomId, limit) as unknown as Array<{
    id: string;
    room_id: string;
    sender_id: string;
    sender_name: string;
    message: string;
    seen_at: string | null;
    created_at: string;
  }>;

  if (rows.length === 0) return [];

  const reactionRows = db
    .prepare(
      `SELECT r.message_id, r.emoji, r.user_id
       FROM message_reactions r
       JOIN messages m ON m.id = r.message_id
       WHERE m.room_id = ?
       ORDER BY r.created_at ASC`
    )
    .all(roomId) as unknown as Array<{ message_id: string; emoji: string; user_id: string }>;

  const reactionsByMessage = new Map<string, MessageReactions>();
  for (const rr of reactionRows) {
    let map = reactionsByMessage.get(rr.message_id);
    if (!map) {
      map = {};
      reactionsByMessage.set(rr.message_id, map);
    }
    if (!map[rr.emoji]) map[rr.emoji] = [];
    map[rr.emoji].push(rr.user_id);
  }

  return rows.reverse().map((r) => ({
    id: r.id,
    roomId: r.room_id,
    senderId: r.sender_id,
    senderName: r.sender_name,
    message: r.message,
    createdAt: r.created_at,
    seenAt: r.seen_at,
    reactions: reactionsByMessage.get(r.id) || {},
  }));
}

export function insertChatMessage(roomId: string, senderId: string, message: string): ChatMessage {
  const id = `msg_${crypto.randomUUID()}`;
  const createdAt = new Date().toISOString();
  getDb()
    .prepare(
      'INSERT INTO messages (id, room_id, sender_id, message, seen_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)'
    )
    .run(id, roomId, senderId, message, createdAt);
  const user = getUserById(senderId);
  return {
    id,
    roomId,
    senderId,
    senderName: user?.display_name || 'Member',
    message,
    createdAt,
    seenAt: null,
    reactions: {},
  };
}

export function markMessagesSeen(roomId: string, viewerUserId: string): { seenAt: string; messageIds: string[] } {
  const db = getDb();
  const unseen = db
    .prepare(
      'SELECT id FROM messages WHERE room_id = ? AND sender_id != ? AND seen_at IS NULL'
    )
    .all(roomId, viewerUserId) as unknown as Array<{ id: string }>;

  if (unseen.length === 0) {
    return { seenAt: new Date().toISOString(), messageIds: [] };
  }

  const seenAt = new Date().toISOString();
  const update = db.prepare('UPDATE messages SET seen_at = ? WHERE id = ?');
  db.exec('BEGIN TRANSACTION');
  try {
    for (const row of unseen) {
      update.run(seenAt, row.id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { seenAt, messageIds: unseen.map((r) => r.id) };
}

export function toggleMessageReaction(
  roomId: string,
  messageId: string,
  userId: string,
  emoji: string
): MessageReactions | null {
  const db = getDb();
  const msg = db
    .prepare('SELECT id FROM messages WHERE id = ? AND room_id = ?')
    .get(messageId, roomId) as unknown as { id: string } | undefined;
  if (!msg) return null;

  const existing = db
    .prepare('SELECT 1 FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
    .get(messageId, userId, emoji);

  if (existing) {
    db.prepare('DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(
      messageId,
      userId,
      emoji
    );
  } else {
    db.prepare(
      'INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)'
    ).run(messageId, userId, emoji, new Date().toISOString());
  }

  return getReactionsForMessage(messageId);
}

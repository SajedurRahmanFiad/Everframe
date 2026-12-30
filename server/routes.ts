import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  clearSessionCookie,
  createSession,
  csrfProtection,
  deleteSessionByHash,
  recordLoginFailure,
  requireAuth,
  setSessionCookie,
  authenticateCookieHeader,
  type AuthenticatedRequest,
} from './auth';
import { config, getStorageUsedBytes, isValidId, resolveInside } from './config';
import {
  DEFAULT_ROOM_CODE,
  ensureDefaultRoom,
  getDb,
  getMovieRow,
  getRoomByIdOrCode,
  getUserByUsername,
  hasEnvConfiguredUsers,
  hashPassword,
  listMovies,
  listRoomMessages,
  listUsers,
  toMovieRecord,
  toPublicUser,
  verifyPassword,
  type UploadSessionRow,
} from './db';
import { detectMediaBinaries } from './media';
import {
  cancelUploadSession,
  createUploadSession,
  deleteMovieAndAssets,
  finalizeUploadSession,
  getActiveUploadSession,
  toUploadSessionInfo,
  writeUploadChunk,
} from './uploads';
import type { RealtimeHub } from './socket';
import type { AuthBootstrapStatus, StorageSummary } from '../shared/types';

const setupSchema = z.object({
  user1: z.object({
    username: z.string().trim().min(2).max(50).regex(/^[a-zA-Z0-9._@-]+$/),
    displayName: z.string().trim().min(1).max(60),
    password: z.string().min(6).max(128),
  }),
  user2: z.object({
    username: z.string().trim().min(2).max(50).regex(/^[a-zA-Z0-9._@-]+$/),
    displayName: z.string().trim().min(1).max(60),
    password: z.string().min(6).max(128),
  }),
}).refine((d) => d.user1.username.toLowerCase() !== d.user2.username.toLowerCase(), {
  message: 'Both accounts must use different usernames.',
});

const loginSchema = z.object({
  username: z.string().trim().min(1).max(80),
  password: z.string().min(1).max(128),
});

const initUploadSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  title: z.string().trim().max(120).optional(),
  totalSize: z.number().int().positive(),
  generateHls: z.boolean().optional(),
});

const createRoomSchema = z.object({
  movieId: z.string().min(1).max(80).nullable().optional(),
  syncMode: z.enum(['together']).optional(),
});

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string') return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function getHlsMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.m3u8') return 'application/vnd.apple.mpegurl';
  if (ext === '.m4s') return 'video/iso.segment';
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.ts') return 'video/mp2t';
  return 'application/octet-stream';
}

function streamFileWithRange(req: Request, res: Response, filePath: string, contentType: string): void {
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Media file not found on disk.' });
    return;
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (!range) {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    req.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!match) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    res.status(416).end();
    return;
  }

  let start = match[1] ? Number.parseInt(match[1], 10) : 0;
  let end = match[2] ? Number.parseInt(match[2], 10) : fileSize - 1;

  if (!match[1] && match[2]) {
    // Suffix byte range: bytes=-500
    const suffix = Number.parseInt(match[2], 10);
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  }

  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= fileSize || end < start) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    res.status(416).end();
    return;
  }

  end = Math.min(end, fileSize - 1);
  const chunkLength = end - start + 1;

  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': chunkLength,
    'Content-Type': contentType,
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });
  req.on('close', () => stream.destroy());
  stream.pipe(res);
}

export function createApiRouter(hub: RealtimeHub): express.Router {
  const router = express.Router();

  // CSRF / Origin validation on state-changing requests
  router.use(csrfProtection);

  // ---- Health / Auth ----

  router.get('/auth/me', (req: Request, res: Response) => {
    const users = listUsers();
    const auth = authenticateCookieHeader(req.headers.cookie);
    const partnerRow = auth ? users.find((u) => u.id !== auth.user.id) : undefined;
    const payload: AuthBootstrapStatus = {
      setupRequired: users.length === 0 && !hasEnvConfiguredUsers(),
      configuredViaEnv: hasEnvConfiguredUsers(),
      userCount: users.length,
      user: auth ? auth.user : null,
      partner: partnerRow
        ? { id: partnerRow.id, displayName: partnerRow.display_name, username: partnerRow.username }
        : null,
    };
    res.json(payload);
  });

  // One-time setup when no accounts are configured via env vars or database yet
  router.post('/auth/setup', express.json({ limit: '16kb' }), (req: Request, res: Response) => {
    const existingUsers = listUsers();
    if (existingUsers.length > 0 || hasEnvConfiguredUsers()) {
      res.status(403).json({ error: 'Authorized accounts have already been configured.' });
      return;
    }

    const parsed = setupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid account details.' });
      return;
    }

    const db = getDb();
    const now = new Date().toISOString();
    const { user1, user2 } = parsed.data;

    db.exec('BEGIN TRANSACTION');
    try {
      const insert = db.prepare(
        'INSERT INTO users (id, username, password_hash, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
      );
      insert.run('user_1', user1.username, hashPassword(user1.password), user1.displayName, now);
      insert.run('user_2', user2.username, hashPassword(user2.password), user2.displayName, now);
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
      res.status(409).json({ error: 'Could not initialize accounts. They may already exist.' });
      return;
    }

    const createdUser1 = getUserByUsername(user1.username);
    if (!createdUser1) {
      res.status(500).json({ error: 'Account setup failed.' });
      return;
    }

    const session = createSession(createdUser1.id);
    setSessionCookie(req, res, session.rawToken, session.maxAgeSeconds);
    res.status(201).json({
      user: toPublicUser(createdUser1),
      partner: { id: 'user_2', username: user2.username, displayName: user2.displayName },
    });
  });

  router.post('/auth/login', express.json({ limit: '16kb' }), (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const rate = checkLoginRateLimit(ip);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Too many failed sign-in attempts. Please wait a few minutes.' });
      return;
    }

    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please enter both username and password.' });
      return;
    }

    const userRow = getUserByUsername(parsed.data.username);
    if (!userRow || !verifyPassword(parsed.data.password, userRow.password_hash)) {
      recordLoginFailure(ip);
      res.status(401).json({ error: 'Incorrect username or password.' });
      return;
    }

    clearLoginFailures(ip);
    const session = createSession(userRow.id);
    setSessionCookie(req, res, session.rawToken, session.maxAgeSeconds);

    const partnerRow = listUsers().find((u) => u.id !== userRow.id);
    res.json({
      user: toPublicUser(userRow),
      partner: partnerRow
        ? { id: partnerRow.id, displayName: partnerRow.display_name, username: partnerRow.username }
        : null,
    });
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    const auth = authenticateCookieHeader(req.headers.cookie);
    if (auth) {
      deleteSessionByHash(auth.tokenHash);
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // ---- Protected routes below ----
  router.use(requireAuth);

  router.get('/system/storage', async (_req: Request, res: Response) => {
    const usedBytes = getStorageUsedBytes();
    const bins = await detectMediaBinaries();
    const activeUpload = getActiveUploadSession();
    const summary: StorageSummary = {
      usedBytes,
      maxBytes: config.maxStorageBytes,
      availableBytes: Math.max(0, config.maxStorageBytes - usedBytes),
      activeUploadId: activeUpload?.id || null,
      hasActiveMovie: listMovies().length > 0,
      ffmpegAvailable: bins.ffmpeg,
      hlsEnabled: config.enableHlsPackaging && bins.ffmpeg,
      chunkSize: config.chunkSizeBytes,
      maxUploadBytes: config.maxUploadBytes,
    };
    res.json(summary);
  });

  // ---- Movies ----

  router.get('/movies', (_req: Request, res: Response) => {
    res.json({ movies: listMovies() });
  });

  router.get('/movies/:id', (req: Request, res: Response) => {
    const movieId = req.params.id;
    if (!isValidId(movieId)) {
      res.status(400).json({ error: 'Invalid movie ID.' });
      return;
    }
    const row = getMovieRow(movieId);
    if (!row) {
      res.status(404).json({ error: 'Movie not found.' });
      return;
    }
    res.json({ movie: toMovieRecord(row) });
  });

  router.get('/movies/:id/thumbnail', (req: Request, res: Response) => {
    const movieId = req.params.id;
    if (!isValidId(movieId)) {
      res.status(400).end();
      return;
    }
    const row = getMovieRow(movieId);
    if (!row || !row.thumbnail_path) {
      res.status(404).end();
      return;
    }
    try {
      const thumbPath = resolveInside(config.dirs.thumbnails, path.basename(row.thumbnail_path));
      if (!fs.existsSync(thumbPath)) {
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      const stream = fs.createReadStream(thumbPath);
      req.on('close', () => stream.destroy());
      stream.pipe(res);
    } catch {
      res.status(400).end();
    }
  });

  router.delete('/movies/:id', (req: Request, res: Response) => {
    const movieId = req.params.id;
    const result = deleteMovieAndAssets(movieId);
    if (!result.deleted) {
      res.status(result.statusCode || 400).json({ error: result.error || 'Could not delete movie.' });
      return;
    }
    hub.emitMovieDeleted(movieId);
    res.json({ ok: true, movieId });
  });

  // ---- Resumable Chunked Uploads ----

  router.get('/uploads/active', (_req: Request, res: Response) => {
    const active = getActiveUploadSession();
    res.json({ session: active ? toUploadSessionInfo(active) : null });
  });

  router.post('/uploads', express.json({ limit: '16kb' }), (req: AuthenticatedRequest, res: Response) => {
    const parsed = initUploadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid upload metadata.' });
      return;
    }
    const result = createUploadSession({
      userId: req.user!.id,
      filename: parsed.data.filename,
      title: parsed.data.title,
      totalSize: parsed.data.totalSize,
      generateHls: parsed.data.generateHls,
    });
    if (result.error || !result.session) {
      res.status(result.statusCode || 400).json({ error: result.error || 'Unable to create upload session.' });
      return;
    }
    res.status(201).json({ session: result.session });
  });

  router.put('/uploads/:id/chunks/:chunkIndex', async (req: AuthenticatedRequest, res: Response) => {
    const chunkIndex = Number.parseInt(req.params.chunkIndex, 10);
    const result = await writeUploadChunk(req.params.id, req.user!.id, chunkIndex, req);
    if (result.error) {
      res.status(result.statusCode || 400).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      chunkIndex,
      chunkBytes: result.chunkBytes,
      uploadedSize: result.uploadedSize,
    });
  });

  router.get('/uploads/:id/status', (req: AuthenticatedRequest, res: Response) => {
    const uploadId = req.params.id;
    if (!isValidId(uploadId)) {
      res.status(400).json({ error: 'Invalid upload ID.' });
      return;
    }
    const row = getDb()
      .prepare('SELECT * FROM upload_sessions WHERE id = ?')
      .get(uploadId) as UploadSessionRow | undefined;
    if (!row) {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }
    if (row.user_id !== req.user!.id) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    res.json({ session: toUploadSessionInfo(row) });
  });

  router.post('/uploads/:id/complete', async (req: AuthenticatedRequest, res: Response) => {
    const uploadId = req.params.id;
    const result = await finalizeUploadSession(uploadId, req.user!.id, (status) => {
      hub.io.to('app:global').emit('upload:status', { uploadId, status });
    });
    if (result.error || !result.movie) {
      res.status(result.statusCode || 400).json({ error: result.error || 'Failed to finalize upload.' });
      return;
    }
    hub.emitMovieUploaded(result.movie);
    res.status(201).json({ movie: result.movie });
  });

  router.delete('/uploads/:id', (req: AuthenticatedRequest, res: Response) => {
    const result = cancelUploadSession(req.params.id, req.user!.id);
    if (!result.ok) {
      res.status(result.statusCode || 400).json({ error: result.error || 'Unable to cancel upload.' });
      return;
    }
    res.json({ ok: true });
  });

  // ---- Rooms ----

  router.post('/rooms', express.json({ limit: '16kb' }), (req: Request, res: Response) => {
    const parsed = createRoomSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid room configuration.' });
      return;
    }
    const room = ensureDefaultRoom();
    if (parsed.data.movieId !== undefined && parsed.data.movieId !== null) {
      if (!getMovieRow(parsed.data.movieId)) {
        res.status(404).json({ error: 'Movie not found.' });
        return;
      }
      getDb().prepare('UPDATE rooms SET movie_id = ?, updated_at = ? WHERE id = ?').run(
        parsed.data.movieId,
        Date.now(),
        room.id
      );
    }
    res.json({ room: hub.getRoomStatePayload() });
  });

  router.get('/rooms/:id', (req: Request, res: Response) => {
    const target = req.params.id === 'default' ? DEFAULT_ROOM_CODE : req.params.id;
    const room = getRoomByIdOrCode(target);
    if (!room) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }
    res.json({
      room: hub.getRoomStatePayload(),
      messages: listRoomMessages(room.id),
    });
  });

  router.post('/rooms/:id/join', (req: Request, res: Response) => {
    const target = req.params.id === 'default' ? DEFAULT_ROOM_CODE : req.params.id;
    const room = getRoomByIdOrCode(target);
    if (!room) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }
    res.json({
      room: hub.getRoomStatePayload(),
      messages: listRoomMessages(room.id),
    });
  });

  router.delete('/rooms/:id/leave', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // ---- Private Media Streaming (HTTP Range 206) ----

  router.get('/stream/:movieId', (req: Request, res: Response) => {
    const movieId = req.params.movieId;
    if (!isValidId(movieId)) {
      res.status(400).json({ error: 'Invalid movie ID.' });
      return;
    }
    const row = getMovieRow(movieId);
    if (!row) {
      res.status(404).json({ error: 'Movie not found.' });
      return;
    }
    try {
      const safePath = resolveInside(config.dirs.movies, path.basename(row.file_path));
      streamFileWithRange(req, res, safePath, row.mime_type || 'video/mp4');
    } catch {
      res.status(400).json({ error: 'Invalid media reference.' });
    }
  });

  // ---- Private HLS Segment Streaming ----

  router.get('/hls/:movieId/:filename', (req: Request, res: Response) => {
    const { movieId, filename } = req.params;
    if (!isValidId(movieId) || !/^[a-zA-Z0-9._-]{1,80}$/.test(filename)) {
      res.status(400).json({ error: 'Invalid HLS request.' });
      return;
    }
    const row = getMovieRow(movieId);
    if (!row || !row.hls_path) {
      res.status(404).json({ error: 'HLS stream is not available for this movie.' });
      return;
    }
    try {
      const hlsDir = resolveInside(config.dirs.hls, movieId);
      const targetFile = resolveInside(hlsDir, filename);
      streamFileWithRange(req, res, targetFile, getHlsMimeType(filename));
    } catch {
      res.status(400).json({ error: 'Invalid HLS path.' });
    }
  });

  return router;
}

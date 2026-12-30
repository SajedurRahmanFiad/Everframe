import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import { config, getStorageUsedBytes, isValidId, resolveInside } from './config';
import {
  DEFAULT_ROOM_CODE,
  getDb,
  getMovieRow,
  getRoomByIdOrCode,
  listMovies,
  toMovieRecord,
  type UploadSessionRow,
} from './db';
import { generateHlsStreamCopy, generateThumbnail, inspectUploadedVideo } from './media';
import type { MovieRecord, UploadSessionInfo } from '../shared/types';
import { deriveMovieTitle } from '../shared/format';

// Single active upload/processing lock for 1 GB VPS safety
let activeProcessingUploadId: string | null = null;

export function isAnyUploadProcessing(): boolean {
  return activeProcessingUploadId !== null;
}

export function getActiveUploadSession(): UploadSessionRow | undefined {
  const row = getDb()
    .prepare(
      `SELECT * FROM upload_sessions
       WHERE status IN ('uploading', 'merging', 'validating', 'packaging')
       ORDER BY created_at DESC LIMIT 1`
    )
    .get() as UploadSessionRow | undefined;
  return row;
}

function getUploadedChunksList(sessionDir: string, totalChunks: number): { indices: number[]; totalBytes: number } {
  if (!fs.existsSync(sessionDir)) return { indices: [], totalBytes: 0 };
  const indices: number[] = [];
  let totalBytes = 0;
  for (let i = 0; i < totalChunks; i += 1) {
    const chunkPath = path.join(sessionDir, `chunk_${i}.part`);
    if (fs.existsSync(chunkPath)) {
      try {
        const stat = fs.statSync(chunkPath);
        if (stat.size > 0) {
          indices.push(i);
          totalBytes += stat.size;
        }
      } catch {
        // Ignore transiently removed file
      }
    }
  }
  return { indices, totalBytes };
}

export function toUploadSessionInfo(row: UploadSessionRow): UploadSessionInfo {
  const { indices, totalBytes } = getUploadedChunksList(row.temporary_path, row.total_chunks);
  return {
    id: row.id,
    filename: row.filename,
    title: row.title,
    totalSize: row.total_size,
    uploadedSize: row.status === 'uploading' ? totalBytes : row.uploaded_size,
    chunkSize: row.chunk_size,
    totalChunks: row.total_chunks,
    uploadedChunks: indices,
    generateHls: Boolean(row.generate_hls),
    status: row.status,
    errorMessage: row.error_message,
    expiresAt: row.expires_at,
  };
}

function sanitizeOriginalFilename(raw: string): string {
  const base = path.basename(raw).replace(/[^\w.\- ()[\]]+/g, '_').trim();
  return base.slice(0, 180) || 'movie.mp4';
}

export function createUploadSession(params: {
  userId: string;
  filename: string;
  title?: string;
  totalSize: number;
  generateHls?: boolean;
}): { session?: UploadSessionInfo; error?: string; statusCode?: number } {
  const filename = sanitizeOriginalFilename(params.filename);
  const ext = path.extname(filename).toLowerCase();

  if (!['.mp4', '.m4v'].includes(ext)) {
    return {
      statusCode: 400,
      error: `Unsupported file format (${ext || 'unknown'}). Upload an MP4 file encoded with H.264 video and AAC audio.`,
    };
  }

  if (!Number.isFinite(params.totalSize) || params.totalSize <= 0) {
    return { statusCode: 400, error: 'File appears to be empty.' };
  }

  if (params.totalSize > config.maxUploadBytes) {
    return { statusCode: 413, error: 'File exceeds the maximum allowed upload size.' };
  }

  // Only one active movie stored by default — prevent silent overwrite
  const existingMovies = listMovies();
  if (existingMovies.length > 0) {
    const duplicate = existingMovies.find(
      (m) => m.originalFilename.toLowerCase() === filename.toLowerCase() && m.fileSize === params.totalSize
    );
    if (duplicate) {
      return {
        statusCode: 409,
        error: `"${duplicate.title}" is already uploaded in your library.`,
      };
    }
    return {
      statusCode: 409,
      error: 'A movie is already stored in your private cinema. Delete the current movie before uploading a new one.',
    };
  }

  // Check if there is an existing resumable session for the exact same file by this user
  const db = getDb();
  const existingActive = getActiveUploadSession();
  if (existingActive) {
    if (
      existingActive.user_id === params.userId &&
      existingActive.filename.toLowerCase() === filename.toLowerCase() &&
      existingActive.total_size === params.totalSize &&
      existingActive.status === 'uploading' &&
      new Date(existingActive.expires_at).getTime() > Date.now()
    ) {
      return { session: toUploadSessionInfo(existingActive) };
    }
    return {
      statusCode: 409,
      error: 'Another upload is currently in progress. Finish or cancel it before starting a new one.',
    };
  }

  // Storage quota check (include extra 10% headroom if HLS copy is requested? HLS duplicates media bytes!)
  const requiredBytes = params.generateHls && config.enableHlsPackaging
    ? Math.ceil(params.totalSize * 2.05)
    : params.totalSize;
  const usedBytes = getStorageUsedBytes();
  if (usedBytes + requiredBytes > config.maxStorageBytes) {
    return {
      statusCode: 507,
      error: params.generateHls
        ? 'Insufficient storage for both the MP4 file and an HLS copy. Try disabling optional HLS packaging.'
        : 'Insufficient storage space available on the server for this movie.',
    };
  }

  const id = `upl_${crypto.randomBytes(12).toString('hex')}`;
  const chunkSize = config.chunkSizeBytes;
  const totalChunks = Math.ceil(params.totalSize / chunkSize);
  const temporaryPath = resolveInside(config.dirs.uploads, id);
  fs.mkdirSync(temporaryPath, { recursive: true });

  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.uploadTtlHours * 3600 * 1000).toISOString();
  const title = (params.title?.trim() || deriveMovieTitle(filename)).slice(0, 120);

  db.prepare(
    `INSERT INTO upload_sessions
      (id, user_id, filename, title, total_size, uploaded_size, chunk_size, total_chunks, generate_hls, temporary_path, status, error_message, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'uploading', NULL, ?, ?)`
  ).run(
    id,
    params.userId,
    filename,
    title,
    params.totalSize,
    chunkSize,
    totalChunks,
    params.generateHls && config.enableHlsPackaging ? 1 : 0,
    temporaryPath,
    expiresAt,
    now.toISOString()
  );

  const row = db.prepare('SELECT * FROM upload_sessions WHERE id = ?').get(id) as unknown as UploadSessionRow;
  return { session: toUploadSessionInfo(row) };
}

export async function writeUploadChunk(
  uploadId: string,
  userId: string,
  chunkIndex: number,
  req: Request
): Promise<{ uploadedSize?: number; chunkBytes?: number; error?: string; statusCode?: number }> {
  if (!isValidId(uploadId)) {
    return { statusCode: 400, error: 'Invalid upload session identifier.' };
  }

  const db = getDb();
  const row = db.prepare('SELECT * FROM upload_sessions WHERE id = ?').get(uploadId) as UploadSessionRow | undefined;
  if (!row) {
    return { statusCode: 404, error: 'Upload session not found.' };
  }
  if (row.user_id !== userId) {
    return { statusCode: 403, error: 'You are not authorized to modify this upload session.' };
  }
  if (row.status !== 'uploading') {
    return { statusCode: 409, error: `Upload session is currently ${row.status}.` };
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= row.total_chunks) {
    return { statusCode: 400, error: 'Invalid chunk index.' };
  }

  const maxChunkBytes = row.chunk_size + 1024;
  const sessionDir = resolveInside(config.dirs.uploads, path.basename(row.temporary_path));
  fs.mkdirSync(sessionDir, { recursive: true });
  const targetPath = resolveInside(sessionDir, `chunk_${chunkIndex}.part`);
  const tmpPath = `${targetPath}.incoming`;

  let bytesWritten = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      const writeStream = fs.createWriteStream(tmpPath);
      let aborted = false;

      const fail = (err: Error) => {
        if (aborted) return;
        aborted = true;
        writeStream.destroy();
        fs.rmSync(tmpPath, { force: true });
        reject(err);
      };

      req.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.length;
        if (bytesWritten > maxChunkBytes) {
          fail(new Error('Chunk exceeds allowed chunk size.'));
        }
      });

      req.on('error', (err) => fail(err));
      writeStream.on('error', (err) => fail(err));
      writeStream.on('finish', () => {
        if (!aborted) resolve();
      });

      req.pipe(writeStream);
    });

    if (bytesWritten === 0) {
      fs.rmSync(tmpPath, { force: true });
      return { statusCode: 400, error: 'Received an empty chunk.' };
    }

    fs.renameSync(tmpPath, targetPath);

    const { totalBytes } = getUploadedChunksList(sessionDir, row.total_chunks);
    db.prepare('UPDATE upload_sessions SET uploaded_size = ? WHERE id = ?').run(totalBytes, uploadId);

    return { uploadedSize: totalBytes, chunkBytes: bytesWritten };
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    return { statusCode: 400, error: err instanceof Error ? err.message : 'Failed to write upload chunk.' };
  }
}

async function mergeChunksToFile(sessionDir: string, totalChunks: number, outputFilePath: string): Promise<number> {
  const out = fs.createWriteStream(outputFilePath);
  let totalWritten = 0;

  try {
    for (let i = 0; i < totalChunks; i += 1) {
      const chunkPath = resolveInside(sessionDir, `chunk_${i}.part`);
      if (!fs.existsSync(chunkPath)) {
        throw new Error(`Missing chunk ${i + 1} of ${totalChunks}. Please retry or resume the upload.`);
      }
      await new Promise<void>((resolve, reject) => {
        const readStream = fs.createReadStream(chunkPath);
        readStream.on('data', (chunk) => {
          totalWritten += chunk.length;
        });
        readStream.on('error', reject);
        readStream.on('end', resolve);
        readStream.pipe(out, { end: false });
      });
    }
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve());
      out.on('error', reject);
    });
    return totalWritten;
  } catch (err) {
    out.destroy();
    fs.rmSync(outputFilePath, { force: true });
    throw err;
  }
}

export async function finalizeUploadSession(
  uploadId: string,
  userId: string,
  onStatus?: (status: UploadSessionInfo['status']) => void
): Promise<{ movie?: MovieRecord; error?: string; statusCode?: number }> {
  if (!isValidId(uploadId)) {
    return { statusCode: 400, error: 'Invalid upload session identifier.' };
  }

  const db = getDb();
  const row = db.prepare('SELECT * FROM upload_sessions WHERE id = ?').get(uploadId) as UploadSessionRow | undefined;
  if (!row) {
    return { statusCode: 404, error: 'Upload session not found.' };
  }
  if (row.user_id !== userId) {
    return { statusCode: 403, error: 'You are not authorized to complete this upload.' };
  }
  if (row.status !== 'uploading') {
    return { statusCode: 409, error: `Upload is already ${row.status}.` };
  }
  if (activeProcessingUploadId) {
    return { statusCode: 409, error: 'Another movie is currently being processed. Please wait.' };
  }

  activeProcessingUploadId = uploadId;
  const movieId = `mov_${crypto.randomBytes(10).toString('hex')}`;
  const ext = path.extname(row.filename).toLowerCase() === '.m4v' ? '.m4v' : '.mp4';
  const finalMoviePath = resolveInside(config.dirs.movies, `${movieId}${ext}`);
  const sessionDir = resolveInside(config.dirs.uploads, path.basename(row.temporary_path));
  const thumbPath = resolveInside(config.dirs.thumbnails, `${movieId}.jpg`);
  const hlsDir = resolveInside(config.dirs.hls, movieId);

  const setStatus = (status: UploadSessionInfo['status'], errorMessage: string | null = null) => {
    db.prepare('UPDATE upload_sessions SET status = ?, error_message = ? WHERE id = ?').run(
      status,
      errorMessage,
      uploadId
    );
    onStatus?.(status);
  };

  try {
    setStatus('merging');
    const mergedSize = await mergeChunksToFile(sessionDir, row.total_chunks, finalMoviePath);
    if (mergedSize !== row.total_size) {
      throw new Error(
        `File size mismatch after merging (expected ${row.total_size} bytes, got ${mergedSize} bytes).`
      );
    }

    setStatus('validating');
    const inspection = await inspectUploadedVideo(finalMoviePath, row.filename);
    if (!inspection.valid) {
      throw new Error(inspection.error || 'Uploaded video failed format validation.');
    }

    // Generate lightweight thumbnail (best-effort)
    const hasThumb = await generateThumbnail(finalMoviePath, thumbPath, inspection.duration);

    // Optional HLS stream-copy segmentation (no re-encoding!)
    let hlsPlaylistPath: string | null = null;
    if (row.generate_hls && config.enableHlsPackaging) {
      setStatus('packaging');
      hlsPlaylistPath = await generateHlsStreamCopy(finalMoviePath, hlsDir);
    }

    const nowIso = new Date().toISOString();
    const room = getRoomByIdOrCode(DEFAULT_ROOM_CODE);

    db.exec('BEGIN TRANSACTION');
    try {
      db.prepare(
        `INSERT INTO movies
          (id, title, original_filename, file_path, file_size, mime_type, duration, codec_info, hls_path, thumbnail_path, upload_status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`
      ).run(
        movieId,
        row.title,
        row.filename,
        finalMoviePath,
        mergedSize,
        ext === '.m4v' ? 'video/x-m4v' : 'video/mp4',
        inspection.duration,
        JSON.stringify(inspection.codecInfo),
        hlsPlaylistPath,
        hasThumb ? thumbPath : null,
        userId,
        nowIso
      );

      db.prepare("UPDATE upload_sessions SET status = 'completed', uploaded_size = ?, error_message = NULL WHERE id = ?").run(
        mergedSize,
        uploadId
      );

      if (room) {
        db.prepare(
          "UPDATE rooms SET movie_id = ?, status = 'paused', playback_position = 0, updated_at = ?, seq = seq + 1 WHERE id = ?"
        ).run(movieId, Date.now(), room.id);
      }

      db.exec('COMMIT');
    } catch (txErr) {
      db.exec('ROLLBACK');
      throw txErr;
    }

    fs.rmSync(sessionDir, { recursive: true, force: true });
    onStatus?.('completed');

    const movieRow = getMovieRow(movieId);
    if (!movieRow) {
      throw new Error('Movie could not be retrieved after saving.');
    }
    return { movie: toMovieRecord(movieRow) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to process uploaded movie.';
    fs.rmSync(finalMoviePath, { force: true });
    fs.rmSync(thumbPath, { force: true });
    fs.rmSync(hlsDir, { recursive: true, force: true });
    fs.rmSync(sessionDir, { recursive: true, force: true });
    setStatus('failed', message);
    return { statusCode: 422, error: message };
  } finally {
    if (activeProcessingUploadId === uploadId) {
      activeProcessingUploadId = null;
    }
  }
}

export function cancelUploadSession(uploadId: string, userId: string): { ok: boolean; error?: string; statusCode?: number } {
  if (!isValidId(uploadId)) {
    return { ok: false, statusCode: 400, error: 'Invalid upload session identifier.' };
  }
  const db = getDb();
  const row = db.prepare('SELECT * FROM upload_sessions WHERE id = ?').get(uploadId) as UploadSessionRow | undefined;
  if (!row) {
    return { ok: false, statusCode: 404, error: 'Upload session not found.' };
  }
  if (row.user_id !== userId) {
    return { ok: false, statusCode: 403, error: 'You are not authorized to cancel this upload.' };
  }
  if (activeProcessingUploadId === uploadId) {
    return { ok: false, statusCode: 409, error: 'Upload is currently finalizing and cannot be cancelled.' };
  }

  try {
    const sessionDir = resolveInside(config.dirs.uploads, path.basename(row.temporary_path));
    fs.rmSync(sessionDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup issues
  }

  db.prepare("UPDATE upload_sessions SET status = 'cancelled' WHERE id = ?").run(uploadId);
  return { ok: true };
}

export function deleteMovieAndAssets(movieId: string): { deleted: boolean; error?: string; statusCode?: number } {
  if (!isValidId(movieId)) {
    return { deleted: false, statusCode: 400, error: 'Invalid movie identifier.' };
  }
  if (activeProcessingUploadId || getActiveUploadSession()) {
    return {
      deleted: false,
      statusCode: 409,
      error: 'Wait until the active upload finishes or cancel it before deleting a movie.',
    };
  }

  const db = getDb();
  const movie = getMovieRow(movieId);
  if (!movie) {
    return { deleted: false, statusCode: 404, error: 'Movie not found.' };
  }

  // Delete database references atomically
  db.exec('BEGIN TRANSACTION');
  try {
    db.prepare(
      "UPDATE rooms SET movie_id = NULL, status = 'paused', playback_position = 0, updated_at = ?, seq = seq + 1 WHERE movie_id = ?"
    ).run(Date.now(), movieId);
    db.prepare('DELETE FROM movies WHERE id = ?').run(movieId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // Clean up files strictly inside managed storage dirs
  try {
    const moviePath = resolveInside(config.dirs.movies, path.basename(movie.file_path));
    fs.rmSync(moviePath, { force: true });
  } catch {
    // ignore missing file
  }

  if (movie.thumbnail_path) {
    try {
      const thumbPath = resolveInside(config.dirs.thumbnails, path.basename(movie.thumbnail_path));
      fs.rmSync(thumbPath, { force: true });
    } catch {
      // ignore
    }
  }

  try {
    const hlsDir = resolveInside(config.dirs.hls, movieId);
    fs.rmSync(hlsDir, { recursive: true, force: true });
  } catch {
    // ignore
  }

  return { deleted: true };
}

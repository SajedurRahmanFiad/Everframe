import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const dataDir = path.resolve(process.env.DATA_DIR || './data');

export const config = {
  port: parsePositiveInt(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  appUrl: process.env.APP_URL || '',
  dataDir,
  dirs: {
    movies: path.join(dataDir, 'movies'),
    hls: path.join(dataDir, 'hls'),
    thumbnails: path.join(dataDir, 'thumbnails'),
    uploads: path.join(dataDir, 'uploads'),
    database: path.join(dataDir, 'database'),
  },
  dbPath: path.join(dataDir, 'database', 'private-together.sqlite'),
  maxStorageBytes: parsePositiveInt(process.env.MAX_STORAGE_BYTES, 4 * 1024 * 1024 * 1024),
  maxUploadBytes: parsePositiveInt(process.env.MAX_UPLOAD_BYTES, 3 * 1024 * 1024 * 1024),
  chunkSizeBytes: parsePositiveInt(process.env.UPLOAD_CHUNK_BYTES, 2 * 1024 * 1024),
  sessionTtlHours: parsePositiveInt(process.env.SESSION_TTL_HOURS, 168),
  uploadTtlHours: 24,
  movieRetentionHours: parseNonNegativeInt(process.env.MOVIE_RETENTION_HOURS, 0),
  enableHlsPackaging: (process.env.ENABLE_HLS_PACKAGING ?? 'true').toLowerCase() !== 'false',
  sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  envUsers: [
    {
      username: (process.env.USER1_USERNAME || '').trim(),
      password: process.env.USER1_PASSWORD || '',
      displayName: (process.env.USER1_DISPLAY_NAME || '').trim(),
    },
    {
      username: (process.env.USER2_USERNAME || '').trim(),
      password: process.env.USER2_PASSWORD || '',
      displayName: (process.env.USER2_DISPLAY_NAME || '').trim(),
    },
  ],
};

export function ensureStorageDirectories(): void {
  Object.values(config.dirs).forEach((dir) => {
    fs.mkdirSync(dir, { recursive: true });
  });
}

/**
 * Resolves a filename or relative path strictly inside `baseDir`.
 * Throws if the resolved path attempts to escape `baseDir`.
 */
export function resolveInside(baseDir: string, relativePath: string): string {
  const normalizedBase = path.resolve(baseDir);
  if (!relativePath || relativePath.includes('\0')) {
    throw new Error('Invalid path');
  }
  const resolved = path.resolve(normalizedBase, relativePath);
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Path traversal rejected');
  }
  return resolved;
}

export function isValidId(value: string): boolean {
  return /^[a-zA-Z0-9_-]{6,80}$/.test(value);
}

export function getDirectorySizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += getDirectorySizeBytes(full);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // Ignore transiently removed files
      }
    }
  }
  return total;
}

export function getStorageUsedBytes(): number {
  return (
    getDirectorySizeBytes(config.dirs.movies) +
    getDirectorySizeBytes(config.dirs.hls) +
    getDirectorySizeBytes(config.dirs.thumbnails) +
    getDirectorySizeBytes(config.dirs.uploads)
  );
}

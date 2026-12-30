import fs from 'node:fs';
import path from 'node:path';
import { config, resolveInside } from './config';
import { getDb, listMovies, type UploadSessionRow } from './db';
import { deleteMovieAndAssets, isAnyUploadProcessing } from './uploads';

export function runCleanupSweep(isRoomActivelyPlaying?: (movieId: string) => boolean): void {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  // 1. Delete expired auth sessions
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso);

  // 2. Clean up expired or failed/cancelled upload sessions older than TTL
  const staleSessions = db
    .prepare(
      `SELECT * FROM upload_sessions
       WHERE (status = 'uploading' AND expires_at <= ?)
          OR status IN ('failed', 'cancelled')`
    )
    .all(nowIso) as unknown as UploadSessionRow[];

  const activeDirNames = new Set<string>();
  const activeRows = db
    .prepare(
      "SELECT temporary_path FROM upload_sessions WHERE status IN ('uploading', 'merging', 'validating', 'packaging')"
    )
    .all() as unknown as Array<{ temporary_path: string }>;
  for (const row of activeRows) {
    activeDirNames.add(path.basename(row.temporary_path));
  }

  for (const session of staleSessions) {
    try {
      const dir = resolveInside(config.dirs.uploads, path.basename(session.temporary_path));
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (session.status === 'uploading') {
      db.prepare("UPDATE upload_sessions SET status = 'cancelled', error_message = 'Upload session expired.' WHERE id = ?").run(
        session.id
      );
    }
  }

  // 3. Remove orphaned temp directories inside uploads/
  if (fs.existsSync(config.dirs.uploads) && !isAnyUploadProcessing()) {
    const entries = fs.readdirSync(config.dirs.uploads, { withFileTypes: true });
    for (const entry of entries) {
      if (!activeDirNames.has(entry.name)) {
        try {
          const orphanPath = resolveInside(config.dirs.uploads, entry.name);
          const stat = fs.statSync(orphanPath);
          if (nowMs - stat.mtimeMs > 15 * 60 * 1000) {
            fs.rmSync(orphanPath, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
      }
    }
  }

  // 4. Optional automatic movie retention (disabled when MOVIE_RETENTION_HOURS=0)
  if (config.movieRetentionHours > 0) {
    const retentionMs = config.movieRetentionHours * 3600 * 1000;
    for (const movie of listMovies()) {
      const ageMs = nowMs - new Date(movie.createdAt).getTime();
      if (ageMs >= retentionMs) {
        if (isRoomActivelyPlaying?.(movie.id)) {
          continue; // Never delete an actively playing movie
        }
        deleteMovieAndAssets(movie.id);
      }
    }
  }
}

export function startCleanupScheduler(isRoomActivelyPlaying?: (movieId: string) => boolean): NodeJS.Timeout {
  runCleanupSweep(isRoomActivelyPlaying);
  const timer = setInterval(() => {
    try {
      runCleanupSweep(isRoomActivelyPlaying);
    } catch (err) {
      console.error('Cleanup sweep failed:', err);
    }
  }, 30 * 60 * 1000);
  timer.unref();
  return timer;
}

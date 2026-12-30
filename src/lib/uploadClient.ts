import { api } from './api';
import type { MovieRecord, UploadSessionInfo } from '../../shared/types';

export interface UploadProgressState {
  sessionId: string | null;
  phase: 'idle' | 'uploading' | 'paused' | 'merging' | 'validating' | 'packaging' | 'completed' | 'error';
  uploadedBytes: number;
  totalBytes: number;
  percentage: number;
  bytesPerSecond: number;
  etaSeconds: number;
  error: string | null;
  completedMovie: MovieRecord | null;
}

export class ResumableUploader {
  private file: File;
  private title: string;
  private generateHls: boolean;
  private session: UploadSessionInfo | null = null;
  private paused = false;
  private cancelled = false;
  private abortController: AbortController | null = null;
  private onProgress: (state: UploadProgressState) => void;
  private speedSamples: Array<{ time: number; bytes: number }> = [];
  private uploadedBytes = 0;

  constructor(params: {
    file: File;
    title: string;
    generateHls: boolean;
    onProgress: (state: UploadProgressState) => void;
  }) {
    this.file = params.file;
    this.title = params.title;
    this.generateHls = params.generateHls;
    this.onProgress = params.onProgress;
  }

  private emit(partial: Partial<UploadProgressState>): void {
    const total = this.file.size;
    const uploaded = Math.min(total, this.uploadedBytes);
    const percentage = total > 0 ? Math.min(100, (uploaded / total) * 100) : 0;
    const bytesPerSecond = this.computeSpeed();
    const remaining = Math.max(0, total - uploaded);
    const etaSeconds = bytesPerSecond > 0 ? remaining / bytesPerSecond : 0;

    this.onProgress({
      sessionId: this.session?.id ?? null,
      phase: 'uploading',
      uploadedBytes: uploaded,
      totalBytes: total,
      percentage,
      bytesPerSecond,
      etaSeconds,
      error: null,
      completedMovie: null,
      ...partial,
    });
  }

  private recordSample(bytesAdded: number): void {
    const now = performance.now();
    this.speedSamples.push({ time: now, bytes: bytesAdded });
    const cutoff = now - 6000;
    while (this.speedSamples.length > 1 && this.speedSamples[0].time < cutoff) {
      this.speedSamples.shift();
    }
  }

  private computeSpeed(): number {
    if (this.speedSamples.length === 0) return 0;
    const now = performance.now();
    const first = this.speedSamples[0].time;
    const elapsedSec = Math.max(0.25, (now - first) / 1000);
    const total = this.speedSamples.reduce((acc, s) => acc + s.bytes, 0);
    return total / elapsedSec;
  }

  async startOrResume(): Promise<void> {
    this.paused = false;
    this.cancelled = false;

    try {
      if (!this.session) {
        const { session } = await api.createUploadSession({
          filename: this.file.name,
          title: this.title,
          totalSize: this.file.size,
          generateHls: this.generateHls,
        });
        this.session = session;
      } else {
        const { session } = await api.getUploadStatus(this.session.id);
        this.session = session;
      }

      const uploadedSet = new Set<number>(this.session.uploadedChunks);
      this.uploadedBytes = this.session.uploadedSize;
      this.speedSamples = [];
      this.emit({ phase: 'uploading' });

      const { id, chunkSize, totalChunks } = this.session;

      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
        if (this.cancelled) return;
        if (this.paused) {
          this.emit({ phase: 'paused', bytesPerSecond: 0, etaSeconds: 0 });
          return;
        }
        if (uploadedSet.has(chunkIndex)) {
          continue;
        }

        const start = chunkIndex * chunkSize;
        const end = Math.min(this.file.size, start + chunkSize);
        const blob = this.file.slice(start, end);

        const uploaded = await this.uploadChunkWithRetry(id, chunkIndex, blob);
        if (!uploaded) {
          if (this.cancelled) return;
          if (this.paused) {
            this.emit({ phase: 'paused', bytesPerSecond: 0, etaSeconds: 0 });
            return;
          }
          return;
        }

        this.uploadedBytes = uploaded.uploadedSize;
        uploadedSet.add(chunkIndex);
        this.recordSample(blob.size);
        this.emit({ phase: 'uploading' });
      }

      if (this.cancelled || this.paused) return;

      this.emit({ phase: 'merging', percentage: 100, bytesPerSecond: 0, etaSeconds: 0 });
      const { movie } = await api.completeUpload(id);
      this.emit({
        phase: 'completed',
        percentage: 100,
        uploadedBytes: this.file.size,
        bytesPerSecond: 0,
        etaSeconds: 0,
        completedMovie: movie,
      });
    } catch (err) {
      if (this.cancelled || this.paused) return;
      this.emit({
        phase: 'error',
        bytesPerSecond: 0,
        etaSeconds: 0,
        error: err instanceof Error ? err.message : 'Upload failed unexpectedly.',
      });
    }
  }

  private async uploadChunkWithRetry(
    uploadId: string,
    chunkIndex: number,
    blob: Blob,
    maxRetries = 3
  ): Promise<{ uploadedSize: number } | null> {
    let attempt = 0;
    while (attempt <= maxRetries) {
      if (this.cancelled || this.paused) return null;
      attempt += 1;
      const controller = new AbortController();
      this.abortController = controller;

      try {
        const response = await fetch(
          `/api/uploads/${encodeURIComponent(uploadId)}/chunks/${chunkIndex}`,
          {
            method: 'PUT',
            body: blob,
            credentials: 'include',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Requested-With': 'PrivateTogether',
            },
          }
        );

        if (!response.ok) {
          let message = `Chunk upload failed (${response.status})`;
          try {
            const data = (await response.json()) as { error?: string };
            if (data.error) message = data.error;
          } catch {
            // ignore
          }
          if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
            throw new Error(message);
          }
          if (attempt > maxRetries) throw new Error(message);
        } else {
          return (await response.json()) as { uploadedSize: number };
        }
      } catch (err) {
        if (this.cancelled || this.paused) return null;
        if (err instanceof DOMException && err.name === 'AbortError') return null;
        if (attempt > maxRetries) throw err;
        await new Promise((r) => setTimeout(r, 600 * attempt));
      } finally {
        if (this.abortController === controller) {
          this.abortController = null;
        }
      }
    }
    return null;
  }

  setServerProcessingPhase(phase: UploadProgressState['phase']): void {
    if (this.cancelled) return;
    if (phase === 'merging' || phase === 'validating' || phase === 'packaging') {
      this.emit({ phase, percentage: 100, bytesPerSecond: 0, etaSeconds: 0 });
    }
  }

  pause(): void {
    this.paused = true;
    this.abortController?.abort();
    this.emit({ phase: 'paused', bytesPerSecond: 0, etaSeconds: 0 });
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.abortController?.abort();
    if (this.session) {
      try {
        await api.cancelUpload(this.session.id);
      } catch {
        // ignore if already finished
      }
      this.session = null;
    }
  }
}

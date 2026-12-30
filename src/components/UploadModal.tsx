import { useEffect, useRef, useState, type DragEvent } from 'react';
import { AlertCircle, CheckCircle2, Film, Pause, Play, RotateCcw, Upload, X } from 'lucide-react';
import { ResumableUploader, type UploadProgressState } from '../lib/uploadClient';
import { deriveMovieTitle, formatBytes, formatEta, formatSpeed } from '../../shared/format';
import type { MovieRecord, StorageSummary } from '../../shared/types';

interface UploadModalProps {
  open: boolean;
  storage: StorageSummary | null;
  serverProcessingPhase: UploadProgressState['phase'] | null;
  onClose: () => void;
  onUploaded: (movie: MovieRecord) => void;
}

const INITIAL_PROGRESS: UploadProgressState = {
  sessionId: null,
  phase: 'idle',
  uploadedBytes: 0,
  totalBytes: 0,
  percentage: 0,
  bytesPerSecond: 0,
  etaSeconds: 0,
  error: null,
  completedMovie: null,
};

export function UploadModal({
  open,
  storage,
  serverProcessingPhase,
  onClose,
  onUploaded,
}: UploadModalProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [generateHls, setGenerateHls] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [progress, setProgress] = useState<UploadProgressState>(INITIAL_PROGRESS);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploaderRef = useRef<ResumableUploader | null>(null);

  useEffect(() => {
    if (serverProcessingPhase && uploaderRef.current) {
      uploaderRef.current.setServerProcessingPhase(serverProcessingPhase);
    }
  }, [serverProcessingPhase]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isProcessingPhase(progress.phase)) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, progress.phase, onClose]);

  if (!open) return null;

  function isProcessingPhase(phase: UploadProgressState['phase']): boolean {
    return phase === 'merging' || phase === 'validating' || phase === 'packaging';
  }

  function selectFile(file: File | undefined) {
    setValidationError(null);
    if (!file) return;

    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.mp4') && !lower.endsWith('.m4v')) {
      setValidationError(
        'Only MP4 (.mp4 / .m4v) files using H.264 video and AAC audio work here without heavy server conversion.'
      );
      return;
    }

    if (file.size === 0) {
      setValidationError('That file looks empty.');
      return;
    }

    if (storage && file.size > storage.maxUploadBytes) {
      setValidationError(
        `This file (${formatBytes(file.size)}) is larger than the ${formatBytes(storage.maxUploadBytes)} limit.`
      );
      return;
    }

    if (storage && file.size > storage.availableBytes) {
      setValidationError(
        `Not enough room left on the shelf (${formatBytes(storage.availableBytes)} free, ${formatBytes(file.size)} needed).`
      );
      return;
    }

    setSelectedFile(file);
    setTitle(deriveMovieTitle(file.name));
    setProgress({ ...INITIAL_PROGRESS, totalBytes: file.size });
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    if (progress.phase !== 'idle' && progress.phase !== 'error') return;
    selectFile(e.dataTransfer.files[0]);
  }

  async function startUpload() {
    if (!selectedFile) return;
    if (storage?.hasActiveMovie) {
      setValidationError('Clear the current movie first so nothing gets replaced by accident.');
      return;
    }
    setValidationError(null);
    const uploader = new ResumableUploader({
      file: selectedFile,
      title: title.trim() || deriveMovieTitle(selectedFile.name),
      generateHls,
      onProgress: (next) => {
        setProgress(next);
        if (next.phase === 'completed' && next.completedMovie) {
          onUploaded(next.completedMovie);
        }
      },
    });
    uploaderRef.current = uploader;
    await uploader.startOrResume();
  }

  function handlePause() {
    uploaderRef.current?.pause();
  }

  async function handleResume() {
    if (uploaderRef.current) {
      await uploaderRef.current.startOrResume();
    } else {
      await startUpload();
    }
  }

  async function handleCancel() {
    if (uploaderRef.current) {
      await uploaderRef.current.cancel();
      uploaderRef.current = null;
    }
    setProgress(INITIAL_PROGRESS);
    setSelectedFile(null);
    setTitle('');
    setValidationError(null);
    onClose();
  }

  function handleResetAndClose() {
    uploaderRef.current = null;
    setProgress(INITIAL_PROGRESS);
    setSelectedFile(null);
    setTitle('');
    setValidationError(null);
    onClose();
  }

  const busy = progress.phase === 'uploading' || isProcessingPhase(progress.phase);
  const canClose = !isProcessingPhase(progress.phase);
  const needsHlsSpaceWarning =
    Boolean(selectedFile && generateHls && storage && selectedFile.size * 2.05 > storage.availableBytes);

  const phaseLabel: Record<UploadProgressState['phase'], string> = {
    idle: '',
    uploading: 'Bringing it over in chunks...',
    paused: 'Paused',
    merging: 'Putting the reel together...',
    validating: 'Checking the print with FFprobe...',
    packaging: 'Creating HLS segments (stream copy)...',
    completed: 'Ready in our little corner',
    error: 'Upload paused unexpectedly',
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && canClose && !busy) {
          handleResetAndClose();
        }
      }}
    >
      <div className="cinema-scroll max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-t-2xl border border-[#26262D] bg-[#141418] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl sm:rounded-xl sm:p-7">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2
              id="upload-modal-title"
              className="font-display text-2xl font-medium tracking-tight text-[#F4F1EC]"
            >
              Bring a movie
            </h2>
            <p className="mt-1 text-xs text-[#9E9990]">
              MP4 · H.264 video · AAC audio
              {storage && (
                <>
                  <span aria-hidden="true"> · </span>
                  <span className="font-mono tabular-nums">
                    {formatBytes(storage.availableBytes)} free
                  </span>
                </>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={handleResetAndClose}
            disabled={!canClose}
            aria-label="Close dialog"
            className="rounded-lg p-2 text-[#9E9990] transition-colors hover:bg-[#1C1C22] hover:text-[#F4F1EC] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {progress.phase === 'completed' && progress.completedMovie ? (
          <div className="mt-6 rounded-xl border border-[#26262D] bg-[#0B0B0D] p-6 text-center">
            <CheckCircle2 className="mx-auto h-10 w-10 text-[#C9A26B]" aria-hidden="true" />
            <h3 className="mt-3 font-display text-xl font-medium text-[#F4F1EC]">
              {progress.completedMovie.title}
            </h3>
            <p className="mt-1 text-sm text-[#9E9990]">
              All set in our little corner. Both of you have been pinged.
            </p>
            <button
              type="button"
              onClick={handleResetAndClose}
              className="mt-5 w-full rounded-lg bg-[#C9A26B] px-5 py-2.5 text-sm font-medium text-[#0B0B0D] hover:bg-[#D8B580] sm:w-auto"
            >
              Done
            </button>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            {storage?.hasActiveMovie && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-lg border border-[#C9A26B]/40 bg-[#C9A26B]/10 p-3.5 text-sm text-[#F4F1EC]"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#C9A26B]" aria-hidden="true" />
                <span>
                  A movie is already on the shelf. Clear it first before bringing another one.
                </span>
              </div>
            )}

            {!selectedFile ? (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={handleDrop}
                className={`flex flex-col items-center justify-center rounded-xl border border-dashed px-5 py-10 text-center transition-colors sm:py-12 ${
                  dragging
                    ? 'border-[#C9A26B] bg-[#C9A26B]/10'
                    : 'border-[#26262D] bg-[#0B0B0D] hover:border-[#9E9990]/60'
                }`}
              >
                <Upload className="h-8 w-8 text-[#9E9990]" aria-hidden="true" />
                <p className="mt-3 text-sm font-medium text-[#F4F1EC]">
                  Drop tonight&apos;s MP4 right here
                </p>
                <p className="mt-1 text-xs text-[#9E9990]">
                  Uploads safely in chunks so hiccups can pick right back up.
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".mp4,.m4v,video/mp4"
                  className="sr-only"
                  aria-label="Choose MP4 movie file"
                  onChange={(e) => selectFile(e.target.files?.[0])}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-5 rounded-lg border border-[#26262D] bg-[#141418] px-5 py-2.5 text-sm font-medium text-[#F4F1EC] hover:bg-[#1C1C22]"
                >
                  Choose file
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex items-start gap-3 rounded-lg border border-[#26262D] bg-[#0B0B0D] p-4">
                  <Film className="mt-0.5 h-5 w-5 shrink-0 text-[#C9A26B]" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-[#F4F1EC]">{selectedFile.name}</p>
                    <p className="mt-0.5 text-xs text-[#9E9990] font-mono tabular-nums">
                      {formatBytes(selectedFile.size)}
                      {storage && (
                        <>
                          <span aria-hidden="true"> · </span>
                          {formatBytes(storage.chunkSize)} chunks
                        </>
                      )}
                    </p>
                  </div>
                  {progress.phase === 'idle' && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedFile(null);
                        setTitle('');
                        setValidationError(null);
                      }}
                      className="text-xs text-[#9E9990] hover:text-[#F4F1EC]"
                    >
                      Change
                    </button>
                  )}
                </div>

                {progress.phase === 'idle' && (
                  <>
                    <div>
                      <label htmlFor="movie-title-input" className="mb-1.5 block text-xs text-[#9E9990]">
                        Title
                      </label>
                      <input
                        id="movie-title-input"
                        type="text"
                        value={title}
                        maxLength={120}
                        onChange={(e) => setTitle(e.target.value)}
                        className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] focus:border-[#C9A26B] focus:outline-none"
                      />
                    </div>

                    {storage?.hlsEnabled && (
                      <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-[#26262D] bg-[#0B0B0D] p-3.5">
                        <input
                          type="checkbox"
                          checked={generateHls}
                          onChange={(e) => setGenerateHls(e.target.checked)}
                          className="mt-0.5 h-4 w-4 accent-[#C9A26B]"
                        />
                        <span className="text-xs leading-relaxed text-[#9E9990]">
                          <span className="block text-sm font-medium text-[#F4F1EC]">
                            Also package HLS segments
                          </span>
                          Stream-copy only (no re-encoding). Uses extra temporary disk space.
                        </span>
                      </label>
                    )}

                    {needsHlsSpaceWarning && (
                      <p className="text-xs text-[#F2B8B8]">
                        Not enough free space for both MP4 and HLS copy. Uncheck HLS to save space.
                      </p>
                    )}
                  </>
                )}

                {progress.phase !== 'idle' && (
                  <div className="space-y-2.5 rounded-lg border border-[#26262D] bg-[#0B0B0D] p-4">
                    <div className="flex items-center justify-between gap-3 text-sm">
                      <span className="font-medium text-[#F4F1EC]">{phaseLabel[progress.phase]}</span>
                      <span className="font-mono text-xs tabular-nums text-[#C9A26B]">
                        {progress.percentage.toFixed(1)}%
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-[#26262D]">
                      <div
                        className="h-full rounded-full bg-[#C9A26B] transition-all duration-150"
                        style={{ width: `${Math.min(100, Math.max(0, progress.percentage))}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9E9990] font-mono tabular-nums">
                      <span>
                        {formatBytes(progress.uploadedBytes)} / {formatBytes(progress.totalBytes)}
                      </span>
                      {progress.phase === 'uploading' && progress.bytesPerSecond > 0 && (
                        <span>
                          {formatSpeed(progress.bytesPerSecond)} · {formatEta(progress.etaSeconds)}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {(validationError || progress.error) && (
              <p
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-[#B43C3C]/50 bg-[#B43C3C]/10 px-3.5 py-2.5 text-sm text-[#F2B8B8]"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{validationError || progress.error}</span>
              </p>
            )}

            <div className="flex flex-col-reverse gap-2.5 border-t border-[#26262D] pt-4 sm:flex-row sm:items-center sm:justify-end sm:gap-3">
              {progress.phase === 'idle' && (
                <>
                  <button
                    type="button"
                    onClick={handleResetAndClose}
                    className="w-full rounded-lg border border-[#26262D] px-4 py-2.5 text-sm font-medium text-[#F4F1EC] hover:bg-[#1C1C22] sm:w-auto sm:py-2"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={startUpload}
                    disabled={!selectedFile || Boolean(storage?.hasActiveMovie) || needsHlsSpaceWarning}
                    className="w-full rounded-lg bg-[#C9A26B] px-5 py-2.5 text-sm font-medium text-[#0B0B0D] hover:bg-[#D8B580] disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto sm:py-2"
                  >
                    Bring a movie
                  </button>
                </>
              )}

              {progress.phase === 'uploading' && (
                <>
                  <button
                    type="button"
                    onClick={handleCancel}
                    className="w-full rounded-lg border border-[#26262D] px-4 py-2.5 text-sm font-medium text-[#9E9990] hover:text-[#F2B8B8] sm:w-auto sm:py-2"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handlePause}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#1C1C22] px-4 py-2.5 text-sm font-medium text-[#F4F1EC] hover:bg-[#26262D] sm:w-auto sm:py-2"
                  >
                    <Pause className="h-4 w-4" aria-hidden="true" />
                    Pause
                  </button>
                </>
              )}

              {progress.phase === 'paused' && (
                <>
                  <button
                    type="button"
                    onClick={handleCancel}
                    className="w-full rounded-lg border border-[#26262D] px-4 py-2.5 text-sm font-medium text-[#9E9990] hover:text-[#F2B8B8] sm:w-auto sm:py-2"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleResume}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#C9A26B] px-4 py-2.5 text-sm font-medium text-[#0B0B0D] hover:bg-[#D8B580] sm:w-auto sm:py-2"
                  >
                    <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                    Resume
                  </button>
                </>
              )}

              {progress.phase === 'error' && (
                <>
                  <button
                    type="button"
                    onClick={handleCancel}
                    className="w-full rounded-lg border border-[#26262D] px-4 py-2.5 text-sm font-medium text-[#9E9990] hover:text-[#F4F1EC] sm:w-auto sm:py-2"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleResume}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#C9A26B] px-4 py-2.5 text-sm font-medium text-[#0B0B0D] hover:bg-[#D8B580] sm:w-auto sm:py-2"
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                    Try again
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

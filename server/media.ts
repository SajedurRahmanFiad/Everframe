import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config';
import type { CodecInfo } from '../shared/types';

const execFileAsync = promisify(execFile);

let binaryCache: { ffmpeg: boolean; ffprobe: boolean } | null = null;

export async function detectMediaBinaries(): Promise<{ ffmpeg: boolean; ffprobe: boolean }> {
  if (binaryCache) return binaryCache;
  let ffmpeg = false;
  let ffprobe = false;
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    ffmpeg = true;
  } catch {
    ffmpeg = false;
  }
  try {
    await execFileAsync('ffprobe', ['-version'], { timeout: 5000 });
    ffprobe = true;
  } catch {
    ffprobe = false;
  }
  binaryCache = { ffmpeg, ffprobe };
  return binaryCache;
}

export interface MediaInspection {
  valid: boolean;
  error?: string;
  duration: number;
  codecInfo: CodecInfo;
}

function parseFrameRate(raw: string | undefined): number | null {
  if (!raw || raw === '0/0') return null;
  const [numStr, denStr] = raw.split('/');
  const num = Number(numStr);
  const den = Number(denStr || 1);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return Number((num / den).toFixed(2));
}

/**
 * Verifies MP4 file magic signature (`ftyp` box) as a lightweight check when FFprobe is unavailable.
 */
async function hasMp4Signature(filePath: string): Promise<boolean> {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    if (bytesRead < 12) return false;
    return buf.subarray(4, 8).toString('ascii') === 'ftyp';
  } finally {
    await fh.close();
  }
}

export async function inspectUploadedVideo(filePath: string, originalFilename: string): Promise<MediaInspection> {
  const ext = path.extname(originalFilename).toLowerCase();
  if (!['.mp4', '.m4v'].includes(ext)) {
    return {
      valid: false,
      error: `Unsupported file format (${ext || 'unknown'}). Please upload an MP4 file using H.264 video and AAC audio so it plays smoothly without re-encoding.`,
      duration: 0,
      codecInfo: { container: ext.replace('.', '') || 'unknown', videoCodec: null, audioCodec: null, width: null, height: null, fps: null },
    };
  }

  const bins = await detectMediaBinaries();
  if (!bins.ffprobe) {
    const looksLikeMp4 = await hasMp4Signature(filePath);
    if (!looksLikeMp4) {
      return {
        valid: false,
        error: 'The uploaded file does not appear to be a valid MP4 container.',
        duration: 0,
        codecInfo: { container: 'invalid', videoCodec: null, audioCodec: null, width: null, height: null, fps: null },
      };
    }
    return {
      valid: true,
      duration: 0,
      codecInfo: { container: 'mp4', videoCodec: null, audioCodec: null, width: null, height: null, fps: null },
    };
  }

  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }
    );

    const parsed = JSON.parse(stdout) as {
      format?: { format_name?: string; duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        r_frame_rate?: string;
      }>;
    };

    const formatName = (parsed.format?.format_name || '').toLowerCase();
    const isMp4Container = formatName.includes('mp4') || formatName.includes('mov') || formatName.includes('m4a');
    const streams = parsed.streams || [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');

    const codecInfo: CodecInfo = {
      container: formatName.split(',')[0] || 'unknown',
      videoCodec: videoStream?.codec_name?.toLowerCase() || null,
      audioCodec: audioStream?.codec_name?.toLowerCase() || null,
      width: videoStream?.width ?? null,
      height: videoStream?.height ?? null,
      fps: parseFrameRate(videoStream?.r_frame_rate),
    };

    if (!isMp4Container) {
      return {
        valid: false,
        error: `Container "${codecInfo.container}" is not supported. Please remux or convert to MP4 (H.264 / AAC).`,
        duration: 0,
        codecInfo,
      };
    }

    if (!videoStream) {
      return {
        valid: false,
        error: 'No video track was found in this file.',
        duration: 0,
        codecInfo,
      };
    }

    if (codecInfo.videoCodec !== 'h264') {
      return {
        valid: false,
        error: `Video codec "${codecInfo.videoCodec || 'unknown'}" is not universally supported in browsers. To avoid expensive server transcoding, please upload an H.264 MP4 file.`,
        duration: 0,
        codecInfo,
      };
    }

    if (codecInfo.audioCodec && codecInfo.audioCodec !== 'aac' && codecInfo.audioCodec !== 'mp3') {
      return {
        valid: false,
        error: `Audio codec "${codecInfo.audioCodec}" may not play in all browsers. Please use AAC audio inside an MP4 container.`,
        duration: 0,
        codecInfo,
      };
    }

    const duration = Number(parsed.format?.duration || 0);
    return {
      valid: true,
      duration: Number.isFinite(duration) && duration > 0 ? Number(duration.toFixed(2)) : 0,
      codecInfo,
    };
  } catch {
    return {
      valid: false,
      error: 'Could not read video metadata. The file may be corrupted or an unsupported format.',
      duration: 0,
      codecInfo: { container: 'unknown', videoCodec: null, audioCodec: null, width: null, height: null, fps: null },
    };
  }
}

export async function generateThumbnail(
  inputPath: string,
  outputPath: string,
  durationSeconds: number
): Promise<boolean> {
  const bins = await detectMediaBinaries();
  if (!bins.ffmpeg) return false;
  const seekSec = durationSeconds > 12 ? Math.min(durationSeconds * 0.15, 180) : Math.max(0, durationSeconds * 0.35);
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-ss', seekSec.toFixed(2),
        '-i', inputPath,
        '-frames:v', '1',
        '-vf', 'scale=960:-2',
        '-q:v', '4',
        outputPath,
      ],
      { timeout: 25_000 }
    );
    return fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0;
  } catch {
    return false;
  }
}

/**
 * Generates single-rendition fMP4 HLS segments using stream copy (-c copy) with NO re-encoding.
 */
export async function generateHlsStreamCopy(
  inputPath: string,
  outputDir: string
): Promise<string | null> {
  if (!config.enableHlsPackaging) return null;
  const bins = await detectMediaBinaries();
  if (!bins.ffmpeg) return null;

  fs.mkdirSync(outputDir, { recursive: true });
  const playlistPath = path.join(outputDir, 'playlist.m3u8');
  const segmentPattern = path.join(outputDir, 'segment_%03d.m4s');

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i', inputPath,
        '-map', '0:v:0',
        '-map', '0:a:0?',
        '-c', 'copy',
        '-f', 'hls',
        '-hls_time', '6',
        '-hls_playlist_type', 'vod',
        '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', 'init.mp4',
        '-hls_segment_filename', segmentPattern,
        playlistPath,
      ],
      { timeout: 10 * 60 * 1000 }
    );
    return fs.existsSync(playlistPath) ? playlistPath : null;
  } catch {
    fs.rmSync(outputDir, { recursive: true, force: true });
    return null;
  }
}

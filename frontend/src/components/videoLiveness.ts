/**
 * Video liveness (§8.1). A feed only counts as Live while frames are really
 * moving. Three independent signals are combined:
 *   1. `video.currentTime` advancing,
 *   2. the presented-frame counter advancing (when the browser exposes it),
 *   3. a hash of a down-scaled copy of the picture changing (catches a feed that
 *      keeps its clock running while showing the same frozen frame).
 */

export type VideoLivenessStatus = 'playing' | 'stalled';

/** No clock/frame progress for this long means the feed stalled. */
export const VIDEO_STALL_MS = 3000;
/** An unchanged picture for this long means the feed is frozen. */
export const VIDEO_FROZEN_FRAME_MS = 4000;

const CLOCK_EPSILON_S = 0.015;

export interface VideoLivenessSample {
  now: number;
  currentTime: number;
  /** Presented-frame counter, or null when the browser does not expose one. */
  frames: number | null;
  /** Hash of the current picture, or null when it cannot be read. */
  pixelHash: string | null;
}

export class VideoLivenessTracker {
  private lastTime: number;
  private lastFrames: number | null = null;
  private lastHash: string | null = null;
  private lastClockProgressAt: number;
  private lastPictureChangeAt: number;

  constructor(startedAt: number, initialTime = 0) {
    this.lastTime = initialTime;
    this.lastClockProgressAt = startedAt;
    this.lastPictureChangeAt = startedAt;
  }

  observe(sample: VideoLivenessSample): VideoLivenessStatus {
    const clockAdvanced = sample.currentTime > this.lastTime + CLOCK_EPSILON_S;
    const framesAdvanced = sample.frames !== null && this.lastFrames !== null && sample.frames > this.lastFrames;
    if (clockAdvanced || framesAdvanced) this.lastClockProgressAt = sample.now;
    // A clock that jumps backwards is a new playback session, not progress and not a stall.
    this.lastTime = sample.currentTime;
    this.lastFrames = sample.frames;

    if (sample.pixelHash !== null) {
      if (this.lastHash === null || sample.pixelHash !== this.lastHash) this.lastPictureChangeAt = sample.now;
      this.lastHash = sample.pixelHash;
    }

    const clockStalled = sample.now - this.lastClockProgressAt >= VIDEO_STALL_MS;
    const pictureFrozen = sample.pixelHash !== null && sample.now - this.lastPictureChangeAt >= VIDEO_FROZEN_FRAME_MS;
    return clockStalled || pictureFrozen ? 'stalled' : 'playing';
  }
}

/** FNV-1a over coarsely quantised samples, so encoder noise does not look like motion. */
export function hashPixels(data: ArrayLike<number>): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < data.length; index += 1) {
    hash ^= data[index] >> 3;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

const SAMPLE_WIDTH = 16;
const SAMPLE_HEIGHT = 9;

/** Hash of a tiny copy of the current frame, or null when the picture cannot be read. */
export function hashVideoFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement): string | null {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return null;
  try {
    if (canvas.width !== SAMPLE_WIDTH) canvas.width = SAMPLE_WIDTH;
    if (canvas.height !== SAMPLE_HEIGHT) canvas.height = SAMPLE_HEIGHT;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(video, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
    return hashPixels(context.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data);
  } catch {
    return null;
  }
}

/** Frames the browser has presented so far, or null when it does not say. */
export function readVideoFrames(video: HTMLVideoElement): number | null {
  const quality = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;
  return quality && Number.isFinite(quality.totalVideoFrames) ? quality.totalVideoFrames : null;
}

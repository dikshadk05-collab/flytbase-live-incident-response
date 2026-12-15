import { describe, expect, it } from 'vitest';
import { VIDEO_FROZEN_FRAME_MS, VIDEO_STALL_MS, VideoLivenessTracker, hashPixels, type VideoLivenessSample } from './videoLiveness';

const sample = (now: number, currentTime: number, extra: Partial<VideoLivenessSample> = {}): VideoLivenessSample => ({
  now, currentTime, frames: null, pixelHash: null, ...extra,
});

describe('VideoLivenessTracker', () => {
  it('stays playing while the clock advances', () => {
    const tracker = new VideoLivenessTracker(0, 0);
    for (let second = 1; second <= 10; second += 1) expect(tracker.observe(sample(second * 1000, second))).toBe('playing');
  });

  it('stalls once the clock has not moved for the stall window, then recovers', () => {
    const tracker = new VideoLivenessTracker(0, 0);
    expect(tracker.observe(sample(1000, 1))).toBe('playing');
    expect(tracker.observe(sample(1000 + VIDEO_STALL_MS - 1, 1))).toBe('playing');
    expect(tracker.observe(sample(1000 + VIDEO_STALL_MS, 1))).toBe('stalled');
    expect(tracker.observe(sample(6000, 2))).toBe('playing');
  });

  it('treats a growing frame counter as progress even when the clock is flat', () => {
    const tracker = new VideoLivenessTracker(0, 0);
    for (let second = 1; second <= 8; second += 1) {
      expect(tracker.observe(sample(second * 1000, 0, { frames: second * 25 }))).toBe('playing');
    }
  });

  it('detects a frozen picture even though the clock keeps running', () => {
    const tracker = new VideoLivenessTracker(0, 0);
    const frozenSeconds = VIDEO_FROZEN_FRAME_MS / 1000;
    for (let second = 1; second <= frozenSeconds; second += 1) {
      expect(tracker.observe(sample(second * 1000, second, { pixelHash: 'frozen' }))).toBe('playing');
    }
    expect(tracker.observe(sample((frozenSeconds + 1) * 1000, frozenSeconds + 1, { pixelHash: 'frozen' }))).toBe('stalled');
    expect(tracker.observe(sample((frozenSeconds + 2) * 1000, frozenSeconds + 2, { pixelHash: 'moving' }))).toBe('playing');
  });

  it('does not call a feed frozen when the picture cannot be read', () => {
    const tracker = new VideoLivenessTracker(0, 0);
    for (let second = 1; second <= 12; second += 1) expect(tracker.observe(sample(second * 1000, second, { pixelHash: null }))).toBe('playing');
  });

  it('does not treat a clock that jumps backwards as progress', () => {
    const tracker = new VideoLivenessTracker(0, 0);
    tracker.observe(sample(1000, 100));
    expect(tracker.observe(sample(2000, 0.2))).toBe('playing');
    expect(tracker.observe(sample(1000 + VIDEO_STALL_MS, 0.2))).toBe('stalled');
  });
});

describe('hashPixels', () => {
  it('is deterministic, ignores tiny encoder noise and notices real change', () => {
    expect(hashPixels([10, 20, 30, 255])).toBe(hashPixels([10, 20, 30, 255]));
    expect(hashPixels([10, 20, 30, 255])).toBe(hashPixels([11, 21, 31, 255]));
    expect(hashPixels([10, 20, 30, 255])).not.toBe(hashPixels([90, 20, 30, 255]));
  });
});

import { useEffect, useRef, useState } from 'react';
import type { IncidentFreshness } from '@cockpit/protocol';
import { playWhep, type WhepState } from './whep';
import { VideoLivenessTracker, hashVideoFrame, readVideoFrames } from './videoLiveness';

type LivenessStatus = 'playing' | 'stalled' | 'disconnected' | 'unavailable';

export interface IncidentVideoFeedProps {
  deviceId: string;
  deviceName: string;
  url: string | null;
  freshness: IncidentFreshness;
  testId: string;
  report: (deviceId: string, status: LivenessStatus, frameTime: number) => void;
}

export function IncidentVideoFeed({ deviceId, deviceName, url, freshness, testId, report }: IncidentVideoFeedProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const stateRef = useRef<WhepState>('connecting');
  const reportRef = useRef(report);
  const [playerState, setPlayerState] = useState<WhepState>('connecting');
  reportRef.current = report;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !url) {
      reportRef.current(deviceId, 'unavailable', 0);
      setPlayerState('connecting');
      return;
    }

    const canvas = document.createElement('canvas');
    let tracker = new VideoLivenessTracker(Date.now(), video.currentTime);
    let lastPlayingTime = -1;
    let lastReportedState = '';
    let lastReportAt = 0;
    const sendReport = (status: LivenessStatus, frameTime: number, force = false) => {
      const now = Date.now();
      if (!force && status === lastReportedState && now - lastReportAt < 1000) return;
      lastReportedState = status;
      lastReportAt = now;
      reportRef.current(deviceId, status, frameTime);
    };
    // Native stall signals flip the badge at once instead of waiting for the next poll.
    const handleStall = () => sendReport('stalled', video.currentTime, true);
    const handleError = () => sendReport('disconnected', video.currentTime, true);
    video.addEventListener('stalled', handleStall);
    video.addEventListener('waiting', handleStall);
    video.addEventListener('error', handleError);

    const stopWhep = playWhep(url, video, (state) => {
      stateRef.current = state;
      setPlayerState(state);
      if (state === 'reconnecting') sendReport('disconnected', video.currentTime, true);
      if (state === 'playing') {
        // A new playback session starts with a fresh clock and picture.
        tracker = new VideoLivenessTracker(Date.now(), video.currentTime);
        lastPlayingTime = -1;
      }
    });

    const watchdog = window.setInterval(() => {
      if (stateRef.current === 'reconnecting') {
        sendReport('disconnected', video.currentTime);
        return;
      }
      if (stateRef.current !== 'playing') return;
      const currentTime = video.currentTime;
      const status = tracker.observe({
        now: Date.now(),
        currentTime,
        frames: readVideoFrames(video),
        pixelHash: hashVideoFrame(video, canvas),
      });
      if (status === 'stalled') {
        sendReport('stalled', currentTime, true);
      } else if (currentTime > lastPlayingTime + 0.015) {
        // Only report "playing" with a strictly newer frame time; the server treats a repeat as frozen.
        lastPlayingTime = currentTime;
        sendReport('playing', currentTime);
      }
    }, 1000);

    return () => {
      window.clearInterval(watchdog);
      video.removeEventListener('stalled', handleStall);
      video.removeEventListener('waiting', handleStall);
      video.removeEventListener('error', handleError);
      sendReport('disconnected', video.currentTime, true);
      stopWhep();
    };
  }, [deviceId, url]);

  return (
    <article className="incident-video-feed">
      <header>
        <strong>{deviceName}</strong>
        <span className={`incident-freshness-badge freshness-${freshness.toLowerCase()}`} data-testid={testId} data-freshness={freshness}>
          {freshness}
        </span>
      </header>
      {url ? <video ref={videoRef} className="incident-video-player" autoPlay muted playsInline data-state={playerState} /> : <div className="incident-video-unavailable">Video unavailable</div>}
    </article>
  );
}

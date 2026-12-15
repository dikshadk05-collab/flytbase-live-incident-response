import { describe, expect, it } from 'vitest';
import { incidentFreshness } from '../src/incident/freshness';

describe('incident freshness state machine', () => {
  const now = 50_000;

  it('distinguishes never received and disconnected streams', () => {
    expect(incidentFreshness(null, now)).toBe('Unavailable');
    expect(incidentFreshness(now - 100, now, true)).toBe('Disconnected');
  });

  it('applies the 3-second and 10-second server thresholds', () => {
    expect(incidentFreshness(now, now)).toBe('Live');
    expect(incidentFreshness(now - 2999, now)).toBe('Live');
    expect(incidentFreshness(now - 3000, now)).toBe('Delayed');
    expect(incidentFreshness(now - 10_000, now)).toBe('Delayed');
    expect(incidentFreshness(now - 10_001, now)).toBe('Stale');
  });
});

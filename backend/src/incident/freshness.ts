import {
  INCIDENT_DELAYED_FRESHNESS_MS,
  INCIDENT_LIVE_FRESHNESS_MS,
  type IncidentFreshness,
} from '@cockpit/protocol';

export const LIVE_FRESHNESS_MS = INCIDENT_LIVE_FRESHNESS_MS;
export const DELAYED_FRESHNESS_MS = INCIDENT_DELAYED_FRESHNESS_MS;

/**
 * Freshness state machine (§8.1):
 * socket closed -> Disconnected, never received -> Unavailable,
 * age < 3 s -> Live, 3-10 s -> Delayed, > 10 s -> Stale.
 */
export function incidentFreshness(lastSeenAt: number | null, now: number, disconnected = false): IncidentFreshness {
  if (disconnected) return 'Disconnected';
  if (lastSeenAt === null) return 'Unavailable';
  const ageMs = Math.max(0, now - lastSeenAt);
  if (ageMs < LIVE_FRESHNESS_MS) return 'Live';
  if (ageMs <= DELAYED_FRESHNESS_MS) return 'Delayed';
  return 'Stale';
}

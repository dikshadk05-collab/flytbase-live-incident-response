import type {
  IncidentEvent,
  IncidentFreshness,
  IncidentFreshnessSnapshot,
  IncidentMapMarker,
  IncidentParticipantSnapshot,
} from '@cockpit/protocol';

/** Drone warnings newer than this are promoted to the banner above the map. */
export const WARNING_BANNER_WINDOW_MS = 5 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

export interface DroneWarning {
  seq: number;
  ts: string;
  deviceId: string;
  level: 'info' | 'warning' | 'error';
  code: string;
  message: string;
}

/** Reads a `drone_warning` timeline event, tolerating alerts with missing fields. */
export function droneWarningFrom(event: IncidentEvent): DroneWarning | null {
  if (event.type !== 'drone_warning') return null;
  const alert = asRecord(event.payload.alert);
  const level = alert?.level === 'error' ? 'error' : alert?.level === 'info' ? 'info' : 'warning';
  const code = typeof alert?.code === 'string' ? alert.code : '';
  const message = typeof alert?.message === 'string' ? alert.message : '';
  return {
    seq: event.seq,
    ts: event.ts,
    deviceId: typeof event.payload.deviceId === 'string' ? event.payload.deviceId : 'unknown drone',
    level,
    code,
    message: message || code || 'Alert received',
  };
}

export function timelineLabel(event: IncidentEvent, participants: IncidentParticipantSnapshot[]): string {
  const payload = event.payload;
  const nameFor = (id: unknown) => participants.find((participant) => participant.id === id)?.name ?? 'A responder';
  switch (event.type) {
    case 'incident_created': return 'Incident started';
    case 'participant_joined': return `${String(payload.name ?? 'A responder')} joined`;
    case 'participant_connected': return `${nameFor(payload.participantId)} connected`;
    case 'participant_disconnected': return `${nameFor(payload.participantId)} disconnected`;
    case 'participant_session_refreshed': return `${nameFor(payload.participantId)} rejoined`;
    case 'marker_created': return `Marker created: ${String((payload.marker as IncidentMapMarker | undefined)?.label ?? 'Map marker')}`;
    case 'marker_updated': return `Marker updated: ${String((payload.marker as IncidentMapMarker | undefined)?.label ?? 'Map marker')}`;
    case 'marker_deleted': return 'Map marker removed';
    case 'field_update_created': return `Field update: ${String(asRecord(payload.update)?.text ?? '')}`;
    case 'chat_message': return `Message from ${String(asRecord(payload.message)?.senderName ?? 'a responder')}`;
    case 'drone_warning': {
      const warning = droneWarningFrom(event);
      return `Drone warning (${warning?.deviceId ?? 'drone'}): ${warning?.message ?? 'Alert received'}`;
    }
    case 'incident_closed': return 'Incident closed';
    default: return event.type.replaceAll('_', ' ');
  }
}

/**
 * When this client's own incident socket is closed it cannot vouch for anything
 * it was last told, so every stream that had been seen reads Disconnected.
 * Streams that were never received stay Unavailable.
 */
export function toEffectiveFreshness(snapshot: IncidentFreshnessSnapshot, connected: boolean): IncidentFreshnessSnapshot {
  if (connected) return snapshot;
  const down = (state: IncidentFreshness): IncidentFreshness => (state === 'Unavailable' ? state : 'Disconnected');
  return {
    telemetry: snapshot.telemetry.map((stream) => ({ ...stream, state: down(stream.state) })),
    video: snapshot.video.map((stream) => ({ ...stream, state: down(stream.state) })),
    participants: snapshot.participants.map((participant) => ({ ...participant, state: down(participant.state) })),
  };
}

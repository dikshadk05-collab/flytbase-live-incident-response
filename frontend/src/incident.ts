import { io, type Socket } from 'socket.io-client';
import type {
  IncidentChatMessage,
  IncidentEvent,
  IncidentFieldUpdate,
  IncidentMapMarker,
  IncidentParticipantRole,
  IncidentParticipantLocation,
  IncidentParticipantSnapshot,
  IncidentFreshness,
  IncidentFreshnessSnapshot,
  IncidentIntegrity,
  IncidentTelemetry,
  IncidentSnapshot as ProtocolIncidentSnapshot,
} from '@cockpit/protocol';
import { config } from './config';
import { INCIDENT_PARTICIPANT_ROLES } from '@cockpit/protocol';
import { TESTIDS } from './testids';

export type IncidentParticipant = IncidentParticipantSnapshot;
export type IncidentSnapshot = ProtocolIncidentSnapshot;

export interface IncidentSocketAck {
  ok: boolean;
  error?: string;
  event?: IncidentEvent;
  location?: IncidentParticipantLocation;
}

export interface IncidentSocketConnection {
  disconnect: () => void;
  send: (event: string, payload: unknown) => Promise<IncidentSocketAck>;
}

export interface IncidentTestState {
  incidentId: string | null;
  status: string | null;
  participantCount: number;
  socketConnected: boolean;
  participants: IncidentParticipant[];
  markers: IncidentMapMarker[];
  locations: IncidentParticipantLocation[];
  messages: IncidentChatMessage[];
  fieldUpdates: IncidentFieldUpdate[];
  freshness: IncidentFreshnessSnapshot | null;
  videoLiveness: Record<string, IncidentFreshness>;
  /** Telemetry badge state keyed `${deviceId}/${attribute}`. */
  telemetryFreshness: Record<string, IncidentFreshness>;
  /** Responder badge state keyed by participant id. */
  participantFreshness: Record<string, IncidentFreshness>;
  dynamicTelemetry: IncidentTelemetry[];
  droneWarnings: IncidentEvent[];
  timelineEvents: IncidentEvent[];
  timelineIntegrity: IncidentIntegrity | null;
  /** Every QA bug flag, on or off. */
  bugFlags: Record<string, boolean>;
  /** Keys of the QA bugs that are currently switched on. */
  activeBugs: string[];
}

declare global {
  interface Window {
    __INCIDENT_TEST_HOOK__?: {
      getState: () => IncidentTestState;
      getTestIds: () => typeof TESTIDS;
    };
  }
}

let testState: IncidentTestState = {
  incidentId: null,
  status: null,
  participantCount: 0,
  socketConnected: false,
  participants: [],
  markers: [],
  locations: [],
  messages: [],
  fieldUpdates: [],
  freshness: null,
  videoLiveness: {},
  telemetryFreshness: {},
  participantFreshness: {},
  dynamicTelemetry: [],
  droneWarnings: [],
  timelineEvents: [],
  timelineIntegrity: null,
  bugFlags: {},
  activeBugs: [],
};

export function publishIncidentTestState(next: Partial<IncidentTestState>): void {
  testState = { ...testState, ...next };
  if (typeof window !== 'undefined') {
    window.__INCIDENT_TEST_HOOK__ = {
      getState: () => ({
        ...testState,
        participants: [...testState.participants],
        markers: [...testState.markers],
        locations: [...testState.locations],
        messages: [...testState.messages],
        fieldUpdates: [...testState.fieldUpdates],
        freshness: testState.freshness ? structuredClone(testState.freshness) : null,
        videoLiveness: { ...testState.videoLiveness },
        telemetryFreshness: { ...testState.telemetryFreshness },
        participantFreshness: { ...testState.participantFreshness },
        dynamicTelemetry: [...testState.dynamicTelemetry],
        droneWarnings: [...testState.droneWarnings],
        timelineEvents: [...testState.timelineEvents],
        timelineIntegrity: testState.timelineIntegrity ? { ...testState.timelineIntegrity } : null,
        bugFlags: { ...testState.bugFlags },
        activeBugs: [...testState.activeBugs],
      }),
      getTestIds: () => TESTIDS,
    };
  }
}

if (typeof window !== 'undefined') publishIncidentTestState({});

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function normalizeIncident(value: unknown, fallbackId: string): IncidentSnapshot | null {
  const outer = asRecord(value);
  const record = asRecord(outer?.incident) ?? outer;
  if (!record) return null;
  const drones = Array.isArray(record.droneIds) ? record.droneIds : Array.isArray(record.drones) ? record.drones : [];
  const participants = Array.isArray(record.participants) ? record.participants : [];
  const normalizedParticipants = participants.flatMap((item) => {
    const participant = asRecord(item);
    if (!participant) return [];
    const id = asString(participant.id) ?? asString(participant.participantId);
    if (!id) return [];
    const role = INCIDENT_PARTICIPANT_ROLES.find((candidate) => candidate === participant.role) ?? 'observer';
    return [{
      id,
      name: asString(participant.name) ?? 'Participant',
      role: role as IncidentParticipantRole,
      connected: participant.connected === true || participant.isConnected === true,
    }];
  });
  const id = asString(record.id) ?? asString(record.incidentId) ?? fallbackId;
  const droneIds = drones.flatMap((item) => {
    if (typeof item === 'string') return [item];
    const drone = asRecord(item);
    return typeof drone?.id === 'string' ? [drone.id] : [];
  });
  return {
    id,
    name: asString(record.name) ?? `Incident ${id}`,
    status: record.status === 'CLOSED' || record.status === 'closed' ? 'CLOSED' : 'ACTIVE',
    startedAt: asString(record.startedAt) ?? asString(record.createdAt) ?? new Date().toISOString(),
    createdAt: asString(record.createdAt) ?? new Date().toISOString(),
    closedAt: asString(record.closedAt),
    droneIds,
    participants: normalizedParticipants,
    ownerParticipantId: asString(record.ownerParticipantId) ?? '',
    markers: Array.isArray(record.markers) ? record.markers as IncidentMapMarker[] : [],
    locations: Array.isArray(record.locations) ? record.locations as IncidentParticipantLocation[] : [],
    messages: Array.isArray(record.messages) ? record.messages as IncidentChatMessage[] : [],
    fieldUpdates: Array.isArray(record.fieldUpdates) ? record.fieldUpdates as IncidentFieldUpdate[] : [],
    lastSeq: typeof record.lastSeq === 'number' ? record.lastSeq : 0,
    sealedHash: asString(record.sealedHash),
  };
}

export function connectIncidentSocket(
  credentials: Record<string, string>,
  onEvent: (event: string, payload: unknown) => void,
  onConnection: (connected: boolean) => void,
): IncidentSocketConnection {
  const socket: Socket = io(`${config.apiUrl.replace(/\/$/, '')}/incident`, {
    auth: (callback) => {
      let lastSeq = '0';
      try {
        lastSeq = sessionStorage.getItem(`incident:${credentials.incidentId}:lastSeq`) ?? '0';
      } catch {
        // Use a full replay when session storage is unavailable.
      }
      callback({ ...credentials, lastSeq });
    },
    forceNew: true,
    reconnection: true,
  });
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  socket.on('connect', () => {
    onConnection(true);
    socket.emit('participant:heartbeat');
    if (heartbeatTimer === null) heartbeatTimer = setInterval(() => socket.emit('participant:heartbeat'), 2000);
  });
  socket.on('disconnect', () => {
    onConnection(false);
    if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  });
  socket.onAny(onEvent);
  return {
    disconnect: () => {
      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      socket.disconnect();
    },
    send: (event, payload) => new Promise((resolve) => {
      socket.timeout(5000).emit(event, payload, (error: Error | null, response: IncidentSocketAck) => {
        if (error) resolve({ ok: false, error: 'incident channel timed out' });
        else resolve(response);
      });
    }),
  };
}
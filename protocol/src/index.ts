export const ORG_ID = 'flytbase';

export type FlightStatus = 'standby' | 'taking_off' | 'in_flight' | 'landing';

export type DroneAttribute =
  | 'heartbeat'
  | 'global_position'
  | 'attitude'
  | 'battery'
  | 'flight_status'
  | 'alerts'
  | 'video';

export type DockAttribute = 'heartbeat' | 'dock';

export type TelemetryAttribute = DroneAttribute | DockAttribute;

export const DRONE_ATTRIBUTES: DroneAttribute[] = [
  'heartbeat',
  'global_position',
  'attitude',
  'battery',
  'flight_status',
  'alerts',
  'video',
];

export const DOCK_ATTRIBUTES: DockAttribute[] = ['heartbeat', 'dock'];

export function topic(orgId: string, deviceId: string, attribute: TelemetryAttribute): string {
  return `${orgId}/${deviceId}/telemetry/${attribute}`;
}

export interface ParsedTopic {
  orgId: string;
  deviceId: string;
  attribute: TelemetryAttribute;
}

export function parseTopic(t: string): ParsedTopic | null {
  const parts = t.split('/');
  if (parts.length !== 4 || parts[2] !== 'telemetry') return null;
  return { orgId: parts[0], deviceId: parts[1], attribute: parts[3] as TelemetryAttribute };
}

export interface HeartbeatPayload {
  connected: boolean;
  system_time: number;
  device_heartbeat_timestamp: number;
}

export interface GlobalPositionPayload {
  position: {
    latitude: number;
    longitude: number;
    height: number;
    elevation: number;
    gps_satellites: number;
  };
  speed: { horizontal: number; vertical: number };
  home_position: { latitude: number; longitude: number; distance: number };
  timestamp: number;
}

export interface AttitudePayload {
  roll: number;
  pitch: number;
  yaw: number;
}

export interface BatteryPayload {
  percent: number;
  voltage: number;
  temperature: number;
  remaining_flight_time: number;
}

export interface FlightStatusPayload {
  flight_status: FlightStatus;
  mode: 'auto' | 'manual';
  in_air: boolean;
  armed: boolean;
}

export interface AlertPayload {
  level: 'info' | 'warning' | 'error';
  code: string;
  message: string;
  timestamp: number;
}

export interface VideoPayload {
  enabled: boolean;
  url: string | null;
}

export type DockStatus = 'closed' | 'opening' | 'open' | 'closing';

export interface DockPayload {
  status: DockStatus;
  dock_location: { latitude: number; longitude: number; altitude: number };
  weather: {
    temperature: number;
    humidity: number;
    rainfall: number;
    wind: { speed: number; direction: number };
  };
}

export type CommandType = 'takeoff' | 'land';

export interface Command {
  deviceId: string;
  type: CommandType;
}

export interface CommandAck {
  ok: boolean;
  error?: string;
}

export interface SimControl {
  action: 'start' | 'stop' | 'reset';
  speed?: number;
}

export interface VideoControl {
  action: 'start' | 'stop';
  deviceId?: string;
}

export interface DeviceInfo {
  id: string;
  type: 'drone' | 'dock';
  name: string;
  dockId?: string;
  droneId?: string;
}

export interface DroneSnapshot {
  id: string;
  status: FlightStatus;
  latitude: number;
  longitude: number;
  height: number;
  heading: number;
  battery: number;
}

export interface SimSnapshot {
  running: boolean;
  speed: number;
  tick: number;
  drones: Record<string, DroneSnapshot>;
}

export const DEVICES_TOPIC = 'devices';

export interface AddDroneRequest {
  name?: string;
  latitude?: number;
  longitude?: number;
}

export interface PublishMessage {
  topic: string;
  payload: unknown;
}

export const CLIENT_EVENTS = {
  SUBSCRIBE: 'Subscribe',
  UNSUBSCRIBE: 'Unsubscribe',
  COMMAND: 'command',
} as const;

export const SIM_EVENTS = {
  PUBLISH: 'publish',
} as const;

export type FaultKind =
  | 'socket-kick'
  | 'socket-refuse'
  | 'socket-delay'
  | 'socket-drop'
  | 'sim-offline'
  | 'video-freeze'
  | 'video-stutter'
  | 'video-degrade'
  | 'video-flicker';

export const FAULT_KINDS: FaultKind[] = [
  'socket-kick',
  'socket-refuse',
  'socket-delay',
  'socket-drop',
  'sim-offline',
  'video-freeze',
  'video-stutter',
  'video-degrade',
  'video-flicker',
];

export interface FaultRequest {
  kind: FaultKind;
  /** Video faults only: one drone, or every drone when omitted. */
  deviceId?: string;
  /** How long the fault stays active. Omitted = until cleared (kick is instantaneous). */
  seconds?: number;
  /** socket-delay: milliseconds; socket-drop: percent 0..100; video-flicker: restart period in seconds. */
  value?: number;
}

export interface ActiveFault {
  kind: FaultKind;
  deviceId?: string;
  /** Epoch ms when it clears itself, or null when it stays until cleared. */
  until: number | null;
  value?: number;
}

export const INCIDENT_PARTICIPANT_ROLES = ['incident_commander', 'fire', 'police', 'medical', 'utility', 'observer'] as const;
export type IncidentParticipantRole = (typeof INCIDENT_PARTICIPANT_ROLES)[number];

export const INCIDENT_MARKER_CATEGORIES = ['Hazard', 'No-Go Zone', 'Staging', 'Casualty', 'Perimeter'] as const;
export type IncidentMarkerCategory = (typeof INCIDENT_MARKER_CATEGORIES)[number];

export interface IncidentCoordinate {
  latitude: number;
  longitude: number;
}

export type IncidentMarkerShape =
  | { kind: 'pin'; position: IncidentCoordinate }
  | { kind: 'circle'; center: IncidentCoordinate; radiusMeters: number }
  | { kind: 'polygon'; points: IncidentCoordinate[] };

export interface IncidentMapMarker {
  id: string;
  label: string;
  category: IncidentMarkerCategory;
  shape: IncidentMarkerShape;
  creatorId: string;
  creatorName: string;
  creatorRole: IncidentParticipantRole;
  createdAt: string;
  updatedAt: string;
}

export interface IncidentParticipantLocation extends IncidentCoordinate {
  participantId: string;
  name: string;
  role: IncidentParticipantRole;
  accuracy?: number;
  simulated: boolean;
  ts: string;
}

export type IncidentChatChannel =
  | { type: 'broadcast' }
  | { type: 'role'; role: IncidentParticipantRole }
  | { type: 'direct'; participantId: string };

export interface IncidentChatMessage {
  id: string;
  clientEventId: string;
  senderId: string;
  senderName: string;
  senderRole: IncidentParticipantRole;
  channel: IncidentChatChannel;
  text: string;
  ts: string;
}

export type IncidentFieldUpdateStatus = 'update' | 'need_assistance' | 'hazard' | 'resolved';

export interface IncidentAttachment {
  name: string;
  mimeType: string;
  dataUrl: string;
}

export interface IncidentFieldUpdate {
  id: string;
  clientEventId: string;
  senderId: string;
  senderName: string;
  senderRole: IncidentParticipantRole;
  status: IncidentFieldUpdateStatus;
  text: string;
  markerId?: string;
  location?: IncidentCoordinate;
  attachment?: IncidentAttachment;
  ts: string;
}

export const INCIDENT_FRESHNESS_STATES = ['Live', 'Delayed', 'Stale', 'Disconnected', 'Unavailable'] as const;
export type IncidentFreshness = (typeof INCIDENT_FRESHNESS_STATES)[number];

export interface IncidentStreamFreshness {
  deviceId: string;
  attribute: string;
  state: IncidentFreshness;
  lastSeenAt: string | null;
}

export interface IncidentParticipantFreshness {
  participantId: string;
  state: IncidentFreshness;
  lastSeenAt: string | null;
}

export interface IncidentFreshnessSnapshot {
  telemetry: IncidentStreamFreshness[];
  video: IncidentStreamFreshness[];
  participants: IncidentParticipantFreshness[];
}

export interface IncidentIntegrity {
  verified: boolean;
  headHash: string;
  sealed: boolean;
}

export type IncidentStatus = 'ACTIVE' | 'CLOSED';

export type IncidentEventType =
  | 'incident_created'
  | 'participant_joined'
  | 'participant_connected'
  | 'participant_disconnected'
  | 'participant_session_refreshed'
  | 'participant_location_updated'
  | 'drone_warning'
  | 'marker_created'
  | 'marker_updated'
  | 'marker_deleted'
  | 'chat_message'
  | 'field_update_created'
  | 'incident_closed';

export interface IncidentEvent<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  seq: number;
  ts: string;
  clientEventId: string | null;
  type: IncidentEventType;
  payload: TPayload;
  previousHash: string;
  hash: string;
}

export interface IncidentParticipantSnapshot {
  id: string;
  name: string;
  role: IncidentParticipantRole;
  connected: boolean;
  lastSeenAt?: string;
}

export interface IncidentSnapshot {
  id: string;
  name: string;
  status: IncidentStatus;
  createdAt: string;
  startedAt: string;
  closedAt?: string;
  droneIds: string[];
  participants: IncidentParticipantSnapshot[];
  ownerParticipantId: string;
  markers: IncidentMapMarker[];
  locations: IncidentParticipantLocation[];
  messages: IncidentChatMessage[];
  fieldUpdates: IncidentFieldUpdate[];
  lastSeq: number;
  sealedHash?: string;
}

export interface IncidentTelemetry {
  deviceId: string;
  attribute: string;
  payload: unknown;
  freshness: IncidentFreshness;
  ts: string;
}

/** Freshness thresholds (§8.1): < 3 s Live, 3-10 s Delayed, > 10 s Stale. */
export const INCIDENT_LIVE_FRESHNESS_MS = 3000;
export const INCIDENT_DELAYED_FRESHNESS_MS = 10_000;

/** Runtime QA bug switches (Milestone 4). All default to false. */
export const INCIDENT_BUG_KEYS = [
  'BUG_DUPLICATE_JOIN',
  'BUG_FROZEN_VIDEO_LIVE',
  'BUG_MARKER_SYNC_DROP',
  'BUG_CLOSED_ACCESS_LEAK',
  'BUG_STALE_TELEMETRY_MASK',
] as const;
export type IncidentBugKey = (typeof INCIDENT_BUG_KEYS)[number];
export type IncidentBugFlags = Record<IncidentBugKey, boolean>;

export function defaultIncidentBugs(): IncidentBugFlags {
  return Object.fromEntries(INCIDENT_BUG_KEYS.map((key) => [key, false])) as IncidentBugFlags;
}

export function isIncidentBugKey(value: unknown): value is IncidentBugKey {
  return typeof value === 'string' && (INCIDENT_BUG_KEYS as readonly string[]).includes(value);
}

/** Socket event broadcast on /incident whenever the bug flags change. */
export const INCIDENT_BUGS_EVENT = 'incident:bugs';

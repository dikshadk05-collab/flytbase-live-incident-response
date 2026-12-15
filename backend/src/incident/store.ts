import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  INCIDENT_MARKER_CATEGORIES,
  INCIDENT_PARTICIPANT_ROLES,
  type IncidentChatChannel,
  type IncidentChatMessage,
  type IncidentCoordinate,
  type IncidentEvent,
  type IncidentEventType,
  type IncidentFieldUpdate,
  type IncidentFieldUpdateStatus,
  type IncidentMapMarker,
  type IncidentMarkerCategory,
  type IncidentMarkerShape,
  type IncidentParticipantLocation,
  type IncidentParticipantRole,
  type IncidentParticipantSnapshot,
  type IncidentSnapshot,
  type IncidentStatus,
} from '@cockpit/protocol';

export interface IncidentLiveMetadata {
  id: string;
  status: IncidentStatus;
  droneIds: string[];
  participants: IncidentParticipantSnapshot[];
}
const GENESIS_HASH = '0'.repeat(64);

interface StoredParticipant extends IncidentParticipantSnapshot {
  sessionSecretHash: string;
}

interface IncidentRecord {
  id: string;
  name: string;
  status: IncidentStatus;
  createdAt: string;
  startedAt: string;
  closedAt?: string;
  droneIds: string[];
  inviteTokenHash: string | null;
  /** Kept after close only so BUG_CLOSED_ACCESS_LEAK can keep honouring the old link. */
  closedInviteTokenHash: string | null;
  ownerKeyHash: string;
  ownerParticipantId: string;
  participants: Map<string, StoredParticipant>;
  markers: Map<string, IncidentMapMarker>;
  locations: Map<string, IncidentParticipantLocation>;
  messages: IncidentChatMessage[];
  fieldUpdates: IncidentFieldUpdate[];
  clientEvents: Map<string, IncidentEvent>;
  events: IncidentEvent[];
  lastHash: string;
  sealedHash?: string;
}

export class IncidentStoreError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = 'IncidentStoreError';
  }
}

export interface CreatedIncident {
  incident: IncidentSnapshot;
  ownerKey: string;
  inviteToken: string;
}

export interface JoinedIncident {
  incidentId: string;
  participantId: string;
  sessionSecret: string;
  /** True when an earlier join by the same name and role was returned instead of a new participant. */
  existing?: boolean;
}

export interface JoinOptions {
  /** BUG_DUPLICATE_JOIN: always create a new participant, even for a repeated join. */
  allowDuplicate?: boolean;
  /** BUG_CLOSED_ACCESS_LEAK: keep admitting joins after the incident is closed. */
  allowClosed?: boolean;
}

export type IncidentAccess =
  | { kind: 'owner'; incident: IncidentRecord; participant: StoredParticipant }
  | { kind: 'participant'; incident: IncidentRecord; participant: StoredParticipant };

export type MarkerInput = Pick<IncidentMapMarker, 'label' | 'category' | 'shape'>;
export type FieldUpdateInput = Pick<IncidentFieldUpdate, 'status' | 'text' | 'markerId' | 'location' | 'attachment'>;

export class IncidentStore {
  private readonly incidents = new Map<string, IncidentRecord>();
  /** Session secrets of this process's joins, so a repeated join can return the same session. */
  private readonly sessionSecrets = new Map<string, string>();

  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.loadExisting();
  }

  create(droneIds: string[]): CreatedIncident {
    const uniqueDroneIds = [...new Set(droneIds)];
    const id = randomUUID();
    const ownerKey = randomBytes(16).toString('hex');
    const inviteToken = randomBytes(16).toString('hex');
    const ownerParticipantId = randomUUID();
    const createdAt = new Date().toISOString();
    const record: IncidentRecord = {
      id,
      name: `Incident ${createdAt.slice(0, 10)}`,
      status: 'ACTIVE',
      createdAt,
      startedAt: createdAt,
      droneIds: uniqueDroneIds,
      inviteTokenHash: this.hashSecret(inviteToken),
      closedInviteTokenHash: null,
      ownerKeyHash: this.hashSecret(ownerKey),
      ownerParticipantId,
      participants: new Map(),
      markers: new Map(),
      locations: new Map(),
      messages: [],
      fieldUpdates: [],
      clientEvents: new Map(),
      events: [],
      lastHash: GENESIS_HASH,
    };
    this.append(record, 'incident_created', {
      incidentId: id,
      name: record.name,
      createdAt,
      droneIds: uniqueDroneIds,
      inviteTokenHash: record.inviteTokenHash,
      ownerKeyHash: record.ownerKeyHash,
      ownerParticipantId,
      ownerName: 'Incident Lead',
      ownerRole: 'incident_commander',
    });
    this.incidents.set(id, record);
    return { incident: this.snapshot(record), ownerKey, inviteToken };
  }

  join(inviteToken: string, name: string, role: IncidentParticipantRole, options: JoinOptions = {}): JoinedIncident {
    const tokenHash = this.hashSecret(inviteToken);
    const incident = [...this.incidents.values()].find((candidate) =>
      (candidate.inviteTokenHash !== null && this.equalHash(candidate.inviteTokenHash, tokenHash))
      || (options.allowClosed === true && candidate.closedInviteTokenHash !== null && this.equalHash(candidate.closedInviteTokenHash, tokenHash)),
    );
    if (!incident) throw new IncidentStoreError('invalid or expired invite token', 404);
    if (incident.status !== 'ACTIVE' && options.allowClosed !== true) throw new IncidentStoreError('incident is closed', 410);

    if (!options.allowDuplicate) {
      // Joining is idempotent: the same name + role on the same invite is the same responder.
      const wantedName = name.trim().toLowerCase();
      const existing = [...incident.participants.values()].find((participant) =>
        participant.id !== incident.ownerParticipantId
        && participant.role === role
        && participant.name.trim().toLowerCase() === wantedName,
      );
      if (existing) return this.existingSession(incident, existing);
    }

    const participantId = randomUUID();
    const sessionSecret = randomBytes(32).toString('hex');
    this.append(incident, 'participant_joined', {
      participantId,
      name,
      role,
      sessionSecretHash: this.hashSecret(sessionSecret),
    });
    this.sessionSecrets.set(`${incident.id}:${participantId}`, sessionSecret);
    return { incidentId: incident.id, participantId, sessionSecret };
  }

  private existingSession(incident: IncidentRecord, participant: StoredParticipant): JoinedIncident {
    const key = `${incident.id}:${participant.id}`;
    let sessionSecret = this.sessionSecrets.get(key);
    if (!sessionSecret) {
      // Secrets are only stored hashed, so after a restart the session is re-issued and logged.
      sessionSecret = randomBytes(32).toString('hex');
      this.append(incident, 'participant_session_refreshed', {
        participantId: participant.id,
        sessionSecretHash: this.hashSecret(sessionSecret),
      });
      this.sessionSecrets.set(key, sessionSecret);
    }
    return { incidentId: incident.id, participantId: participant.id, sessionSecret, existing: true };
  }

  authenticate(incidentId: string, credentials: { ownerKey?: string; participantId?: string; sessionSecret?: string }): IncidentAccess | null {
    const incident = this.incidents.get(incidentId);
    if (!incident) return null;
    if (credentials.ownerKey && this.equalHash(incident.ownerKeyHash, this.hashSecret(credentials.ownerKey))) {
      const participant = incident.participants.get(incident.ownerParticipantId);
      return participant ? { kind: 'owner', incident, participant } : null;
    }
    if (!credentials.sessionSecret) return null;
    const participant = credentials.participantId
      ? incident.participants.get(credentials.participantId)
      : [...incident.participants.values()].find((candidate) => this.equalHash(candidate.sessionSecretHash, this.hashSecret(credentials.sessionSecret!)));
    if (!participant || !this.equalHash(participant.sessionSecretHash, this.hashSecret(credentials.sessionSecret))) return null;
    return { kind: 'participant', incident, participant };
  }

  close(incidentId: string, ownerKey: string): IncidentSnapshot {
    const incident = this.incidents.get(incidentId);
    if (!incident) throw new IncidentStoreError('incident not found', 404);
    if (!this.equalHash(incident.ownerKeyHash, this.hashSecret(ownerKey))) throw new IncidentStoreError('invalid owner key', 403);
    if (incident.status === 'CLOSED') return this.snapshot(incident);
    const closedAt = new Date().toISOString();
    this.append(incident, 'incident_closed', { closedAt, sealedHash: incident.lastHash });
    return this.snapshot(incident);
  }

  getSnapshot(incidentId: string): IncidentSnapshot | undefined {
    const incident = this.incidents.get(incidentId);
    return incident ? this.snapshot(incident) : undefined;
  }

  verifyIntegrity(incidentId: string) {
    const incident = this.incidents.get(incidentId);
    if (!incident) return undefined;
    try {
      this.verifyChain(incident.events, `${incident.id}.jsonl`);
      return { verified: true, headHash: incident.lastHash, sealed: incident.status === 'CLOSED' };
    } catch {
      return { verified: false, headHash: incident.lastHash, sealed: incident.status === 'CLOSED' };
    }
  }

  recordDroneWarning(incidentId: string, deviceId: string, alert: unknown): IncidentEvent | undefined {
    const incident = this.incidents.get(incidentId);
    if (!incident || incident.status !== 'ACTIVE' || !incident.droneIds.includes(deviceId)) return undefined;
    return this.append(incident, 'drone_warning', { deviceId, alert });
  }

  getSnapshotFor(incidentId: string, participantId: string, isOwner: boolean): IncidentSnapshot | undefined {
    const incident = this.incidents.get(incidentId);
    return incident ? this.snapshot(incident, { participantId, isOwner }) : undefined;
  }

  listSnapshots(): IncidentSnapshot[] {
    return [...this.incidents.values()].map((incident) => this.snapshot(incident));
  }

  getLiveMetadata(incidentId: string): IncidentLiveMetadata | undefined {
    const incident = this.incidents.get(incidentId);
    return incident ? this.liveMetadata(incident) : undefined;
  }

  listLiveMetadata(activeOnly = false): IncidentLiveMetadata[] {
    return [...this.incidents.values()]
      .filter((incident) => !activeOnly || incident.status === 'ACTIVE')
      .map((incident) => this.liveMetadata(incident));
  }

  getEvents(incidentId: string, participantId?: string, isOwner = false): IncidentEvent[] | undefined {
    const incident = this.incidents.get(incidentId);
    return incident?.events
      .filter((event) => this.canViewEvent(event, participantId, isOwner, incident))
      .map((event) => this.publicEvent(event));
  }

  publicEvent(event: IncidentEvent): IncidentEvent {
    const payload = { ...event.payload };
    delete payload.ownerKeyHash;
    delete payload.inviteTokenHash;
    delete payload.sessionSecretHash;
    return { ...event, payload };
  }

  createMarker(incidentId: string, actorId: string, clientEventId: string, input: MarkerInput): IncidentEvent {
    const incident = this.requireActive(incidentId);
    const actor = this.requireParticipant(incident, actorId);
    this.validateClientEventId(clientEventId);
    const duplicate = this.findClientEvent(incident, actorId, clientEventId);
    if (duplicate) return duplicate;
    this.validateMarkerInput(input);
    const ts = new Date().toISOString();
    const marker: IncidentMapMarker = {
      id: randomUUID(),
      shape: structuredClone(input.shape),
      label: input.label.trim(),
      category: input.category,
      creatorId: actor.id,
      creatorName: actor.name,
      creatorRole: actor.role,
      createdAt: ts,
      updatedAt: ts,
    };
    return this.appendClientEvent(incident, actorId, clientEventId, 'marker_created', { actorId, marker });
  }

  updateMarker(incidentId: string, actorId: string, markerId: string, clientEventId: string, input: MarkerInput): IncidentEvent {
    const incident = this.requireActive(incidentId);
    this.requireParticipant(incident, actorId);
    this.validateClientEventId(clientEventId);
    const duplicate = this.findClientEvent(incident, actorId, clientEventId);
    if (duplicate) return duplicate;
    const current = incident.markers.get(markerId);
    if (!current) throw new IncidentStoreError('marker not found', 404);
    this.validateMarkerInput(input);
    const marker: IncidentMapMarker = {
      ...current,
      label: input.label.trim(),
      category: input.category,
      shape: structuredClone(input.shape),
      updatedAt: new Date().toISOString(),
    };
    return this.appendClientEvent(incident, actorId, clientEventId, 'marker_updated', { actorId, marker });
  }

  deleteMarker(incidentId: string, actorId: string, markerId: string, clientEventId: string): IncidentEvent {
    const incident = this.requireActive(incidentId);
    this.requireParticipant(incident, actorId);
    this.validateClientEventId(clientEventId);
    const duplicate = this.findClientEvent(incident, actorId, clientEventId);
    if (duplicate) return duplicate;
    if (!incident.markers.has(markerId)) throw new IncidentStoreError('marker not found', 404);
    return this.appendClientEvent(incident, actorId, clientEventId, 'marker_deleted', { actorId, markerId });
  }

  createChatMessage(incidentId: string, actorId: string, clientEventId: string, channel: IncidentChatChannel, text: string): IncidentEvent {
    const incident = this.requireActive(incidentId);
    const actor = this.requireParticipant(incident, actorId);
    this.validateClientEventId(clientEventId);
    const duplicate = this.findClientEvent(incident, actorId, clientEventId);
    if (duplicate) return duplicate;
    if (!channel || typeof channel !== 'object') throw new IncidentStoreError('invalid chat channel', 400);
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > 4000) throw new IncidentStoreError('message must be between 1 and 4000 characters', 400);
    if (channel.type === 'role' && !isIncidentRole(channel.role)) throw new IncidentStoreError('invalid role channel', 400);
    if (channel.type === 'direct' && !incident.participants.has(channel.participantId)) throw new IncidentStoreError('direct-message recipient not found', 404);
    if (!['broadcast', 'role', 'direct'].includes(channel.type)) throw new IncidentStoreError('invalid chat channel', 400);
    const message: IncidentChatMessage = {
      id: randomUUID(),
      clientEventId,
      senderId: actor.id,
      senderName: actor.name,
      senderRole: actor.role,
      channel: { ...channel },
      text: trimmed,
      ts: new Date().toISOString(),
    };
    return this.appendClientEvent(incident, actorId, clientEventId, 'chat_message', { senderId: actorId, message });
  }

  createFieldUpdate(incidentId: string, actorId: string, clientEventId: string, input: FieldUpdateInput): IncidentEvent {
    const incident = this.requireActive(incidentId);
    const actor = this.requireParticipant(incident, actorId);
    this.validateClientEventId(clientEventId);
    const duplicate = this.findClientEvent(incident, actorId, clientEventId);
    if (duplicate) return duplicate;
    if (!input || typeof input !== 'object') throw new IncidentStoreError('invalid field update', 400);
    const text = input.text.trim();
    if (!text || text.length > 2000) throw new IncidentStoreError('field update must be between 1 and 2000 characters', 400);
    if (!(['update', 'need_assistance', 'hazard', 'resolved'] as string[]).includes(input.status)) throw new IncidentStoreError('invalid field update status', 400);
    if (input.markerId && !incident.markers.has(input.markerId)) throw new IncidentStoreError('linked marker not found', 404);
    if (input.attachment && (!input.attachment.dataUrl.startsWith(`data:${input.attachment.mimeType};base64,`) || !input.attachment.mimeType.startsWith('image/') || input.attachment.dataUrl.length > 900_000)) {
      throw new IncidentStoreError('attachment must be an image smaller than 650 KB', 400);
    }
    const update: IncidentFieldUpdate = {
      id: randomUUID(),
      clientEventId,
      senderId: actor.id,
      senderName: actor.name,
      senderRole: actor.role,
      status: input.status,
      text,
      markerId: input.markerId,
      location: input.location ? { ...input.location } : undefined,
      attachment: input.attachment ? { ...input.attachment } : undefined,
      ts: new Date().toISOString(),
    };
    return this.appendClientEvent(incident, actorId, clientEventId, 'field_update_created', { senderId: actorId, update });
  }

  updateLocation(incidentId: string, participantId: string, location: IncidentCoordinate, accuracy: number | undefined, simulated: boolean): IncidentParticipantLocation {
    const incident = this.requireActive(incidentId);
    const participant = this.requireParticipant(incident, participantId);
    this.validateCoordinate(location);
    if (accuracy !== undefined && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100_000)) throw new IncidentStoreError('invalid location accuracy', 400);
    const value: IncidentParticipantLocation = {
      participantId,
      name: participant.name,
      role: participant.role,
      ...location,
      accuracy,
      simulated,
      ts: new Date().toISOString(),
    };
    incident.locations.set(participantId, value);
    return { ...value };
  }

  removeLocation(incidentId: string, participantId: string): void {
    this.incidents.get(incidentId)?.locations.delete(participantId);
  }

  appendPresence(incidentId: string, participantId: string, connected: boolean): IncidentEvent | undefined {
    const incident = this.incidents.get(incidentId);
    const participant = incident?.participants.get(participantId);
    if (!incident || !participant || incident.status !== 'ACTIVE' || participant.connected === connected) return undefined;
    const type: IncidentEventType = connected ? 'participant_connected' : 'participant_disconnected';
    return this.append(incident, type, { participantId });
  }

  snapshotFor(incident: IncidentRecord, participantId?: string, isOwner = false): IncidentSnapshot {
    return this.snapshot(incident, participantId ? { participantId, isOwner } : undefined);
  }

  private snapshot(incident: IncidentRecord, viewer?: { participantId: string; isOwner: boolean }): IncidentSnapshot {
    return {
      id: incident.id,
      name: incident.name,
      status: incident.status,
      createdAt: incident.createdAt,
      startedAt: incident.startedAt,
      closedAt: incident.closedAt,
      droneIds: [...incident.droneIds],
      participants: [...incident.participants.values()].map(({ id, name, role, connected, lastSeenAt }) => ({ id, name, role, connected, ...(lastSeenAt ? { lastSeenAt } : {}) })),
      ownerParticipantId: incident.ownerParticipantId,
      markers: [...incident.markers.values()].map((marker) => ({ ...marker, shape: structuredClone(marker.shape) })),
      locations: [...incident.locations.values()].map((location) => ({ ...location })),
      messages: incident.messages
        .filter((message) => !viewer || this.canViewMessage(message, viewer.participantId, incident))
        .map((message) => ({ ...message, channel: { ...message.channel } })),
      fieldUpdates: incident.fieldUpdates.map((update) => ({ ...update, location: update.location ? { ...update.location } : undefined, attachment: update.attachment ? { ...update.attachment } : undefined })),
      lastSeq: incident.events.at(-1)?.seq ?? 0,
      sealedHash: incident.sealedHash,
    };
  }

  private liveMetadata(incident: IncidentRecord): IncidentLiveMetadata {
    return {
      id: incident.id,
      status: incident.status,
      droneIds: [...incident.droneIds],
      participants: [...incident.participants.values()].map(({ id, name, role, connected, lastSeenAt }) => ({ id, name, role, connected, ...(lastSeenAt ? { lastSeenAt } : {}) })),
    };
  }

  private append(incident: IncidentRecord, type: IncidentEventType, payload: Record<string, unknown>, clientEventId: string | null = null): IncidentEvent {
    const unsigned = {
      seq: incident.events.length + 1,
      ts: new Date().toISOString(),
      clientEventId,
      type,
      payload,
    };
    const hash = this.hashEvent(incident.lastHash, unsigned);
    const event: IncidentEvent = { ...unsigned, previousHash: incident.lastHash, hash };
    appendFileSync(this.pathFor(incident.id), `${JSON.stringify(event)}\n`, { encoding: 'utf8', flag: 'a' });
    incident.events.push(event);
    incident.lastHash = hash;
    this.apply(incident, event);
    return event;
  }

  private appendClientEvent(incident: IncidentRecord, actorId: string, clientEventId: string, type: IncidentEventType, payload: Record<string, unknown>): IncidentEvent {
    const event = this.append(incident, type, payload, clientEventId);
    incident.clientEvents.set(`${actorId}:${clientEventId}`, event);
    return event;
  }

  private findClientEvent(incident: IncidentRecord, actorId: string, clientEventId: string): IncidentEvent | undefined {
    return incident.clientEvents.get(`${actorId}:${clientEventId}`);
  }

  private requireActive(incidentId: string): IncidentRecord {
    const incident = this.incidents.get(incidentId);
    if (!incident) throw new IncidentStoreError('incident not found', 404);
    if (incident.status !== 'ACTIVE') throw new IncidentStoreError('incident is closed', 409);
    return incident;
  }

  private requireParticipant(incident: IncidentRecord, participantId: string): StoredParticipant {
    const participant = incident.participants.get(participantId);
    if (!participant) throw new IncidentStoreError('participant not found', 403);
    return participant;
  }

  private validateClientEventId(clientEventId: string): void {
    if (typeof clientEventId !== 'string' || clientEventId.length < 1 || clientEventId.length > 128) {
      throw new IncidentStoreError('clientEventId must be between 1 and 128 characters', 400);
    }
  }

  private validateCoordinate(value: IncidentCoordinate): void {
    if (!value || !Number.isFinite(value.latitude) || !Number.isFinite(value.longitude) || Math.abs(value.latitude) > 90 || Math.abs(value.longitude) > 180) {
      throw new IncidentStoreError('invalid map coordinate', 400);
    }
  }

  private validateMarkerInput(input: MarkerInput): void {
    if (!input || typeof input !== 'object') throw new IncidentStoreError('invalid marker', 400);
    const label = typeof input?.label === 'string' ? input.label.trim() : '';
    if (!label || label.length > 100) throw new IncidentStoreError('marker label must be between 1 and 100 characters', 400);
    if (!(INCIDENT_MARKER_CATEGORIES as readonly string[]).includes(input.category)) throw new IncidentStoreError('invalid marker category', 400);
    const shape = input.shape as IncidentMarkerShape;
    if (shape.kind === 'pin') {
      this.validateCoordinate(shape.position);
    } else if (shape.kind === 'circle') {
      this.validateCoordinate(shape.center);
      if (!Number.isFinite(shape.radiusMeters) || shape.radiusMeters < 5 || shape.radiusMeters > 100_000) throw new IncidentStoreError('circle radius must be between 5 and 100000 meters', 400);
    } else if (shape.kind === 'polygon') {
      if (!Array.isArray(shape.points) || shape.points.length < 3 || shape.points.length > 1000) throw new IncidentStoreError('polygon must have between 3 and 1000 points', 400);
      shape.points.forEach((point) => this.validateCoordinate(point));
    } else {
      throw new IncidentStoreError('invalid marker shape', 400);
    }
  }

  private apply(incident: IncidentRecord, event: IncidentEvent): void {
    const payload = event.payload;
    if (event.type === 'incident_created') {
      incident.id = String(payload.incidentId);
      incident.name = String(payload.name);
      incident.createdAt = String(payload.createdAt);
      incident.startedAt = incident.createdAt;
      incident.droneIds = Array.isArray(payload.droneIds) ? payload.droneIds.filter((id): id is string => typeof id === 'string') : [];
      incident.inviteTokenHash = typeof payload.inviteTokenHash === 'string' ? payload.inviteTokenHash : null;
      incident.ownerKeyHash = String(payload.ownerKeyHash ?? '');
      incident.ownerParticipantId = typeof payload.ownerParticipantId === 'string' ? payload.ownerParticipantId : `owner:${incident.id}`;
      incident.participants.set(incident.ownerParticipantId, {
        id: incident.ownerParticipantId,
        name: String(payload.ownerName ?? 'Incident Lead'),
        role: isIncidentRole(payload.ownerRole) ? payload.ownerRole : 'incident_commander',
        connected: false,
        sessionSecretHash: '',
      });
      incident.status = 'ACTIVE';
    } else if (event.type === 'participant_joined') {
      const id = String(payload.participantId);
      if (id) {
        incident.participants.set(id, {
          id,
          name: String(payload.name),
          role: payload.role as IncidentParticipantRole,
          connected: false,
          sessionSecretHash: String(payload.sessionSecretHash),
        });
      }
    } else if (event.type === 'participant_session_refreshed') {
      const participant = incident.participants.get(String(payload.participantId));
      if (participant && typeof payload.sessionSecretHash === 'string') participant.sessionSecretHash = payload.sessionSecretHash;
    } else if (event.type === 'participant_connected' || event.type === 'participant_disconnected') {
      const participant = incident.participants.get(String(payload.participantId));
      if (participant) {
        participant.connected = event.type === 'participant_connected';
        participant.lastSeenAt = event.ts;
      }
    } else if (event.type === 'marker_created' || event.type === 'marker_updated') {
      const marker = payload.marker as IncidentMapMarker | undefined;
      if (marker?.id) incident.markers.set(marker.id, marker);
    } else if (event.type === 'marker_deleted') {
      incident.markers.delete(String(payload.markerId));
    } else if (event.type === 'chat_message') {
      const message = payload.message as IncidentChatMessage | undefined;
      if (message?.id) incident.messages.push(message);
    } else if (event.type === 'field_update_created') {
      const update = payload.update as IncidentFieldUpdate | undefined;
      if (update?.id) incident.fieldUpdates.push(update);
    } else if (event.type === 'incident_closed') {
      incident.status = 'CLOSED';
      incident.closedAt = String(payload.closedAt);
      incident.closedInviteTokenHash = incident.inviteTokenHash;
      incident.inviteTokenHash = null;
      incident.sealedHash = event.hash;
      for (const participant of incident.participants.values()) {
        if (participant.id !== incident.ownerParticipantId) participant.connected = false;
      }
      incident.locations.clear();
    }
  }

  private canViewEvent(event: IncidentEvent, participantId: string | undefined, _isOwner: boolean, incident: IncidentRecord): boolean {
    if (event.type !== 'chat_message' || !participantId) return true;
    const message = event.payload.message as IncidentChatMessage | undefined;
    return message ? this.canViewMessage(message, participantId, incident) : false;
  }

  private canViewMessage(message: IncidentChatMessage, participantId: string, incident: IncidentRecord): boolean {
    if (message.channel.type === 'broadcast') return true;
    if (message.channel.type === 'role') return incident.participants.get(participantId)?.role === message.channel.role;
    return message.senderId === participantId || message.channel.participantId === participantId;
  }

  private loadExisting(): void {
    for (const filename of readdirSync(this.dataDir).filter((entry) => entry.endsWith('.jsonl'))) {
      const file = join(this.dataDir, filename);
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      if (!lines.length) continue;
      const events = lines.map((line) => JSON.parse(line) as IncidentEvent);
      this.verifyChain(events, file);
      const first = events[0];
      if (first.type !== 'incident_created') throw new Error(`Incident log ${filename} has no creation event`);
      const payload = first.payload;
      const incident: IncidentRecord = {
        id: String(payload.incidentId),
        name: String(payload.name),
        status: 'ACTIVE',
        createdAt: String(payload.createdAt),
        startedAt: String(payload.createdAt),
        droneIds: [],
        inviteTokenHash: null,
        closedInviteTokenHash: null,
        ownerKeyHash: '',
        ownerParticipantId: '',
        participants: new Map(),
        markers: new Map(),
        locations: new Map(),
        messages: [],
        fieldUpdates: [],
        clientEvents: new Map(),
        events: [],
        lastHash: GENESIS_HASH,
      };
      for (const event of events) {
        incident.events.push(event);
        incident.lastHash = event.hash;
        this.apply(incident, event);
        if (event.clientEventId) {
          const actorId = typeof event.payload.actorId === 'string' ? event.payload.actorId : typeof event.payload.senderId === 'string' ? event.payload.senderId : '';
          if (actorId) incident.clientEvents.set(`${actorId}:${event.clientEventId}`, event);
        }
      }
      if (filename !== `${incident.id}.jsonl`) throw new Error(`Incident log filename does not match id: ${filename}`);
      if (incident.status === 'ACTIVE') {
        for (const participant of incident.participants.values()) {
          if (participant.connected) {
            this.append(incident, 'participant_disconnected', {
              participantId: participant.id,
              reason: 'backend_restart',
            });
          }
        }
      } else {
        for (const participant of incident.participants.values()) participant.connected = false;
      }
      this.incidents.set(incident.id, incident);
    }
  }

  private verifyChain(events: IncidentEvent[], filename: string): void {
    let previousHash = GENESIS_HASH;
    events.forEach((event, index) => {
      if (event.seq !== index + 1 || event.previousHash !== previousHash || !event.payload || typeof event.payload !== 'object') {
        throw new Error(`Invalid incident log sequence in ${filename}`);
      }
      const { seq, ts, clientEventId, type, payload } = event;
      const expectedHash = this.hashEvent(previousHash, { seq, ts, clientEventId, type, payload });
      if (!this.equalHash(expectedHash, event.hash)) throw new Error(`Incident log hash mismatch in ${filename} at seq ${event.seq}`);
      if (event.type === 'incident_closed' && event.payload.sealedHash !== previousHash) {
        throw new Error(`Incident log seal mismatch in ${filename}`);
      }
      previousHash = event.hash;
    });
  }

  private hashEvent(previousHash: string, unsigned: Omit<IncidentEvent, 'previousHash' | 'hash'>): string {
    return createHash('sha256').update(previousHash).update('\n').update(JSON.stringify(unsigned)).digest('hex');
  }

  private hashSecret(secret: string): string {
    return createHash('sha256').update(secret).digest('hex');
  }

  private equalHash(left: string, right: string): boolean {
    const a = Buffer.from(left, 'hex');
    const b = Buffer.from(right, 'hex');
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
  }

  private pathFor(id: string): string {
    return join(this.dataDir, `${id}.jsonl`);
  }
}

export function isIncidentRole(value: unknown): value is IncidentParticipantRole {
  return typeof value === 'string' && (INCIDENT_PARTICIPANT_ROLES as readonly string[]).includes(value);
}
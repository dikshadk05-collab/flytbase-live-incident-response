import type { Server } from 'socket.io';
import { CLIENT_EVENTS, DRONE_ATTRIBUTES, INCIDENT_BUGS_EVENT, parseTopic, type IncidentChatChannel, type IncidentEvent, type IncidentFreshness, type IncidentFreshnessSnapshot, type IncidentIntegrity, type IncidentParticipantSnapshot, type IncidentStreamFreshness, type IncidentTelemetry, type PublishMessage } from '@cockpit/protocol';
import { IncidentStore, IncidentStoreError, type FieldUpdateInput, type MarkerInput } from './store.js';
import { incidentFreshness as freshnessFor } from './freshness.js';
import { BugConfig } from './bugs.js';

const ROOM_PREFIX = 'incident:';

interface IncidentSocketData {
  incidentId: string;
  participantId?: string;
  isOwner: boolean;
  role: string;
}

function roomFor(id: string): string {
  return `${ROOM_PREFIX}${id}`;
}

function roleRoomFor(id: string, role: string): string {
  return `${roomFor(id)}:role:${role}`;
}

function participantView(participant: IncidentParticipantSnapshot): IncidentParticipantSnapshot {
  return { ...participant };
}

export function attachIncidentNamespace(io: Server, store: IncidentStore, bugs: BugConfig = new BugConfig(null)) {
  const namespace = io.of('/incident');
  const unsubscribeBugs = bugs.subscribe((flags) => namespace.emit(INCIDENT_BUGS_EVENT, flags));
  const socketsByParticipant = new Map<string, Set<string>>();
  const notifiedClosed = new Set<string>();
  const telemetrySamples = new Map<string, TelemetrySample>();
  const deviceConnectivity = new Map<string, boolean>();
  const participantSeenAt = new Map<string, number>();
  const videoReports = new Map<string, VideoReport>();
  let simulatorHasConnected = false;
  let simulatorConnected = false;
  const sampleKey = (deviceId: string, attribute: string) => `${deviceId}:${attribute}`;
  const videoKey = (incidentId: string, deviceId: string, participantId: string) => `${incidentId}:${deviceId}:${participantId}`;
  const seenKey = (incidentId: string, participantId: string) => `${incidentId}:${participantId}`;
  /** BUG_STALE_TELEMETRY_MASK: stale telemetry keeps reporting Live. */
  const telemetryState = (state: IncidentFreshness): IncidentFreshness =>
    state === 'Stale' && bugs.isEnabled('BUG_STALE_TELEMETRY_MASK') ? 'Live' : state;

  const liveStateFor = (incidentId: string, verifyIntegrity = true): IncidentLiveState | undefined => {
    const incident = store.getLiveMetadata(incidentId);
    if (!incident) return undefined;
    const now = Date.now();
    const telemetry: IncidentTelemetry[] = [];
    const telemetryFreshness: IncidentStreamFreshness[] = [];
    const videoFreshness: IncidentStreamFreshness[] = [];
    for (const deviceId of incident.droneIds) {
      const attributes = new Set<string>(DRONE_ATTRIBUTES);
      for (const sample of telemetrySamples.values()) if (sample.deviceId === deviceId) attributes.add(sample.attribute);
      const disconnected = (simulatorHasConnected && !simulatorConnected) || deviceConnectivity.get(deviceId) === false;
      for (const attribute of attributes) {
        const sample = telemetrySamples.get(sampleKey(deviceId, attribute));
        const state = telemetryState(freshnessFor(sample?.receivedAt ?? null, now, disconnected));
        telemetryFreshness.push({ deviceId, attribute, state, lastSeenAt: sample ? new Date(sample.receivedAt).toISOString() : null });
        if (sample) telemetry.push({ deviceId, attribute, payload: sample.payload, freshness: state, ts: new Date(sample.receivedAt).toISOString() });
      }

      const videoSample = telemetrySamples.get(sampleKey(deviceId, 'video'));
      const videoPayload = asRecord(videoSample?.payload);
      let videoState: IncidentFreshness = 'Unavailable';
      let videoLastSeenAt: string | null = null;
      if (videoPayload?.enabled === true && typeof videoPayload.url === 'string' && !disconnected) {
        const reports = [...videoReports.values()].filter((report) => report.incidentId === incidentId && report.deviceId === deviceId);
        const states = reports.map((report) => report.status === 'stalled'
          ? 'Stale' as const
          : report.status === 'disconnected'
            ? 'Disconnected' as const
            : report.status === 'unavailable'
              ? 'Unavailable' as const
              : freshnessFor(report.receivedAt, now));
        const priority: Record<IncidentFreshness, number> = { Stale: 5, Disconnected: 4, Delayed: 3, Live: 2, Unavailable: 1 };
        videoState = states.sort((left, right) => priority[right] - priority[left])[0] ?? 'Unavailable';
        const newestReport = reports.sort((left, right) => right.receivedAt - left.receivedAt)[0];
        videoLastSeenAt = newestReport ? new Date(newestReport.receivedAt).toISOString() : null;
        // BUG_FROZEN_VIDEO_LIVE: a frozen or dropped feed keeps claiming to be Live.
        if (bugs.isEnabled('BUG_FROZEN_VIDEO_LIVE') && (videoState === 'Stale' || videoState === 'Disconnected')) videoState = 'Live';
      } else if (disconnected && videoSample) {
        videoState = 'Disconnected';
        videoLastSeenAt = new Date(videoSample.receivedAt).toISOString();
      } else if (videoSample) {
        videoState = videoPayload?.enabled === false ? 'Unavailable' : freshnessFor(videoSample.receivedAt, now);
        videoLastSeenAt = new Date(videoSample.receivedAt).toISOString();
      }
      videoFreshness.push({ deviceId, attribute: 'video', state: videoState, lastSeenAt: videoLastSeenAt });
    }

    const participantFreshness = incident.participants.map((participant) => {
      const persistedSeenAt = participant.lastSeenAt ? Date.parse(participant.lastSeenAt) : undefined;
      const seenAt = participantSeenAt.get(seenKey(incidentId, participant.id)) ?? persistedSeenAt;
      const state = participant.connected
        ? freshnessFor(seenAt ?? null, now)
        : seenAt === undefined ? 'Unavailable' as const : 'Disconnected' as const;
      return { participantId: participant.id, state, lastSeenAt: seenAt === undefined ? null : new Date(seenAt).toISOString() };
    });
    return {
      freshness: { telemetry: telemetryFreshness, video: videoFreshness, participants: participantFreshness },
      telemetry,
      integrity: verifyIntegrity
        ? store.verifyIntegrity(incidentId) ?? { verified: false, headHash: '', sealed: false }
        : { verified: true, headHash: '', sealed: incident.status === 'CLOSED' },
    };
  };

  const emitFreshnessFor = (incidentId: string) => {
    const liveState = liveStateFor(incidentId, false);
    if (liveState) namespace.to(roomFor(incidentId)).emit('incident:freshness', liveState.freshness);
  };

  const refreshFreshness = () => {
    for (const incident of store.listLiveMetadata()) {
      emitFreshnessFor(incident.id);
    }
  };
  const freshnessTimer = setInterval(refreshFreshness, 1000);
  freshnessTimer.unref();

  const broadcastEvent = (incidentId: string, event: IncidentEvent) => {
    const room = roomFor(incidentId);
    if (event.type === 'chat_message') {
      const message = event.payload.message as Record<string, unknown> | undefined;
      const channel = message?.channel as IncidentChatChannel | undefined;
      if (!message || !channel) return;
      if (channel.type === 'broadcast') {
        namespace.to(room).emit('incident:event', store.publicEvent(event));
        namespace.to(room).emit('chat:message', message);
        return;
      }
      const recipients = new Set<string>();
      for (const socket of namespace.sockets.values()) {
        const data = socket.data as IncidentSocketData;
        if (data.incidentId !== incidentId) continue;
        if (data.participantId === message.senderId) recipients.add(socket.id);
        if (channel.type === 'role' && data.role === channel.role) recipients.add(socket.id);
        if (channel.type === 'direct' && data.participantId === channel.participantId) recipients.add(socket.id);
      }
      for (const socketId of recipients) {
        const socket = namespace.sockets.get(socketId);
        socket?.emit('incident:event', store.publicEvent(event));
        socket?.emit('chat:message', message);
      }
      return;
    }
    namespace.to(room).emit('incident:event', store.publicEvent(event));
    if (event.type === 'participant_joined') {
      const participantId = String(event.payload.participantId);
      const participant = store.getSnapshot(incidentId)?.participants.find((entry) => entry.id === participantId);
      if (participant) namespace.to(room).emit('participant:joined', participantView(participant));
      namespace.to(room).emit('incident:participants', store.getSnapshot(incidentId)?.participants ?? []);
    } else if (event.type === 'participant_connected' || event.type === 'participant_disconnected') {
      const participantId = String(event.payload.participantId);
      const participant = store.getSnapshot(incidentId)?.participants.find((entry) => entry.id === participantId);
      if (participant) namespace.to(room).emit(event.type === 'participant_connected' ? 'participant:connected' : 'participant:disconnected', participantView(participant));
      namespace.to(room).emit('incident:participants', store.getSnapshot(incidentId)?.participants ?? []);
    } else if (event.type === 'incident_closed') {
      namespace.to(room).emit('incident:closed', { id: incidentId, status: 'CLOSED' });
    } else if (event.type === 'marker_created') {
      namespace.to(room).emit('marker:created', event.payload.marker);
    } else if (event.type === 'marker_updated') {
      namespace.to(room).emit('marker:updated', event.payload.marker);
    } else if (event.type === 'marker_deleted') {
      namespace.to(room).emit('marker:deleted', { markerId: event.payload.markerId });
    } else if (event.type === 'field_update_created') {
      namespace.to(room).emit('field-update:created', event.payload.update);
    } else if (event.type === 'drone_warning') {
      namespace.to(room).emit('drone:warning', event.payload);
    }
  };

  namespace.use((socket, next) => {
    const auth = socket.handshake.auth as Record<string, unknown> | undefined;
    const incidentId = typeof auth?.incidentId === 'string' ? auth.incidentId : '';
    const access = store.authenticate(incidentId, {
      ownerKey: typeof auth?.ownerKey === 'string' ? auth.ownerKey : undefined,
      participantId: typeof auth?.participantId === 'string' ? auth.participantId : undefined,
      sessionSecret: typeof auth?.sessionSecret === 'string' ? auth.sessionSecret : undefined,
    });
    if (!access) {
      next(new Error('unauthorized'));
      return;
    }
    if (access.kind === 'participant' && access.incident.status !== 'ACTIVE' && !bugs.isEnabled('BUG_CLOSED_ACCESS_LEAK')) {
      next(new Error('incident closed'));
      return;
    }
    socket.data.incidentId = incidentId;
    socket.data.participantId = access.participant.id;
    socket.data.isOwner = access.kind === 'owner';
    socket.data.role = access.participant.role;
    next();
  });

  namespace.on('connection', (socket) => {
    const data = socket.data as IncidentSocketData;
    const { incidentId, participantId, role } = data;
    const room = roomFor(incidentId);
    socket.join(room);
    if (role) socket.join(roleRoomFor(incidentId, role));
    socket.emit(INCIDENT_BUGS_EVENT, bugs.get());
    if (participantId) participantSeenAt.set(seenKey(incidentId, participantId), Date.now());

    const snapshot = participantId ? store.getSnapshotFor(incidentId, participantId, data.isOwner) : undefined;
    if (snapshot) {
      socket.emit('incident:snapshot', snapshot);
      socket.emit('incident:participants', snapshot.participants);
      socket.emit('participant:locations', snapshot.locations);
      const liveState = liveStateFor(incidentId);
      if (liveState) {
        socket.emit('incident:freshness', liveState.freshness);
        socket.emit('incident:telemetry:snapshot', liveState.telemetry);
        socket.emit('incident:integrity', liveState.integrity);
      }
      const auth = socket.handshake.auth as Record<string, unknown> | undefined;
      const lastSeq = Number(auth?.lastSeq ?? 0);
      if (Number.isSafeInteger(lastSeq) && lastSeq >= 0) {
        for (const event of store.getEvents(incidentId, participantId, data.isOwner) ?? []) {
          if (event.seq > lastSeq) socket.emit('incident:event', event);
        }
      }
    }

    if (participantId) {
      const key = `${incidentId}:${participantId}`;
      const sockets = socketsByParticipant.get(key) ?? new Set<string>();
      const wasConnected = sockets.size > 0;
      sockets.add(socket.id);
      socketsByParticipant.set(key, sockets);
      if (!wasConnected) {
        const event = store.appendPresence(incidentId, participantId, true);
        if (event) broadcastEvent(incidentId, event);
      }
      emitFreshnessFor(incidentId);
    }

    socket.on('participant:heartbeat', () => {
      if (!participantId) return;
      participantSeenAt.set(seenKey(incidentId, participantId), Date.now());
      emitFreshnessFor(incidentId);
    });

    socket.on('video:liveness', (body: unknown, ack?: (result: Record<string, unknown>) => void) => {
      try {
        const request = asRecord(body);
        const deviceId = stringField(request, 'deviceId');
        const status = stringField(request, 'status');
        const frameTime = numberField(request, 'frameTime');
        if (!participantId || !store.getSnapshot(incidentId)?.droneIds.includes(deviceId)) throw new IncidentStoreError('video is not assigned to this incident', 403);
        if (!['playing', 'stalled', 'disconnected', 'unavailable'].includes(status)) throw new IncidentStoreError('invalid video liveness status', 400);
        const key = videoKey(incidentId, deviceId, participantId);
        const previous = videoReports.get(key);
        const acceptedStatus = status === 'playing' && previous?.status === 'playing' && frameTime <= previous.frameTime ? 'stalled' : status;
        videoReports.set(key, { incidentId, deviceId, participantId, status: acceptedStatus as VideoReport['status'], frameTime, receivedAt: Date.now() });
        emitFreshnessFor(incidentId);
        ack?.({ ok: true, status: acceptedStatus });
      } catch (error) {
        ack?.({ ok: false, error: error instanceof Error ? error.message : 'invalid video liveness report' });
      }
    });

    socket.on(CLIENT_EVENTS.COMMAND, (_command: unknown, ack?: (result: { ok: false; error: string }) => void) => {
      ack?.({ ok: false, error: 'drone commands are not available in incident sessions' });
    });

    const handleWrite = (operation: () => IncidentEvent, ack?: (result: Record<string, unknown>) => void) => {
      try {
        const event = operation();
        if (event.type === 'marker_created' && bugs.isEnabled('BUG_MARKER_SYNC_DROP')) {
          // BUG_MARKER_SYNC_DROP: saved for the sender, never broadcast to the other participants.
          socket.emit('incident:event', store.publicEvent(event));
          socket.emit('marker:created', event.payload.marker);
        } else {
          broadcastEvent(incidentId, event);
        }
        ack?.({ ok: true, event });
      } catch (error) {
        ack?.({ ok: false, error: error instanceof Error ? error.message : 'incident operation failed' });
      }
    };

    socket.on('marker:create', (body: unknown, ack?: (result: Record<string, unknown>) => void) => {
      const request = asRecord(body);
      handleWrite(() => store.createMarker(incidentId, participantId ?? '', stringField(request, 'clientEventId'), request?.marker as MarkerInput), ack);
    });
    socket.on('marker:update', (body: unknown, ack?: (result: Record<string, unknown>) => void) => {
      const request = asRecord(body);
      handleWrite(() => store.updateMarker(incidentId, participantId ?? '', stringField(request, 'markerId'), stringField(request, 'clientEventId'), request?.marker as MarkerInput), ack);
    });
    socket.on('marker:delete', (body: unknown, ack?: (result: Record<string, unknown>) => void) => {
      const request = asRecord(body);
      handleWrite(() => store.deleteMarker(incidentId, participantId ?? '', stringField(request, 'markerId'), stringField(request, 'clientEventId')), ack);
    });
    socket.on('chat:send', (body: unknown, ack?: (result: Record<string, unknown>) => void) => {
      const request = asRecord(body);
      handleWrite(() => store.createChatMessage(incidentId, participantId ?? '', stringField(request, 'clientEventId'), request?.channel as IncidentChatChannel, stringField(request, 'text')), ack);
    });
    socket.on('field-update:create', (body: unknown, ack?: (result: Record<string, unknown>) => void) => {
      const request = asRecord(body);
      handleWrite(() => store.createFieldUpdate(incidentId, participantId ?? '', stringField(request, 'clientEventId'), request?.update as FieldUpdateInput), ack);
    });
    socket.on('participant:location:update', (body: unknown, ack?: (result: Record<string, unknown>) => void) => {
      try {
        const request = asRecord(body);
        const location = store.updateLocation(incidentId, participantId ?? '', {
          latitude: numberField(request, 'latitude'),
          longitude: numberField(request, 'longitude'),
        }, optionalNumberField(request, 'accuracy'), request?.simulated === true);
        namespace.to(room).emit('participant:location', location);
        ack?.({ ok: true, location });
      } catch (error) {
        ack?.({ ok: false, error: error instanceof Error ? error.message : 'invalid location' });
      }
    });

    socket.on('disconnect', () => {
      if (!participantId) return;
      const key = `${incidentId}:${participantId}`;
      const sockets = socketsByParticipant.get(key);
      sockets?.delete(socket.id);
      if (!sockets || sockets.size === 0) {
        socketsByParticipant.delete(key);
        store.removeLocation(incidentId, participantId);
        namespace.to(room).emit('participant:location:removed', { participantId });
        for (const [reportKey, report] of videoReports) {
          if (report.incidentId === incidentId && report.participantId === participantId) {
            videoReports.set(reportKey, { ...report, status: 'disconnected', receivedAt: Date.now() });
          }
        }
        const event = store.appendPresence(incidentId, participantId, false);
        if (event) broadcastEvent(incidentId, event);
        emitFreshnessFor(incidentId);
      }
    });
  });

  return {
    liveState: liveStateFor,
    setSimulatorConnected(connected: boolean): void {
      simulatorConnected = connected;
      if (connected) simulatorHasConnected = true;
      refreshFreshness();
    },
    close(): void {
      clearInterval(freshnessTimer);
      unsubscribeBugs();
    },
    publishTelemetry(message: PublishMessage): void {
      const parsed = parseTopic(message.topic);
      if (!parsed) return;
      const receivedAt = Date.now();
      const sample: TelemetrySample = { deviceId: parsed.deviceId, attribute: parsed.attribute, payload: message.payload, receivedAt };
      telemetrySamples.set(sampleKey(parsed.deviceId, parsed.attribute), sample);
      if (parsed.attribute === 'heartbeat') {
        const heartbeat = asRecord(message.payload);
        if (typeof heartbeat?.connected === 'boolean') deviceConnectivity.set(parsed.deviceId, heartbeat.connected);
      }
      for (const incident of getActiveIncidentSnapshots(store)) {
        if (!incident.droneIds.includes(parsed.deviceId)) continue;
        const alertPayload = parsed.attribute === 'alerts' ? asRecord(message.payload) : null;
        if (alertPayload && (alertPayload.level === 'warning' || alertPayload.level === 'error')) {
          const event = store.recordDroneWarning(incident.id, parsed.deviceId, message.payload);
          if (event) broadcastEvent(incident.id, event);
        }
        const freshness = telemetryState(freshnessFor(receivedAt, Date.now(), deviceConnectivity.get(parsed.deviceId) === false));
        const telemetry: IncidentTelemetry = {
          deviceId: parsed.deviceId,
          attribute: parsed.attribute,
          payload: message.payload,
          freshness,
          ts: new Date(receivedAt).toISOString(),
        };
        namespace.to(roomFor(incident.id)).emit('incident:telemetry', telemetry);
        emitFreshnessFor(incident.id);
      }
    },
    closeGuests(incidentId: string): void {
      if (!notifiedClosed.has(incidentId)) {
        const events = store.getEvents(incidentId) ?? [];
        const event = events.at(-1);
        if (event?.type === 'incident_closed') broadcastEvent(incidentId, event);
        notifiedClosed.add(incidentId);
      }
      // BUG_CLOSED_ACCESS_LEAK: the UI says CLOSED but guest sockets are never disconnected.
      if (bugs.isEnabled('BUG_CLOSED_ACCESS_LEAK')) return;
      for (const socket of namespace.sockets.values()) {
        const data = socket.data as IncidentSocketData;
        if (data.incidentId === incidentId && !data.isOwner) socket.disconnect(true);
      }
      for (const key of socketsByParticipant.keys()) {
        if (key.startsWith(`${incidentId}:`)) socketsByParticipant.delete(key);
      }
    },
  };
}

function getActiveIncidentSnapshots(store: IncidentStore) {
  return store.listLiveMetadata(true);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function stringField(source: Record<string, unknown> | null, key: string): string {
  const value = source?.[key];
  if (typeof value !== 'string' || value.length === 0) throw new IncidentStoreError(`${key} is required`, 400);
  return value;
}

function numberField(source: Record<string, unknown> | null, key: string): number {
  const value = source?.[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new IncidentStoreError(`${key} must be a finite number`, 400);
  return value;
}

function optionalNumberField(source: Record<string, unknown> | null, key: string): number | undefined {
  const value = source?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new IncidentStoreError(`${key} must be a finite number`, 400);
  return value;
}

interface TelemetrySample {
  deviceId: string;
  attribute: string;
  payload: unknown;
  receivedAt: number;
}

interface VideoReport {
  incidentId: string;
  deviceId: string;
  participantId: string;
  status: 'playing' | 'stalled' | 'disconnected' | 'unavailable';
  frameTime: number;
  receivedAt: number;
}

interface IncidentLiveState {
  freshness: IncidentFreshnessSnapshot;
  telemetry: IncidentTelemetry[];
  integrity: IncidentIntegrity;
}
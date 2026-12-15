import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { INCIDENT_BUG_KEYS, topic, type DeviceInfo, type IncidentBugFlags } from '@cockpit/protocol';
import { createApp } from '../src/app';
import { BugConfig } from '../src/incident/bugs';
import { IncidentStore } from '../src/incident/store';

const allOff = Object.fromEntries(INCIDENT_BUG_KEYS.map((key) => [key, false])) as IncidentBugFlags;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('BugConfig', () => {
  it('defaults every flag to false, merges patches, persists and reloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cockpit-bugs-'));
    try {
      const file = join(dir, 'bugs.json');
      const config = new BugConfig(file);
      expect(config.get()).toEqual(allOff);

      const seen: IncidentBugFlags[] = [];
      config.subscribe((flags) => seen.push(flags));
      config.update({ BUG_DUPLICATE_JOIN: true });
      config.update({ BUG_MARKER_SYNC_DROP: true });
      expect(seen).toHaveLength(2);
      expect(config.get()).toEqual({ ...allOff, BUG_DUPLICATE_JOIN: true, BUG_MARKER_SYNC_DROP: true });
      expect(JSON.parse(readFileSync(file, 'utf8')).bugs.BUG_DUPLICATE_JOIN).toBe(true);

      expect(new BugConfig(file).get()).toEqual(config.get());
      expect(config.reset()).toEqual(allOff);
      expect(new BugConfig(file).get()).toEqual(allOff);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unknown keys and non-boolean values without changing anything', () => {
    const config = new BugConfig(null);
    expect(() => config.update({ BUG_DUPLICATE_JOIN: true, BUG_NOPE: true })).toThrow('unknown bug flag');
    expect(() => config.update({ BUG_DUPLICATE_JOIN: 'yes' })).toThrow('must be a boolean');
    expect(() => config.update(null)).toThrow('object');
    expect(config.get()).toEqual(allOff);
  });

  it('survives a corrupt bugs.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cockpit-bugs-corrupt-'));
    try {
      const file = join(dir, 'bugs.json');
      writeFileSync(file, '{not json');
      expect(new BugConfig(file).get()).toEqual(allOff);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('IncidentStore idempotent join', () => {
  it('returns the existing session for a repeated name + role, and re-issues it after a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cockpit-join-'));
    try {
      const store = new IncidentStore(dir);
      const created = store.create(['drone-1']);
      const first = store.join(created.inviteToken, 'Alex', 'observer');
      const again = store.join(created.inviteToken, '  alex ', 'observer');
      expect(again).toMatchObject({ participantId: first.participantId, sessionSecret: first.sessionSecret, existing: true });
      const other = store.join(created.inviteToken, 'Alex', 'fire');
      expect(other.participantId).not.toBe(first.participantId);
      expect(store.getSnapshot(created.incident.id)?.participants).toHaveLength(3);

      const duplicate = store.join(created.inviteToken, 'Alex', 'observer', { allowDuplicate: true });
      expect(duplicate.participantId).not.toBe(first.participantId);

      const restarted = new IncidentStore(dir);
      const refreshed = restarted.join(created.inviteToken, 'Alex', 'fire');
      expect(refreshed.participantId).toBe(other.participantId);
      expect(refreshed.sessionSecret).not.toBe(other.sessionSecret);
      expect(restarted.authenticate(created.incident.id, { participantId: refreshed.participantId, sessionSecret: refreshed.sessionSecret })?.kind).toBe('participant');
      expect(restarted.authenticate(created.incident.id, { participantId: other.participantId, sessionSecret: other.sessionSecret })).toBeNull();
      expect(restarted.getEvents(created.incident.id)?.some((event) => event.type === 'participant_session_refreshed')).toBe(true);
      expect(restarted.getEvents(created.incident.id)?.every((event) => !('sessionSecretHash' in event.payload))).toBe(true);
      expect(new IncidentStore(dir).verifyIntegrity(created.incident.id)?.verified).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('bug injection API', () => {
  let app: ReturnType<typeof createApp>;
  let baseUrl = '';
  let dataDir = '';

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cockpit-incident-bugs-'));
    app = createApp({
      simSharedSecret: 'sim-secret',
      simUrl: 'http://127.0.0.1:1',
      corsOrigin: ['*'],
      orgId: 'flytbase',
      videoApiUrl: 'http://127.0.0.1:1',
      videoRtspInternal: 'rtsp://localhost:8554',
      videoWhepPublicUrl: 'http://localhost:8889',
      videoSampleFiles: ['/samples/sample-1.mp4'],
      incidentDataDir: dataDir,
      bugsFile: join(dataDir, 'bugs.json'),
      listDevices: async (): Promise<DeviceInfo[]> => [
        { id: 'drone-1', type: 'drone', name: 'Drone 1' },
        { id: 'drone-2', type: 'drone', name: 'Drone 2' },
      ],
    });
    await new Promise<void>((resolve) => app.httpServer.listen(0, resolve));
    const address = app.httpServer.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterEach(() => {
    app.bugs.reset();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    app.incidentSockets?.close();
    app.io.close();
    app.httpServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const setBugs = (bugs: unknown) => request(app.app).post('/api/incidents/debug/bugs').send({ bugs });
  const newIncident = async (droneIds = ['drone-1']) => (await request(app.app).post('/api/incidents').send({ droneIds })).body as {
    id: string; ownerKey: string; inviteToken: string;
  };
  const join = (token: string, name: string, role = 'observer') => request(app.app).post(`/api/incidents/join/${token}`).send({ name, role });
  const guestAuth = (joined: { incidentId: string; participantId: string; sessionSecret: string }) => ({
    incidentId: joined.incidentId, participantId: joined.participantId, sessionSecret: joined.sessionSecret, lastSeq: 0,
  });
  const connectIncident = (auth: Record<string, unknown>) => new Promise<Socket>((resolve, reject) => {
    const socket = ioc(`${baseUrl}/incident`, { auth, transports: ['websocket'], reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
  const ack = <T = { ok: boolean }>(socket: Socket, event: string, body: unknown) => new Promise<T>((resolve) => socket.emit(event, body, resolve));
  const markerBody = (clientEventId: string, label: string) => ({
    clientEventId,
    marker: { label, category: 'Hazard', shape: { kind: 'pin', position: { latitude: 37.7, longitude: -122.4 } } },
  });

  it('reads, validates, updates and persists the bug flags', async () => {
    expect((await request(app.app).get('/api/incidents/debug/bugs')).body).toEqual({ bugs: allOff });
    expect((await setBugs({ BUG_NOPE: true })).status).toBe(400);
    expect((await setBugs({ BUG_DUPLICATE_JOIN: 'yes' })).status).toBe(400);
    expect((await request(app.app).post('/api/incidents/debug/bugs').send({})).status).toBe(400);

    const updated = await setBugs({ BUG_DUPLICATE_JOIN: true });
    expect(updated.status).toBe(200);
    expect(updated.body.bugs).toEqual({ ...allOff, BUG_DUPLICATE_JOIN: true });
    expect((await request(app.app).get('/api/incidents/debug/bugs')).body.bugs.BUG_DUPLICATE_JOIN).toBe(true);
    expect(JSON.parse(readFileSync(join(dataDir, 'bugs.json'), 'utf8')).bugs.BUG_DUPLICATE_JOIN).toBe(true);
  });

  it('broadcasts flag changes to /incident sockets and sends current flags on connect', async () => {
    const incident = await newIncident();
    const joined = await join(incident.inviteToken, 'Alex');
    const sockets: Socket[] = [];
    const initial = new Promise<IncidentBugFlags>((resolve) => {
      const socket = ioc(`${baseUrl}/incident`, { auth: guestAuth(joined.body), transports: ['websocket'], reconnection: false });
      socket.once('incident:bugs', (flags: IncidentBugFlags) => resolve(flags));
      sockets.push(socket);
    });
    expect(await initial).toEqual(allOff);
    const changed = new Promise<IncidentBugFlags>((resolve) => sockets[0].once('incident:bugs', resolve));
    await setBugs({ BUG_MARKER_SYNC_DROP: true });
    expect(await changed).toEqual({ ...allOff, BUG_MARKER_SYNC_DROP: true });
    sockets.forEach((socket) => socket.close());
  });

  it('BUG_DUPLICATE_JOIN: join is idempotent by default and duplicates when enabled', async () => {
    const incident = await newIncident();
    const first = await join(incident.inviteToken, 'Alex');
    const second = await join(incident.inviteToken, 'Alex');
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ participantId: first.body.participantId, sessionSecret: first.body.sessionSecret });
    const participants = async () => (await request(app.app).get(`/api/incidents/${incident.id}`).set('x-incident-owner-key', incident.ownerKey)).body.incident.participants as unknown[];
    expect(await participants()).toHaveLength(2);

    await setBugs({ BUG_DUPLICATE_JOIN: true });
    const duplicate = await join(incident.inviteToken, 'Alex');
    expect(duplicate.status).toBe(201);
    expect(duplicate.body.participantId).not.toBe(first.body.participantId);
    expect(await participants()).toHaveLength(3);
  });

  it('BUG_MARKER_SYNC_DROP: other participants miss marker_created until the bug is off', async () => {
    const incident = await newIncident();
    const rae = await join(incident.inviteToken, 'Rae', 'fire');
    const morgan = await join(incident.inviteToken, 'Morgan', 'police');
    const sender = await connectIncident(guestAuth(rae.body));
    const receiver = await connectIncident(guestAuth(morgan.body));

    await setBugs({ BUG_MARKER_SYNC_DROP: true });
    let receiverSawMarker = false;
    receiver.on('marker:created', () => { receiverSawMarker = true; });
    const senderSawMarker = new Promise((resolve) => sender.once('marker:created', resolve));
    expect((await ack(sender, 'marker:create', markerBody('drop-1', 'Dropped'))).ok).toBe(true);
    await senderSawMarker;
    await sleep(100);
    expect(receiverSawMarker).toBe(false);
    const saved = await request(app.app).get(`/api/incidents/${incident.id}`)
      .set('x-incident-participant-id', morgan.body.participantId)
      .set('x-incident-session-secret', morgan.body.sessionSecret);
    expect(saved.body.incident.markers).toHaveLength(1);

    await setBugs({ BUG_MARKER_SYNC_DROP: false });
    const delivered = new Promise<{ label: string }>((resolve) => receiver.once('marker:created', resolve));
    expect((await ack(sender, 'marker:create', markerBody('sync-1', 'Synced'))).ok).toBe(true);
    expect((await delivered).label).toBe('Synced');
    sender.close();
    receiver.close();
  });

  it('BUG_CLOSED_ACCESS_LEAK: guests stay connected and new joins are admitted after close', async () => {
    await setBugs({ BUG_CLOSED_ACCESS_LEAK: true });
    const incident = await newIncident();
    const joined = await join(incident.inviteToken, 'Alex');
    const guest = await connectIncident(guestAuth(joined.body));
    let disconnected = false;
    guest.on('disconnect', () => { disconnected = true; });
    const closedNotice = new Promise((resolve) => guest.once('incident:closed', resolve));

    const closed = await request(app.app).post(`/api/incidents/${incident.id}/close`).send({ ownerKey: incident.ownerKey });
    expect(closed.body.incident.status).toBe('CLOSED');
    await closedNotice;
    await sleep(100);
    expect(disconnected).toBe(false);
    expect(guest.connected).toBe(true);
    expect((await join(incident.inviteToken, 'Taylor', 'fire')).status).toBe(201);
    guest.close();
  });

  it('closing without the bug rejects new joins and disconnects guests', async () => {
    const incident = await newIncident();
    const joined = await join(incident.inviteToken, 'Alex');
    const guest = await connectIncident(guestAuth(joined.body));
    const disconnected = new Promise<string>((resolve) => guest.once('disconnect', resolve));
    await request(app.app).post(`/api/incidents/${incident.id}/close`).send({ ownerKey: incident.ownerKey });
    expect(await disconnected).toBe('io server disconnect');
    expect((await join(incident.inviteToken, 'Taylor', 'fire')).status).toBe(404);
  });

  it('BUG_STALE_TELEMETRY_MASK: telemetry older than 10 s reads Live only while enabled', async () => {
    const incident = await newIncident(['drone-1']);
    app.publish({ topic: topic('flytbase', 'drone-1', 'battery'), payload: { percent: 50 } });
    const realNow = Date.now();
    const batteryState = (offsetMs: number) => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + offsetMs);
      try {
        return app.incidentSockets?.liveState(incident.id)?.freshness.telemetry.find((s) => s.deviceId === 'drone-1' && s.attribute === 'battery')?.state;
      } finally {
        spy.mockRestore();
      }
    };
    expect(batteryState(0)).toBe('Live');
    expect(batteryState(5000)).toBe('Delayed');
    expect(batteryState(11_000)).toBe('Stale');
    await setBugs({ BUG_STALE_TELEMETRY_MASK: true });
    expect(batteryState(11_000)).toBe('Live');
  });

  it('BUG_FROZEN_VIDEO_LIVE: a stalled feed reads Stale, or Live while the bug is enabled', async () => {
    const incident = await newIncident(['drone-2']);
    const joined = await join(incident.inviteToken, 'Rae', 'fire');
    const guest = await connectIncident(guestAuth(joined.body));
    app.publish({ topic: topic('flytbase', 'drone-2', 'video'), payload: { enabled: true, url: 'http://video.example/whep' } });
    const videoState = () => app.incidentSockets?.liveState(incident.id)?.freshness.video.find((v) => v.deviceId === 'drone-2')?.state;

    await ack(guest, 'video:liveness', { deviceId: 'drone-2', status: 'playing', frameTime: 1 });
    expect(videoState()).toBe('Live');
    await ack(guest, 'video:liveness', { deviceId: 'drone-2', status: 'playing', frameTime: 1 });
    expect(videoState()).toBe('Stale');
    await ack(guest, 'video:liveness', { deviceId: 'drone-2', status: 'disconnected', frameTime: 1 });
    expect(videoState()).toBe('Disconnected');

    await setBugs({ BUG_FROZEN_VIDEO_LIVE: true });
    expect(videoState()).toBe('Live');
    guest.close();
  });
});

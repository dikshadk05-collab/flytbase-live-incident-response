import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { createApp } from '../src/app';
import { DEVICES_TOPIC, topic, type DeviceInfo } from '@cockpit/protocol';

const SIM_SECRET = 'sim-secret';
let app: ReturnType<typeof createApp>;
let baseUrl = '';
let incidentDataDir = '';

beforeAll(async () => {
  incidentDataDir = mkdtempSync(join(tmpdir(), 'cockpit-incidents-'));
  app = createApp({
    simSharedSecret: SIM_SECRET,
    simUrl: 'http://127.0.0.1:1',
    corsOrigin: ['*'],
    orgId: 'flytbase',
    videoApiUrl: 'http://127.0.0.1:1',
    videoRtspInternal: 'rtsp://localhost:8554',
    videoWhepPublicUrl: 'http://localhost:8889',
    videoSampleFiles: ['/samples/sample-1.mp4', '/samples/sample-2.mp4'],
    incidentDataDir,
    listDevices: async (): Promise<DeviceInfo[]> => [
      { id: 'drone-1', type: 'drone', name: 'Drone 1' },
      { id: 'drone-2', type: 'drone', name: 'Drone 2' },
      { id: 'drone-3', type: 'drone', name: 'Drone 3' },
      { id: 'dock-1', type: 'dock', name: 'Dock 1' },
    ],
  });
  await new Promise<void>((r) => app.httpServer.listen(0, r));
  const addr = app.httpServer.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(() => {
  app.incidentSockets.close();
  app.io.close();
  app.httpServer.close();
  rmSync(incidentDataDir, { recursive: true, force: true });
});

function connect(auth: Record<string, unknown>, ns = '/'): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioc(`${baseUrl}${ns}`, { auth, transports: ['websocket'], reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(e));
  });
}

describe('http', () => {
  it('serves health without auth and the dashboard page', async () => {
    const h = await request(app.app).get('/api/health');
    expect(h.status).toBe(200);
    expect(h.body.simulator).toBe('disconnected');
    const d = await request(app.app).get('/dashboard');
    expect(d.status).toBe(200);
    expect(d.text).toContain('Cockpit Control Panel');
  });

  it('validates control bodies and reports 502 when the simulator is unreachable', async () => {
    expect((await request(app.app).post('/api/control/sim').send({ action: 'bogus' })).status).toBe(400);
    expect((await request(app.app).post('/api/control/command').send({ deviceId: 'drone-1', type: 'fly' })).status).toBe(400);
    expect((await request(app.app).post('/api/control/command').send({ deviceId: 'drone-1', type: 'takeoff' })).status).toBe(502);
  });

  it('creates, joins, reads and closes an authorized incident', async () => {
    expect((await request(app.app).post('/api/incidents').send({ droneIds: ['dock-1'] })).status).toBe(400);
    const created = await request(app.app).post('/api/incidents').send({ droneIds: ['drone-3'] });
    expect(created.status).toBe(201);
    expect(created.body.inviteToken).toMatch(/^[a-f0-9]{32}$/);
    expect(created.body.ownerKey).toMatch(/^[a-f0-9]{32}$/);
    const { id, inviteToken, ownerKey } = created.body as { id: string; inviteToken: string; ownerKey: string };

    expect((await request(app.app).get(`/api/incidents/${id}`)).status).toBe(401);
    const joined = await request(app.app).post(`/api/incidents/join/${inviteToken}`).send({ name: 'Alex', role: 'observer' });
    expect(joined.status).toBe(201);
    expect(joined.body).toMatchObject({ incidentId: id, participantId: expect.any(String), sessionSecret: expect.any(String) });

    const guestHeaders = {
      'x-incident-participant-id': joined.body.participantId,
      'x-incident-session-secret': joined.body.sessionSecret,
    };
    const metadata = await request(app.app).get(`/api/incidents/${id}`).set(guestHeaders);
    expect(metadata.status).toBe(200);
    expect(metadata.body.incident.status).toBe('ACTIVE');
    expect(metadata.body.incident.participants).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: created.body.incident.ownerParticipantId, role: 'incident_commander' }),
    ]));
    expect(metadata.body.events.map((event: { type: string }) => event.type)).toEqual(['incident_created', 'participant_joined']);
    expect(metadata.body.events[0].payload).not.toHaveProperty('ownerKeyHash');
    expect(metadata.body.events[1].payload).not.toHaveProperty('sessionSecretHash');

    expect((await request(app.app).post(`/api/incidents/${id}/close`).send({ ownerKey: 'wrong' })).status).toBe(403);
    const closed = await request(app.app).post(`/api/incidents/${id}/close`).send({ ownerKey });
    expect(closed.status).toBe(200);
    expect(closed.body.incident.status).toBe('CLOSED');
    expect(closed.body.sealedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(closed.body.integrity).toMatchObject({ verified: true, sealed: true });
    expect((await request(app.app).post(`/api/incidents/join/${inviteToken}`).send({ name: 'Taylor', role: 'fire' })).status).toBe(404);
    expect((await request(app.app).get(`/api/incidents/${id}`).set(guestHeaders)).body.incident.status).toBe('CLOSED');
  });
});

describe('socket', () => {
  it('refuses a simulator without the shared secret', async () => {
    await expect(connect({ secret: 'wrong' }, '/sim')).rejects.toThrow('unauthorized');
  });

  it('accepts clients without auth, fans out publishes and replays retained values', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    const client = await connect({ 'org-id': 'flytbase' });
    const t = topic('flytbase', 'drone-1', 'battery');

    const first = new Promise<unknown>((r) => client.once(t, r));
    client.emit('Subscribe', { topic: t });
    sim.emit('publish', { topic: t, payload: { percent: 77 } });
    expect(await first).toEqual({ percent: 77 });

    sim.emit('publish', { topic: DEVICES_TOPIC, payload: [{ id: 'drone-1', type: 'drone', name: 'Drone 1' }] });
    await new Promise((r) => setTimeout(r, 50));

    const late = await connect({});
    const replayedBattery = new Promise<unknown>((r) => late.once(t, r));
    const replayedDevices = new Promise<unknown>((r) => late.once(DEVICES_TOPIC, r));
    late.emit('Subscribe', { topic: t });
    late.emit('Subscribe', { topic: DEVICES_TOPIC });
    expect(await replayedBattery).toEqual({ percent: 77 });
    expect(await replayedDevices).toEqual([{ id: 'drone-1', type: 'drone', name: 'Drone 1' }]);

    const ack = await new Promise<{ ok: boolean; error?: string }>((r) => late.emit('command', { deviceId: 'drone-1' }, r));
    expect(ack.ok).toBe(false);

    sim.close();
    client.close();
    late.close();
  });

  it('replays incident events, scopes telemetry and disconnects guests on close', async () => {
    const created = await request(app.app).post('/api/incidents').send({ droneIds: ['drone-1'] });
    const joined = await request(app.app).post(`/api/incidents/join/${created.body.inviteToken}`).send({ name: 'Alex', role: 'observer' });
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    const guest = ioc(`${baseUrl}/incident`, {
      auth: {
        incidentId: joined.body.incidentId,
        participantId: joined.body.participantId,
        sessionSecret: joined.body.sessionSecret,
        lastSeq: 0,
      },
      transports: ['websocket'],
      reconnection: false,
    });
    let resolveReplay!: (event: { seq: number }) => void;
    const replayPromise = new Promise<{ seq: number }>((resolve) => { resolveReplay = resolve; });
    guest.on('incident:event', (event: { seq: number }) => {
      if (event.seq === 2) resolveReplay(event);
    });
    const snapshotPromise = new Promise<{ id: string; droneIds: string[] }>((resolve) => guest.once('incident:snapshot', resolve));
    await new Promise<void>((resolve, reject) => {
      guest.once('connect', () => resolve());
      guest.once('connect_error', reject);
    });
    const snapshot = await snapshotPromise;
    expect(snapshot).toMatchObject({ id: joined.body.incidentId, droneIds: ['drone-1'] });
    expect((await replayPromise).seq).toBe(2);

    const commandAck = await new Promise<{ ok: boolean; error?: string }>((resolve) => guest.emit('command', { deviceId: 'drone-1', type: 'takeoff' }, resolve));
    expect(commandAck.ok).toBe(false);

    const telemetryPromise = new Promise<{ deviceId: string; freshness: string }>((resolve) => guest.once('incident:telemetry', resolve));
    sim.emit('publish', { topic: topic('flytbase', 'drone-1', 'battery'), payload: { percent: 64 } });
    expect(await telemetryPromise).toMatchObject({ deviceId: 'drone-1', freshness: 'Live' });

    let leakedTelemetry = false;
    guest.on('incident:telemetry', (message: { deviceId: string }) => {
      if (message.deviceId === 'drone-2') leakedTelemetry = true;
    });
    sim.emit('publish', { topic: topic('flytbase', 'drone-2', 'battery'), payload: { percent: 20 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(leakedTelemetry).toBe(false);

    const disconnected = new Promise<string>((resolve) => guest.once('disconnect', resolve));
    const closed = await request(app.app).post(`/api/incidents/${joined.body.incidentId}/close`).send({ ownerKey: created.body.ownerKey });
    expect(closed.status).toBe(200);
    expect(await disconnected).toBe('io server disconnect');
    sim.close();
  });

  it('persists collaboration commands, delivers locations, and keeps direct chat private', async () => {
    const created = await request(app.app).post('/api/incidents').send({ droneIds: ['drone-1'] });
    const joinFire = await request(app.app).post(`/api/incidents/join/${created.body.inviteToken}`).send({ name: 'Rae', role: 'fire' });
    const joinPolice = await request(app.app).post(`/api/incidents/join/${created.body.inviteToken}`).send({ name: 'Morgan', role: 'police' });
    const joinObserver = await request(app.app).post(`/api/incidents/join/${created.body.inviteToken}`).send({ name: 'Sam', role: 'observer' });
    const makeGuest = (joined: typeof joinFire) => connect({
      incidentId: joined.body.incidentId,
      participantId: joined.body.participantId,
      sessionSecret: joined.body.sessionSecret,
      lastSeq: joined.body.incident?.lastSeq ?? 0,
    }, '/incident');
    const fire = await makeGuest(joinFire);
    const police = await makeGuest(joinPolice);
    const observer = await makeGuest(joinObserver);

    const markerBroadcast = new Promise<{ id: string; label: string }>((resolve) => police.once('marker:created', resolve));
    const markerAck = await new Promise<{ ok: boolean; event?: { payload: { marker: { id: string } } } }>((resolve) => fire.emit('marker:create', {
      clientEventId: 'marker-from-fire-1',
      marker: { label: 'East access', category: 'Hazard', shape: { kind: 'pin', position: { latitude: 37.7, longitude: -122.4 } } },
    }, resolve));
    expect(markerAck.ok).toBe(true);
    const marker = await markerBroadcast;
    expect(marker.label).toBe('East access');

    const fieldAck = await new Promise<{ ok: boolean }>((resolve) => fire.emit('field-update:create', {
      clientEventId: 'field-from-fire-1',
      update: { status: 'hazard', text: 'Smoke at the east access', markerId: marker.id },
    }, resolve));
    expect(fieldAck.ok).toBe(true);

    const locationBroadcast = new Promise<{ participantId: string; latitude: number; simulated: boolean }>((resolve) => police.once('participant:location', resolve));
    const locationAck = await new Promise<{ ok: boolean }>((resolve) => fire.emit('participant:location:update', {
      latitude: 37.71,
      longitude: -122.41,
      accuracy: 10,
      simulated: true,
    }, resolve));
    expect(locationAck.ok).toBe(true);
    expect(await locationBroadcast).toMatchObject({ participantId: joinFire.body.participantId, latitude: 37.71, simulated: true });

    let observerReceivedDirect = false;
    observer.on('chat:message', () => { observerReceivedDirect = true; });
    const directMessage = new Promise<{ text: string; channel: { type: string } }>((resolve) => police.once('chat:message', resolve));
    const chatAck = await new Promise<{ ok: boolean }>((resolve) => fire.emit('chat:send', {
      clientEventId: 'direct-from-fire-1',
      channel: { type: 'direct', participantId: joinPolice.body.participantId },
      text: 'East access is blocked',
    }, resolve));
    expect(chatAck.ok).toBe(true);
    expect(await directMessage).toMatchObject({ text: 'East access is blocked', channel: { type: 'direct' } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(observerReceivedDirect).toBe(false);

    const fireDisconnected = new Promise<string>((resolve) => fire.once('disconnect', resolve));
    const policeDisconnected = new Promise<string>((resolve) => police.once('disconnect', resolve));
    const observerDisconnected = new Promise<string>((resolve) => observer.once('disconnect', resolve));
    const closed = await request(app.app).post(`/api/incidents/${created.body.id}/close`).send({ ownerKey: created.body.ownerKey });
    expect(closed.status).toBe(200);
    expect(await Promise.all([fireDisconnected, policeDisconnected, observerDisconnected])).toEqual([
      'io server disconnect', 'io server disconnect', 'io server disconnect',
    ]);
  });

  it('sends freshness for missing and dynamic streams, checks video frame advancement, and logs warnings', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    const created = await request(app.app).post('/api/incidents').send({ droneIds: ['drone-3'] });
    const joined = await request(app.app).post(`/api/incidents/join/${created.body.inviteToken}`).send({ name: 'Rae', role: 'fire' });
    const guest = ioc(`${baseUrl}/incident`, {
      auth: {
        incidentId: joined.body.incidentId,
        participantId: joined.body.participantId,
        sessionSecret: joined.body.sessionSecret,
        lastSeq: 0,
      },
      transports: ['websocket'],
      reconnection: false,
      autoConnect: false,
    });
    const firstFreshness = new Promise<{ telemetry: Array<{ deviceId: string; attribute: string; state: string }> }>((resolve) => guest.once('incident:freshness', resolve));
    const connected = new Promise<void>((resolve, reject) => {
      guest.once('connect', resolve);
      guest.once('connect_error', reject);
    });
    guest.connect();
    await connected;
    const initialFreshness = await firstFreshness;
    expect(initialFreshness.telemetry.find((stream) => stream.deviceId === 'drone-3' && stream.attribute === 'battery')?.state).toBe('Unavailable');

    const dynamicTelemetry = new Promise<{ attribute: string; freshness: string; payload: { pressure: number } }>((resolve) => {
      guest.on('incident:telemetry', (sample: { attribute: string; freshness: string; payload: { pressure: number } }) => {
        if (sample.attribute === 'custom_pressure') resolve(sample);
      });
    });
    app.publish({ topic: 'flytbase/drone-3/telemetry/custom_pressure', payload: { pressure: 1012 } });
    expect(await dynamicTelemetry).toMatchObject({ attribute: 'custom_pressure', freshness: 'Live', payload: { pressure: 1012 } });

    const videoFreshness = (expected: string) => new Promise<void>((resolve) => {
      const onFreshness = (snapshot: { video: Array<{ deviceId: string; state: string }> }) => {
        if (snapshot.video.find((item) => item.deviceId === 'drone-3')?.state === expected) {
          guest.off('incident:freshness', onFreshness);
          resolve();
        }
      };
      guest.on('incident:freshness', onFreshness);
    });
    app.publish({ topic: topic('flytbase', 'drone-3', 'video'), payload: { enabled: true, url: 'http://video.example/whep' } });
    const liveVideo = videoFreshness('Live');
    await new Promise<void>((resolve) => guest.emit('video:liveness', { deviceId: 'drone-3', status: 'playing', frameTime: 1 }, () => resolve()));
    await liveVideo;
    const stalledVideo = videoFreshness('Stale');
    await new Promise<void>((resolve) => guest.emit('video:liveness', { deviceId: 'drone-3', status: 'playing', frameTime: 1 }, () => resolve()));
    await stalledVideo;

    const warning = new Promise<{ type: string; payload: { alert: { code: string } } }>((resolve) => {
      guest.on('incident:event', (event: { type: string; payload: { alert: { code: string } } }) => {
        if (event.type === 'drone_warning') resolve(event);
      });
    });
    app.publish({ topic: topic('flytbase', 'drone-3', 'alerts'), payload: { level: 'warning', code: 'LOW_BATTERY', message: 'Battery low', timestamp: Date.now() } });
    expect(await warning).toMatchObject({ type: 'drone_warning', payload: { alert: { code: 'LOW_BATTERY' } } });
    const audit = await request(app.app).get(`/api/incidents/${joined.body.incidentId}`)
      .set('x-incident-participant-id', joined.body.participantId)
      .set('x-incident-session-secret', joined.body.sessionSecret);
    expect(audit.body.integrity).toMatchObject({ verified: true, sealed: false });
    expect(audit.body.telemetry.some((sample: { attribute: string }) => sample.attribute === 'custom_pressure')).toBe(true);
    expect(audit.body.freshness.telemetry.find((stream: { attribute: string }) => stream.attribute === 'custom_pressure')?.state).toBe('Live');
    expect(audit.body.events.some((event: { type: string }) => event.type === 'drone_warning')).toBe(true);
    guest.close();
    sim.close();
  });
});

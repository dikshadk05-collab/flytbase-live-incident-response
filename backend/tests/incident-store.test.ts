import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IncidentStore } from '../src/incident/store';

describe('IncidentStore', () => {
  it('persists shared markers and field updates, deduplicates client events, and filters private chat', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cockpit-incident-collaboration-'));
    try {
      const store = new IncidentStore(dataDir);
      const created = store.create(['drone-1']);
      const fire = store.join(created.inviteToken, 'Rae', 'fire');
      const police = store.join(created.inviteToken, 'Morgan', 'police');
      const observer = store.join(created.inviteToken, 'Sam', 'observer');
      const markerInput = { label: 'Blocked access', category: 'Hazard' as const, shape: { kind: 'pin' as const, position: { latitude: 37.7, longitude: -122.4 } } };
      const markerEvent = store.createMarker(created.incident.id, created.incident.ownerParticipantId, 'marker-create-1', markerInput);
      const duplicateMarkerEvent = store.createMarker(created.incident.id, created.incident.ownerParticipantId, 'marker-create-1', markerInput);
      const markerId = (markerEvent.payload.marker as { id: string }).id;
      expect(duplicateMarkerEvent.seq).toBe(markerEvent.seq);

      store.createFieldUpdate(created.incident.id, fire.participantId, 'field-update-1', {
        status: 'hazard',
        text: 'Smoke at the east entrance',
        markerId,
      });
      store.createChatMessage(created.incident.id, fire.participantId, 'direct-1', { type: 'direct', participantId: police.participantId }, 'East entrance is blocked');
      store.createChatMessage(created.incident.id, fire.participantId, 'role-1', { type: 'role', role: 'police' }, 'Police team requested at the east entrance');
      store.updateLocation(created.incident.id, fire.participantId, { latitude: 37.71, longitude: -122.41 }, 8, true);

      const fireSnapshot = store.getSnapshotFor(created.incident.id, fire.participantId, false);
      const policeSnapshot = store.getSnapshotFor(created.incident.id, police.participantId, false);
      const observerSnapshot = store.getSnapshotFor(created.incident.id, observer.participantId, false);
      const ownerSnapshot = store.getSnapshotFor(created.incident.id, created.incident.ownerParticipantId, true);
      expect(fireSnapshot?.markers).toHaveLength(1);
      expect(fireSnapshot?.fieldUpdates[0].markerId).toBe(markerId);
      expect(fireSnapshot?.locations[0]).toMatchObject({ participantId: fire.participantId, simulated: true });
      expect(policeSnapshot?.messages).toHaveLength(2);
      expect(observerSnapshot?.messages).toHaveLength(0);
      expect(ownerSnapshot?.messages).toHaveLength(0);
      expect(store.getEvents(created.incident.id, observer.participantId, false)?.some((event) => event.clientEventId === 'direct-1')).toBe(false);

      const updatedMarker = store.updateMarker(created.incident.id, fire.participantId, markerId, 'marker-update-1', {
        label: 'East perimeter',
        category: 'Perimeter',
        shape: { kind: 'circle', center: { latitude: 37.7, longitude: -122.4 }, radiusMeters: 80 },
      });
      expect(updatedMarker.type).toBe('marker_updated');
      const deletedMarker = store.deleteMarker(created.incident.id, police.participantId, markerId, 'marker-delete-1');
      expect(deletedMarker.type).toBe('marker_deleted');

      const reloaded = new IncidentStore(dataDir);
      expect(reloaded.getSnapshot(created.incident.id)?.markers).toHaveLength(0);
      expect(reloaded.getSnapshot(created.incident.id)?.fieldUpdates).toHaveLength(1);
      expect(reloaded.getSnapshot(created.incident.id)?.locations).toHaveLength(0);
      expect(reloaded.createMarker(created.incident.id, created.incident.ownerParticipantId, 'marker-create-1', markerInput).seq).toBe(markerEvent.seq);
      reloaded.close(created.incident.id, created.ownerKey);
      expect(() => reloaded.createMarker(created.incident.id, created.incident.ownerParticipantId, 'after-close', markerInput)).toThrow('incident is closed');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('records active participants as disconnected after restart', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cockpit-incident-presence-'));
    try {
      const store = new IncidentStore(dataDir);
      const created = store.create(['drone-1']);
      const joined = store.join(created.inviteToken, 'Alex', 'observer');
      store.appendPresence(created.incident.id, joined.participantId, true);

      const restarted = new IncidentStore(dataDir);
      expect(restarted.getSnapshot(created.incident.id)?.participants.find((participant) => participant.id === joined.participantId)?.connected).toBe(false);
      expect(restarted.getEvents(created.incident.id)?.at(-1)?.type).toBe('participant_disconnected');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rehydrates participants and verifies the append-only hash chain', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cockpit-incident-store-'));
    try {
      const store = new IncidentStore(dataDir);
      const created = store.create(['drone-1']);
      const joined = store.join(created.inviteToken, 'Alex', 'observer');
      const closed = store.close(created.incident.id, created.ownerKey);

      const reloaded = new IncidentStore(dataDir);
      const snapshot = reloaded.getSnapshot(created.incident.id);
      const events = reloaded.getEvents(created.incident.id) ?? [];
      expect(snapshot?.status).toBe('CLOSED');
      expect(snapshot?.participants).toEqual(expect.arrayContaining([
        { id: created.incident.ownerParticipantId, name: 'Incident Lead', role: 'incident_commander', connected: false },
        { id: joined.participantId, name: 'Alex', role: 'observer', connected: false },
      ]));
      expect(snapshot?.participants).toHaveLength(2);
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
      expect(events.at(-1)?.hash).toBe(closed.sealedHash);
      expect(reloaded.authenticate(created.incident.id, { ownerKey: created.ownerKey })?.kind).toBe('owner');
      expect(reloaded.authenticate(created.incident.id, { participantId: joined.participantId, sessionSecret: joined.sessionSecret })?.kind).toBe('participant');
      expect(() => reloaded.join(created.inviteToken, 'Taylor', 'fire')).toThrow('invalid or expired invite token');

      const logPath = join(dataDir, `${created.incident.id}.jsonl`);
      const lines = readFileSync(logPath, 'utf8').trimEnd().split('\n');
      const firstEvent = JSON.parse(lines[0]) as { payload: Record<string, unknown> };
      firstEvent.payload.name = 'tampered';
      lines[0] = JSON.stringify(firstEvent);
      writeFileSync(logPath, `${lines.join('\n')}\n`);
      expect(() => new IncidentStore(dataDir)).toThrow(/hash mismatch/);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
import { Router } from 'express';
import type { Request, Response } from 'express';
import type { DeviceInfo, IncidentFreshnessSnapshot, IncidentIntegrity, IncidentTelemetry } from '@cockpit/protocol';
import { IncidentStore, IncidentStoreError, isIncidentRole } from './store.js';
import { BugConfig, BugConfigError } from './bugs.js';

type ListDevices = () => Promise<DeviceInfo[]>;
type GetLiveState = (incidentId: string) => {
  freshness: IncidentFreshnessSnapshot;
  telemetry: IncidentTelemetry[];
  integrity: IncidentIntegrity;
} | undefined;

function sendError(res: Response, error: unknown): void {
  if (error instanceof IncidentStoreError || error instanceof BugConfigError) {
    res.status(error.statusCode).json({ error: error.message });
    return;
  }
  res.status(500).json({ error: 'incident operation failed' });
}

function requestCredentials(req: Request) {
  const authorization = req.get('authorization');
  const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const body = req.body as Record<string, unknown> | undefined;
  const query = req.query;
  const header = (name: string) => req.get(name) || undefined;
  return {
    ownerKey: header('x-incident-owner-key') ?? (typeof body?.ownerKey === 'string' ? body.ownerKey : undefined) ?? (typeof query.ownerKey === 'string' ? query.ownerKey : undefined),
    participantId: header('x-incident-participant-id') ?? (typeof body?.participantId === 'string' ? body.participantId : undefined) ?? (typeof query.participantId === 'string' ? query.participantId : undefined),
    sessionSecret: header('x-incident-session-secret') ?? bearer ?? (typeof body?.sessionSecret === 'string' ? body.sessionSecret : undefined) ?? (typeof query.sessionSecret === 'string' ? query.sessionSecret : undefined),
  };
}

export function incidentRouter(
  store: IncidentStore,
  listDevices: ListDevices,
  onClose: (incidentId: string) => void,
  getLiveState: GetLiveState = () => undefined,
  bugs: BugConfig = new BugConfig(null),
): Router {
  const router = Router();

  // QA bug switches (Milestone 4). Registered before the /:id routes.
  router.get('/debug/bugs', (_req, res) => {
    res.json({ bugs: bugs.get() });
  });

  router.post('/debug/bugs', (req, res) => {
    try {
      res.json({ bugs: bugs.update((req.body as { bugs?: unknown } | undefined)?.bugs) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/', async (req, res) => {
    const body = req.body as { droneIds?: unknown } | undefined;
    if (!Array.isArray(body?.droneIds) || body.droneIds.length === 0 || body.droneIds.some((id) => typeof id !== 'string' || id.length === 0)) {
      res.status(400).json({ error: 'droneIds must be a non-empty array of drone ids' });
      return;
    }
    const droneIds = [...new Set(body.droneIds as string[])];
    let devices: DeviceInfo[];
    try {
      devices = await listDevices();
    } catch {
      res.status(502).json({ error: 'could not validate incident drones' });
      return;
    }
    const availableIds = new Set(devices.filter((device) => device.type === 'drone').map((device) => device.id));
    const unknownIds = droneIds.filter((id) => !availableIds.has(id));
    if (unknownIds.length) {
      res.status(400).json({ error: `unknown drone ids: ${unknownIds.join(', ')}` });
      return;
    }
    try {
      const created = store.create(droneIds);
      res.status(201).json({
        id: created.incident.id,
        ownerKey: created.ownerKey,
        inviteToken: created.inviteToken,
        incident: created.incident,
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/join/:token', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const role = req.body?.role;
    if (!name || name.length > 80) {
      res.status(400).json({ error: 'name must be between 1 and 80 characters' });
      return;
    }
    if (!isIncidentRole(role)) {
      res.status(400).json({ error: 'role is invalid' });
      return;
    }
    try {
      const joined = store.join(req.params.token, name, role, {
        allowDuplicate: bugs.isEnabled('BUG_DUPLICATE_JOIN'),
        allowClosed: bugs.isEnabled('BUG_CLOSED_ACCESS_LEAK'),
      });
      // 201 for a new participant, 200 when an earlier session is returned.
      res.status(joined.existing ? 200 : 201).json(joined);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/:id', (req, res) => {
    const access = store.authenticate(req.params.id, requestCredentials(req));
    if (!access) {
      res.status(store.getSnapshot(req.params.id) ? 401 : 404).json({ error: 'incident not found or unauthorized' });
      return;
    }
    res.json({
      incident: store.snapshotFor(access.incident, access.participant.id, access.kind === 'owner'),
      events: store.getEvents(req.params.id, access.participant.id, access.kind === 'owner') ?? [],
      ...getLiveState(req.params.id),
    });
  });

  router.post('/:id/close', (req, res) => {
    const { ownerKey } = requestCredentials(req);
    if (!ownerKey) {
      res.status(401).json({ error: 'ownerKey is required' });
      return;
    }
    try {
      store.close(req.params.id, ownerKey);
      onClose(req.params.id);
      const access = store.authenticate(req.params.id, { ownerKey });
      const incident = access ? store.snapshotFor(access.incident, access.participant.id, true) : undefined;
      res.json({ ok: true, incident, sealedHash: incident?.sealedHash, integrity: store.verifyIntegrity(req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
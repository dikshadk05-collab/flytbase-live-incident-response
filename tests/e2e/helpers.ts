import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { io, type Socket } from 'socket.io-client';
// Single source of truth for data-testid values: the same file the frontend imports.
import { TESTIDS } from '../../frontend/src/testids';

export { TESTIDS };

export const APP_URL = process.env.APP_URL ?? 'http://localhost:4010';
export const API_URL = process.env.API_URL ?? 'http://localhost:4000';
/**
 * Control-panel fault endpoint, verified in backend/src/control/router.ts:
 * POST /api/control/fault to apply, DELETE /api/control/fault to clear everything.
 */
export const FAULT_PATH = process.env.FAULT_PATH ?? '/api/control/fault';

export const BUG_KEYS = [
  'BUG_DUPLICATE_JOIN',
  'BUG_FROZEN_VIDEO_LIVE',
  'BUG_MARKER_SYNC_DROP',
  'BUG_CLOSED_ACCESS_LEAK',
  'BUG_STALE_TELEMETRY_MASK',
] as const;
export type BugKey = (typeof BUG_KEYS)[number];
export type Freshness = 'Live' | 'Delayed' | 'Stale' | 'Disconnected' | 'Unavailable';

export interface ApiResult<T = any> {
  status: number;
  body: T;
}

export interface IncidentRef {
  id: string;
  ownerKey: string;
  inviteToken: string;
  droneIds: string[];
}

export interface SessionRef {
  incidentId: string;
  participantId: string;
  sessionSecret: string;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function uid(prefix = 'e2e'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export async function api<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResult<T>> {
  const requestHeaders: Record<string, string> = { ...headers };
  const init: RequestInit = { method, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${API_URL}${path}`, init);
  let json: any;
  try {
    json = await res.json();
  } catch {
    json = undefined;
  }
  return { status: res.status, body: json as T };
}

export async function setBugs(patch: Partial<Record<BugKey, boolean>>): Promise<Record<string, boolean>> {
  const r = await api('POST', '/api/incidents/debug/bugs', { bugs: patch });
  if (r.status !== 200) throw new Error(`bug switch update failed (${r.status}): ${JSON.stringify(r.body)}`);
  return r.body.bugs;
}

export async function resetBugs(): Promise<Record<string, boolean>> {
  return setBugs(Object.fromEntries(BUG_KEYS.map((key) => [key, false])) as Record<BugKey, boolean>);
}

export async function createIncident(droneCount = 1): Promise<IncidentRef> {
  const devices = await api('GET', '/api/devices');
  const droneIds = (devices.body?.devices ?? [])
    .filter((device: any) => device.type === 'drone')
    .map((device: any) => device.id as string)
    .slice(0, droneCount);
  if (!droneIds.length) throw new Error('No drones from /api/devices. Is the simulator running?');
  const created = await api('POST', '/api/incidents', { droneIds });
  if (created.status !== 201) throw new Error(`create incident failed (${created.status}): ${JSON.stringify(created.body)}`);
  return { id: created.body.id, ownerKey: created.body.ownerKey, inviteToken: created.body.inviteToken, droneIds };
}

export function joinApi(token: string, name: string, role: string): Promise<ApiResult> {
  return api('POST', `/api/incidents/join/${token}`, { name, role });
}

export async function joinSession(inc: Pick<IncidentRef, 'id' | 'inviteToken'>, name: string, role: string): Promise<SessionRef> {
  const r = await joinApi(inc.inviteToken, name, role);
  if (r.status >= 300) throw new Error(`join failed (${r.status}): ${JSON.stringify(r.body)}`);
  return { incidentId: inc.id, participantId: r.body.participantId, sessionSecret: r.body.sessionSecret };
}

export function closeIncidentApi(id: string, ownerKey: string): Promise<ApiResult> {
  return api('POST', `/api/incidents/${id}/close`, { ownerKey }, { 'x-incident-owner-key': ownerKey });
}

export function injectFault(body: { kind: string; deviceId?: string; seconds?: number; value?: number }): Promise<ApiResult> {
  return api('POST', FAULT_PATH, body);
}

export function clearFaults(): Promise<ApiResult> {
  return api('DELETE', FAULT_PATH);
}

/** Incident Socket.IO client on the /incident namespace. Reconnection is off so tests see the real outcome. */
export function connectSocket(incidentId: string, auth: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`${API_URL}/incident`, {
      auth: { incidentId, ...auth },
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      timeout: 8_000,
    });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (error) => {
      socket.close();
      reject(new Error(`socket refused: ${error.message}`));
    });
  });
}

export function emitAck(socket: Socket, event: string, payload: unknown): Promise<any> {
  return new Promise((resolve) => {
    socket.timeout(5_000).emit(event, payload, (error: Error | null, response: any) => {
      resolve(error ? { ok: false, error: 'timeout' } : response);
    });
  });
}

/** Resolves with the next payload of `event`, or null when none arrives within `ms`. */
export function waitForEvent(socket: Socket, event: string, ms: number): Promise<any | null> {
  return new Promise((resolve) => {
    const onEvent = (payload: any) => {
      clearTimeout(timer);
      socket.off(event, onEvent);
      resolve(payload ?? {});
    };
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      resolve(null);
    }, ms);
    socket.on(event, onEvent);
  });
}

export async function closeAll(items: Array<{ close: () => unknown } | undefined>): Promise<void> {
  for (const item of items) {
    try {
      await item?.close();
    } catch {
      // Best-effort teardown.
    }
  }
}

export interface Participant {
  context: BrowserContext;
  page: Page;
}

export interface GuestSession extends Participant {
  session: SessionRef;
}

export async function openOwnerPage(browser: Browser, inc: Pick<IncidentRef, 'id' | 'ownerKey'>): Promise<Participant> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/incident/${inc.id}?ownerKey=${encodeURIComponent(inc.ownerKey)}`);
  await expect(page.getByTestId(TESTIDS.incidentHeader)).toBeVisible();
  return { context, page };
}

/**
 * Joins through the real /join/:token page in an isolated browser context,
 * so sessionStorage (participant id, session secret, replay cursor) stays per-responder.
 */
export async function openGuestPage(
  browser: Browser,
  inviteToken: string,
  name: string,
  role: string,
  setup?: (page: Page) => Promise<void>,
): Promise<GuestSession> {
  const context = await browser.newContext();
  const page = await context.newPage();
  if (setup) await setup(page);
  await page.goto(`/join/${inviteToken}`);
  await page.getByTestId(TESTIDS.joinName).fill(name);
  await page.getByTestId(TESTIDS.joinRole).selectOption(role);
  await page.getByTestId(TESTIDS.joinSubmit).click();
  await page.waitForURL(/\/incident\//, { timeout: 15_000 });
  const incidentId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() ?? '');
  const stored = await page.evaluate(() => ({
    participantId: sessionStorage.getItem('participantId') ?? '',
    sessionSecret: sessionStorage.getItem('sessionSecret') ?? '',
  }));
  return { context, page, session: { incidentId, ...stored } };
}

/**
 * Read-only lock: after close the drawer opens on Timeline, so the composer is only reachable via the Chat tab.
 * Assert the composer is disabled there, rather than hidden, so the lock is checked and not just absent.
 */
export async function expectChatLocked(page: Page): Promise<void> {
  // The top-level Chat tab has no test id; the broadcast sub-tab only renders after it is opened.
  await page.getByRole('tab', { name: 'Chat', exact: true }).click();
  await expect(page.getByTestId(TESTIDS.messageInput)).toBeDisabled();
  await expect(page.getByTestId(TESTIDS.messageSend)).toBeDisabled();
}

/** Snapshot of window.__INCIDENT_TEST_HOOK__ (see frontend/src/incident.ts). */
export async function readHook(page: Page): Promise<any> {
  return page.evaluate(() => (window as any).__INCIDENT_TEST_HOOK__?.getState() ?? null);
}

export async function freshnessOf(page: Page, testId: string): Promise<string> {
  const locator = page.getByTestId(testId);
  if ((await locator.count()) === 0) return 'missing';
  return (await locator.getAttribute('data-freshness')) ?? 'missing';
}

/** Polls until the badge leaves the `avoid` states, or returns the last value seen. */
export async function settleFreshness(page: Page, testId: string, avoid: string[], timeoutMs: number): Promise<string> {
  const end = Date.now() + timeoutMs;
  let value = 'missing';
  while (Date.now() < end) {
    value = await freshnessOf(page, testId);
    if (!avoid.includes(value)) return value;
    await page.waitForTimeout(500);
  }
  return value;
}

export async function sampleFreshness(page: Page, testId: string, durationMs: number, intervalMs: number): Promise<Array<{ t: number; state: string }>> {
  const samples: Array<{ t: number; state: string }> = [];
  const start = Date.now();
  while (Date.now() - start < durationMs) {
    samples.push({ t: Date.now() - start, state: await freshnessOf(page, testId) });
    await page.waitForTimeout(intervalMs);
  }
  return samples;
}

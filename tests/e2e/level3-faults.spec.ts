import type { Page, WebSocketRoute } from '@playwright/test';
import { test, expect } from '@playwright/test';
import {
  TESTIDS,
  api,
  closeAll,
  connectSocket,
  createIncident,
  emitAck,
  joinApi,
  joinSession,
  openGuestPage,
  openOwnerPage,
  readHook,
  resetBugs,
  uid,
} from './helpers';

test.afterEach(async () => {
  await resetBugs();
});

/**
 * Transport switch for the responder's browser. Playwright routes websockets as they open, so to cut a
 * connection that is already live we must close the stored routes ourselves (`cut`). `restore` lets the
 * next reconnect pass through to the real backend.
 */
function transportSwitch() {
  const state = { blocked: false, routes: [] as WebSocketRoute[] };
  const setup = async (page: Page) => {
    await page.route(/\/socket\.io\//, (route) => (state.blocked ? route.abort() : route.continue()));
    await page.routeWebSocket(/\/socket\.io\//, (ws) => {
      state.routes.push(ws);
      if (state.blocked) {
        ws.close();
      } else {
        ws.connectToServer();
      }
    });
  };
  const cut = () => {
    state.blocked = true;
    for (const ws of state.routes) {
      try {
        ws.close();
      } catch {
        // Already closed.
      }
    }
  };
  const restore = () => {
    state.blocked = false;
  };
  return { setup, cut, restore };
}

// Level 3: network faults and edge cases (§8.2).
test('L3 reconnect: a dropped socket resumes from its replay cursor with no duplicate events', async ({ browser }) => {
  const inc = await createIncident(1);
  const owner = await openOwnerPage(browser, inc);
  const sockets: Array<{ close: () => unknown }> = [];
  const transport = transportSwitch();
  const guest = await openGuestPage(browser, inc.inviteToken, 'Reconnector', 'medical', transport.setup);

  try {
    await expect.poll(async () => (await readHook(guest.page))?.socketConnected, { timeout: 15_000 }).toBe(true);

    // Cut the responder off: the live websocket is closed and reconnect attempts are refused.
    transport.cut();
    await expect.poll(async () => (await readHook(guest.page))?.socketConnected, { timeout: 20_000 }).toBe(false);

    // The operator keeps working while the responder is offline.
    const ownerSocket = await connectSocket(inc.id, { ownerKey: inc.ownerKey });
    sockets.push(ownerSocket);
    const messages = [uid('gap-1'), uid('gap-2'), uid('gap-3')];
    for (const text of messages) {
      const ack = await emitAck(ownerSocket, 'chat:send', { clientEventId: uid('c'), channel: { type: 'broadcast' }, text });
      expect(ack.ok, ack.error).toBe(true);
    }

    // Restore transport: the client reconnects and sends its lastSeq cursor, so the server replays only what it missed.
    transport.restore();
    await expect.poll(async () => (await readHook(guest.page))?.socketConnected, { timeout: 40_000 }).toBe(true);
    for (const text of messages) {
      await expect(guest.page.getByText(text)).toBeVisible({ timeout: 10_000 });
    }

    const hook = await readHook(guest.page);
    const seqs: number[] = hook.timelineEvents.map((event: { seq: number }) => event.seq);
    expect(new Set(seqs).size, 'duplicate event sequence numbers after reconnect').toBe(seqs.length);
    const ids: string[] = hook.messages.map((message: { id: string }) => message.id);
    expect(new Set(ids).size, 'duplicate chat messages after reconnect').toBe(ids.length);
    for (const text of messages) {
      expect(hook.messages.filter((message: { text: string }) => message.text === text).length).toBe(1);
    }
  } finally {
    transport.restore();
    await closeAll(sockets);
    await closeAll([owner.context, guest.context]);
  }
});

test('L3 idempotent join: repeated joins return the same session and the operator sees one responder', async ({ browser }) => {
  const inc = await createIncident(1);
  const first = await joinApi(inc.inviteToken, 'Dup Responder', 'fire');
  const second = await joinApi(inc.inviteToken, 'Dup Responder', 'fire');
  expect(first.status).toBe(201);
  expect(second.status).toBe(200);
  expect(second.body.participantId).toBe(first.body.participantId);

  // The same responder joining through the real page lands in the same session.
  const owner = await openOwnerPage(browser, inc);
  const guest = await openGuestPage(browser, inc.inviteToken, 'Dup Responder', 'fire');
  try {
    expect(guest.session.participantId).toBe(first.body.participantId);
    await expect.poll(async () => {
      const hook = await readHook(owner.page);
      return (hook?.participants ?? []).filter((participant: { name: string }) => participant.name === 'Dup Responder').length;
    }, { timeout: 15_000 }).toBe(1);
  } finally {
    await closeAll([owner.context, guest.context]);
  }
});

test('L3 edge cases: responders cannot issue drone commands, and cannot close or leak an incident', async () => {
  const inc = await createIncident(1);
  const session = await joinSession(inc, 'Commander Wannabe', 'observer');
  const socket = await connectSocket(inc.id, { participantId: session.participantId, sessionSecret: session.sessionSecret });
  try {
    // Drone commands from an incident session are refused over the socket.
    const command = await emitAck(socket, 'command', { deviceId: inc.droneIds[0], type: 'takeoff' });
    expect(command.ok).toBe(false);
    expect(String(command.error)).toMatch(/not available/i);

    // A responder cannot close the incident, with or without a forged owner key.
    const guestClose = await api('POST', `/api/incidents/${inc.id}/close`, {}, {
      'x-incident-participant-id': session.participantId,
      'x-incident-session-secret': session.sessionSecret,
    });
    expect(guestClose.status).toBe(401);
    const forgedClose = await api('POST', `/api/incidents/${inc.id}/close`, { ownerKey: 'forged' }, { 'x-incident-owner-key': 'forged' });
    expect(forgedClose.status).toBe(403);

    // The incident stays active.
    const snapshot = await api('GET', `/api/incidents/${inc.id}`, undefined, { 'x-incident-owner-key': inc.ownerKey });
    expect(snapshot.body?.incident?.status).toBe('ACTIVE');
  } finally {
    await closeAll([socket]);
  }
});

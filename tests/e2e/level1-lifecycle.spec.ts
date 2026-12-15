import { test, expect } from '@playwright/test';
import {
  TESTIDS,
  api,
  closeAll,
  connectSocket,
  createIncident,
  emitAck,
  expectChatLocked,
  openGuestPage,
  openOwnerPage,
  readHook,
  resetBugs,
  uid,
} from './helpers';

test.afterEach(async () => {
  await resetBugs();
});

// Level 1: core multi-user incident lifecycle (§8.2).
test('L1 lifecycle: operator + fire responder, presence, marker sync, chat, close, lock, reject reuse', async ({ browser }) => {
  const inc = await createIncident(1);
  const owner = await openOwnerPage(browser, inc);
  const guest = await openGuestPage(browser, inc.inviteToken, 'Alpha Fire', 'fire');
  const sockets: Array<{ close: () => unknown }> = [];

  try {
    await expect(owner.page.getByTestId(TESTIDS.incidentStatus)).toContainText('ACTIVE');

    // Live presence: the responder appears on the operator's screen and is marked as seen recently.
    const pid = guest.session.participantId;
    await expect(owner.page.getByTestId(TESTIDS.incidentParticipant(pid))).toContainText('Alpha Fire', { timeout: 15_000 });
    await expect(owner.page.getByTestId(TESTIDS.participantFreshness(pid))).toHaveAttribute('data-freshness', /Live|Delayed/, { timeout: 15_000 });

    // Shared marker sync: the responder writes over the socket (the same path the map uses), the operator must see it.
    const fireSocket = await connectSocket(inc.id, { participantId: pid, sessionSecret: guest.session.sessionSecret });
    sockets.push(fireSocket);
    const label = uid('Hazard');
    const ack = await emitAck(fireSocket, 'marker:create', {
      clientEventId: uid('marker'),
      marker: { label, category: 'Hazard', shape: { kind: 'pin', position: { latitude: 37.7749, longitude: -122.4194 } } },
    });
    expect(ack.ok, ack.error).toBe(true);
    await expect(owner.page.getByTestId(TESTIDS.markerList)).toContainText(label, { timeout: 8_000 });

    // Chat delivery to the broadcast channel.
    const text = uid('smoke north side');
    await guest.page.getByTestId(TESTIDS.messageInput).fill(text);
    await guest.page.getByTestId(TESTIDS.messageSend).click();
    await expect(owner.page.getByText(text)).toBeVisible({ timeout: 8_000 });

    // Operator closes the incident.
    await owner.page.getByTestId(TESTIDS.incidentEnd).click();
    await expect(owner.page.getByTestId(TESTIDS.incidentStatus)).toContainText('CLOSED', { timeout: 10_000 });

    // Guest sockets are disconnected by the server.
    await expect.poll(async () => (await readHook(guest.page))?.socketConnected, { timeout: 15_000 }).toBe(false);

    // The guest reloads to pick up the sealed state from the server and the UI locks to read-only.
    await guest.page.reload();
    await expect(guest.page.getByTestId(TESTIDS.incidentStatus)).toContainText('CLOSED', { timeout: 15_000 });
    await expectChatLocked(guest.page);
    await expectChatLocked(owner.page);

    // Reusing the invite link after close is rejected.
    const reuse = await api('POST', `/api/incidents/join/${inc.inviteToken}`, { name: 'Late Comer', role: 'observer' });
    expect([404, 410], `reuse returned ${reuse.status}`).toContain(reuse.status);
  } finally {
    await closeAll(sockets);
    await closeAll([owner.context, guest.context]);
  }
});

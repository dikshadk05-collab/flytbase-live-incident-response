import { test, expect } from '@playwright/test';
import {
  TESTIDS,
  closeAll,
  closeIncidentApi,
  connectSocket,
  createIncident,
  emitAck,
  injectFault,
  joinSession,
  openGuestPage,
  openOwnerPage,
  readHook,
  resetBugs,
  sampleFreshness,
  settleFreshness,
  uid,
} from './helpers';

test.afterEach(async () => {
  await resetBugs();
});

// Level 2: media and stream freshness (§8.2).
test('L2 live: telemetry and video show Live while the drone is active', async ({ browser }) => {
  const inc = await createIncident(1);
  const deviceId = inc.droneIds[0];
  const owner = await openOwnerPage(browser, inc);
  try {
    await expect(owner.page.getByTestId(TESTIDS.telemetryFreshness(deviceId, 'global_position')))
      .toHaveAttribute('data-freshness', 'Live', { timeout: 40_000 });

    const videoTid = TESTIDS.videoFreshness(deviceId);
    const video = await settleFreshness(owner.page, videoTid, ['Unavailable', 'missing'], 45_000);
    test.skip(video === 'Unavailable' || video === 'missing', 'video feed is not publishing; start the video service to run this check');
    await expect(owner.page.getByTestId(videoTid)).toHaveAttribute('data-freshness', 'Live', { timeout: 30_000 });
  } finally {
    await closeAll([owner.context]);
  }
});

test('L2 freeze: a frozen video flips from Live to Stale or Disconnected and never stays Live', async ({ browser }) => {
  const inc = await createIncident(1);
  const deviceId = inc.droneIds[0];
  const owner = await openOwnerPage(browser, inc);
  try {
    const videoTid = TESTIDS.videoFreshness(deviceId);
    const warm = await settleFreshness(owner.page, videoTid, ['Unavailable', 'missing'], 45_000);
    test.skip(warm === 'Unavailable' || warm === 'missing', 'video feed is not publishing; start the video service to run this check');
    await expect(owner.page.getByTestId(videoTid)).toHaveAttribute('data-freshness', 'Live', { timeout: 30_000 });

    // Control Panel fault: freeze the picture on this drone's video for 30 s.
    const fault = await injectFault({ kind: 'video-freeze', deviceId, seconds: 30 });
    expect(fault.status, JSON.stringify(fault.body)).toBeLessThan(300);

    // Grace period of 10 s covers the browser's own stall detection; after that the badge must never read Live.
    const samples = await sampleFreshness(owner.page, videoTid, 20_000, 500);
    const afterGrace = samples.filter((s) => s.t >= 10_000);
    expect(afterGrace.some((s) => s.state === 'Stale' || s.state === 'Disconnected'), 'frozen feed never left Live').toBe(true);
    expect(afterGrace.filter((s) => s.state === 'Live'), 'frozen video was shown as Live').toEqual([]);
  } finally {
    await closeAll([owner.context]);
  }
});

test('L2 catch-up: a late joiner sees prior events, and the timeline stays readable after close', async ({ browser }) => {
  const inc = await createIncident(1);
  const owner = await openOwnerPage(browser, inc);
  const sockets: Array<{ close: () => unknown }> = [];
  const earlier = await joinSession(inc, 'Early Fire', 'fire');
  const early = await connectSocket(inc.id, { participantId: earlier.participantId, sessionSecret: earlier.sessionSecret });
  sockets.push(early);

  // Generate history before the late joiner arrives.
  const text = uid('before late joiner');
  expect((await emitAck(early, 'chat:send', { clientEventId: uid('c'), channel: { type: 'broadcast' }, text })).ok).toBe(true);
  const marker = await emitAck(early, 'marker:create', {
    clientEventId: uid('m'),
    marker: { label: uid('Perimeter'), category: 'Perimeter', shape: { kind: 'pin', position: { latitude: 37.78, longitude: -122.41 } } },
  });
  expect(marker.ok, marker.error).toBe(true);

  const late = await openGuestPage(browser, inc.inviteToken, 'Late Joiner', 'observer');
  try {
    await late.page.getByTestId(TESTIDS.timelineTab).click();
    await expect(late.page.getByTestId(TESTIDS.timelineItem(1))).toBeVisible({ timeout: 15_000 });
    await expect(late.page.getByTestId(TESTIDS.timelineList)).toContainText('Early Fire', { timeout: 10_000 });

    // Sequence numbers are strictly increasing and unique.
    const seqs = await late.page.locator('[data-testid^="incident-timeline-item-"]').evaluateAll((nodes) =>
      nodes.map((node) => Number((node as HTMLElement).dataset.seq)));
    expect(seqs.length).toBeGreaterThanOrEqual(3);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);

    // Close and confirm the timeline is still readable (read-only audit view).
    const closed = await closeIncidentApi(inc.id, inc.ownerKey);
    expect(closed.status).toBe(200);
    await owner.page.reload();
    await owner.page.getByTestId(TESTIDS.timelineTab).click();
    await expect(owner.page.getByTestId(TESTIDS.incidentStatus)).toContainText('CLOSED', { timeout: 15_000 });
    await expect(owner.page.getByTestId(TESTIDS.timelineItem(1))).toBeVisible();
    const hook = await readHook(owner.page);
    expect(hook?.timelineIntegrity?.verified ?? true).toBe(true);
  } finally {
    await closeAll(sockets);
    await closeAll([owner.context, late.context]);
  }
});

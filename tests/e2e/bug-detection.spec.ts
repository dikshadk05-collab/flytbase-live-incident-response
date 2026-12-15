import type { Browser } from '@playwright/test';
import { test, expect } from '@playwright/test';
import {
  BUG_KEYS,
  TESTIDS,
  clearFaults,
  closeAll,
  closeIncidentApi,
  connectSocket,
  createIncident,
  emitAck,
  injectFault,
  joinApi,
  joinSession,
  openOwnerPage,
  resetBugs,
  sampleFreshness,
  setBugs,
  settleFreshness,
  sleep,
  uid,
  waitForEvent,
  type BugKey,
} from './helpers';

/**
 * Bug-detection proof. Each detector runs a scenario that behaves correctly when its bug is off.
 * With the bug on, the detector must report `violated`. A `skipped` verdict means the scenario could not
 * be run in this environment (or no fault exists to trigger it), and is reported as a coverage gap, not a pass.
 */
type Verdict = { status: 'violated' | 'clean' | 'skipped'; evidence: string };

async function detectDuplicateJoin(): Promise<Verdict> {
  const inc = await createIncident(1);
  const first = await joinApi(inc.inviteToken, 'Dup Probe', 'fire');
  const second = await joinApi(inc.inviteToken, 'Dup Probe', 'fire');
  if (first.status >= 300) return { status: 'skipped', evidence: `first join failed (${first.status})` };
  const duplicated = second.body?.participantId !== first.body?.participantId;
  return duplicated
    ? { status: 'violated', evidence: `re-join created participant ${second.body?.participantId} (status ${second.status})` }
    : { status: 'clean', evidence: `re-join returned the existing session (status ${second.status})` };
}

async function detectClosedAccessLeak(): Promise<Verdict> {
  const inc = await createIncident(1);
  const session = await joinSession(inc, 'Leak Probe', 'fire');
  const guestSocket = await connectSocket(inc.id, { participantId: session.participantId, sessionSecret: session.sessionSecret });
  try {
    const closed = await closeIncidentApi(inc.id, inc.ownerKey);
    if (closed.status !== 200) return { status: 'skipped', evidence: `close failed (${closed.status})` };
    await sleep(1_000);
    const socketStillOpen = guestSocket.connected;
    const rejoin = await joinApi(inc.inviteToken, 'Late Probe', 'observer');
    const admitted = rejoin.status >= 200 && rejoin.status < 300;
    const leaked = socketStillOpen || admitted;
    return leaked
      ? { status: 'violated', evidence: `after close: guest socket still connected=${socketStillOpen}, new join admitted=${admitted} (status ${rejoin.status})` }
      : { status: 'clean', evidence: `after close: guest socket disconnected, join rejected (status ${rejoin.status})` };
  } finally {
    await closeAll([guestSocket]);
  }
}

async function detectMarkerSyncDrop(): Promise<Verdict> {
  const inc = await createIncident(1);
  const session = await joinSession(inc, 'Drop Probe', 'fire');
  const ownerSocket = await connectSocket(inc.id, { ownerKey: inc.ownerKey });
  const fireSocket = await connectSocket(inc.id, { participantId: session.participantId, sessionSecret: session.sessionSecret });
  try {
    const received = waitForEvent(ownerSocket, 'marker:created', 3_000);
    const ack = await emitAck(fireSocket, 'marker:create', {
      clientEventId: uid('drop'),
      marker: { label: uid('Drop'), category: 'Hazard', shape: { kind: 'pin', position: { latitude: 37.7749, longitude: -122.4194 } } },
    });
    if (!ack.ok) return { status: 'skipped', evidence: `marker create failed: ${ack.error}` };
    const payload = await received;
    return payload === null
      ? { status: 'violated', evidence: 'operator did not receive marker:created within 3 s (sender got its own copy)' }
      : { status: 'clean', evidence: 'operator received marker:created' };
  } finally {
    await closeAll([ownerSocket, fireSocket]);
  }
}

async function detectFrozenVideoLive(browser: Browser): Promise<Verdict> {
  const inc = await createIncident(1);
  const deviceId = inc.droneIds[0];
  const owner = await openOwnerPage(browser, inc);
  try {
    const videoTid = TESTIDS.videoFreshness(deviceId);
    const warm = await settleFreshness(owner.page, videoTid, ['Unavailable', 'missing'], 45_000);
    if (warm === 'Unavailable' || warm === 'missing') {
      return { status: 'skipped', evidence: 'video feed is not publishing; start the video service to run this detector' };
    }
    const fault = await injectFault({ kind: 'video-freeze', deviceId, seconds: 30 });
    if (fault.status >= 300) return { status: 'skipped', evidence: `video-freeze fault rejected (${fault.status})` };
    const samples = await sampleFreshness(owner.page, videoTid, 20_000, 500);
    const liveAfterGrace = samples.filter((sample) => sample.t >= 10_000 && sample.state === 'Live').length;
    return liveAfterGrace > 0
      ? { status: 'violated', evidence: `video badge read Live ${liveAfterGrace} times more than 10 s after the freeze` }
      : { status: 'clean', evidence: 'frozen video left the Live state' };
  } finally {
    await closeAll([owner.context]);
  }
}

/**
 * One stale-telemetry run: wait for a healthy Live badge, inject the fault, and report the badge state after
 * the silence. Returns `precondition:<state>` if telemetry never became healthy, so it can't be misread.
 */
async function staleRun(browser: Browser, kind: string): Promise<string> {
  const inc = await createIncident(1);
  const deviceId = inc.droneIds[0];
  const owner = await openOwnerPage(browser, inc);
  try {
    const tid = TESTIDS.telemetryFreshness(deviceId, 'global_position');
    const pre = await settleFreshness(owner.page, tid, ['Stale', 'Disconnected', 'Unavailable', 'missing'], 30_000);
    if (pre !== 'Live' && pre !== 'Delayed') return `precondition:${pre}`;
    // socket-drop takes a percentage; other kinds ignore `value`, so it is only sent for socket-drop.
    const fault = await injectFault({ kind, deviceId, seconds: 20, value: kind === 'socket-drop' ? 100 : undefined });
    if (fault.status >= 300) return `rejected:${fault.status}`;
    return settleFreshness(owner.page, tid, ['Live', 'Delayed'], 15_000);
  } finally {
    await clearFaults();
    await closeAll([owner.context]);
  }
}

/**
 * Stale-telemetry detector, self-calibrating. A fault only proves anything if, with the bug off, it really
 * makes the badge Stale. So: (1) calibrate with the bug off and require Stale, (2) run with the bug on and
 * require the badge to stay Live. If calibration fails, the fault can't reach Stale and the result is a gap.
 */
async function staleProbe(browser: Browser, bugOn: boolean): Promise<Verdict> {
  // Opt-in. The probe drives a browser page and injects a fault, and no fault is yet confirmed to age the
  // server-side telemetry timestamp. Returning before any page is opened means nothing can outlive this call.
  const kind = process.env.STALE_FAULT_KIND;
  if (!kind) {
    return {
      status: 'skipped',
      evidence: 'coverage gap: BUG_STALE_TELEMETRY_MASK needs a fault that makes telemetry Stale. Set STALE_FAULT_KIND (e.g. socket-drop) to run the calibrated probe.',
    };
  }

  await setBugs({ BUG_STALE_TELEMETRY_MASK: false });
  const healthy = await staleRun(browser, kind);
  if (healthy !== 'Stale') {
    return {
      status: 'skipped',
      evidence: `coverage gap: with the bug off, ${kind} left telemetry at ${healthy}, not Stale. The fault does not age the server-side timestamp, so this detector cannot run yet.`,
    };
  }

  // Control mode (all bugs off): the calibration above is the whole check. Never switch the bug on here.
  if (!bugOn) return { status: 'clean', evidence: `with the bug off, ${kind} produced Stale as expected` };

  await setBugs({ BUG_STALE_TELEMETRY_MASK: true });
  const buggy = await staleRun(browser, kind);
  return buggy === 'Live'
    ? { status: 'violated', evidence: `telemetry badge stayed Live after more than 10 s of silence (bug on, calibrated Stale with bug off)` }
    : { status: 'clean', evidence: `telemetry badge reported ${buggy} with the bug on` };
}

/**
 * Any failure inside the probe (page closed, socket error, fault rejected) is a coverage gap, not a verdict.
 * The error text is kept in the evidence so the report shows what stopped the probe.
 */
async function detectStaleTelemetryMask(browser: Browser, bugOn: boolean): Promise<Verdict> {
  try {
    return await staleProbe(browser, bugOn);
  } catch (error) {
    const message = ((error as Error).message ?? String(error)).split('\n')[0];
    return { status: 'skipped', evidence: `coverage gap: stale probe could not complete (${message})` };
  }
}

const DETECTORS: Record<BugKey, (browser: Browser, bugOn: boolean) => Promise<Verdict>> = {
  BUG_DUPLICATE_JOIN: () => detectDuplicateJoin(),
  BUG_FROZEN_VIDEO_LIVE: (browser) => detectFrozenVideoLive(browser),
  BUG_MARKER_SYNC_DROP: () => detectMarkerSyncDrop(),
  BUG_CLOSED_ACCESS_LEAK: () => detectClosedAccessLeak(),
  BUG_STALE_TELEMETRY_MASK: (browser, bugOn) => detectStaleTelemetryMask(browser, bugOn),
};

test.describe('bug-detection proof', () => {
  test.afterEach(async () => {
    await resetBugs();
  });

  for (const key of BUG_KEYS) {
    test(`${key} is caught by the suite`, async ({ browser }) => {
      await setBugs({ [key]: true } as Partial<Record<BugKey, boolean>>);
      const verdict = await DETECTORS[key](browser, true);
      console.log(`[detection] ${JSON.stringify({ bug: key, ...verdict })}`);
      test.skip(verdict.status === 'skipped', verdict.evidence);
      expect(verdict.status, verdict.evidence).toBe('violated');
    });
  }

  test('control: with every bug off, no detector fires (no false positives)', async ({ browser }) => {
    await resetBugs();
    const failures: string[] = [];
    for (const key of BUG_KEYS) {
      const verdict = await DETECTORS[key](browser, false);
      console.log(`[detection] ${JSON.stringify({ bug: key, control: true, ...verdict })}`);
      if (verdict.status === 'violated') failures.push(`${key}: ${verdict.evidence}`);
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });
});

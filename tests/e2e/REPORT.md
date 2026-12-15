# FlytBase cockpit: end-to-end test report

Generated 2026-12-15T08:02:10.200Z in 174.5 s. Overall: **PASSED**.

Passed 12 · Failed 0 · Skipped 1 · Total 13

## Summary

- All scheduled tests passed. There are no failures to explain.

## Test results

| Level | Test | Status | Duration | Notes |
| --- | --- | --- | --- | --- |
| Bug proof | chromium › bug-detection.spec.ts › bug-detection proof › BUG_DUPLICATE_JOIN is caught by the suite | PASSED | 0.2 s |  |
| Bug proof | chromium › bug-detection.spec.ts › bug-detection proof › BUG_FROZEN_VIDEO_LIVE is caught by the suite | PASSED | 28.6 s |  |
| Bug proof | chromium › bug-detection.spec.ts › bug-detection proof › BUG_MARKER_SYNC_DROP is caught by the suite | PASSED | 3.1 s |  |
| Bug proof | chromium › bug-detection.spec.ts › bug-detection proof › BUG_CLOSED_ACCESS_LEAK is caught by the suite | PASSED | 1.1 s |  |
| Bug proof | chromium › bug-detection.spec.ts › bug-detection proof › BUG_STALE_TELEMETRY_MASK is caught by the suite | SKIPPED | 0.0 s | coverage gap: BUG_STALE_TELEMETRY_MASK needs a fault that makes telemetry Stale. Set STALE_FAULT_KIND (e.g. socket-drop) to run the calibrated probe. |
| Bug proof | chromium › bug-detection.spec.ts › bug-detection proof › control: with every bug off, no detector fires (no false positives) | PASSED | 33.1 s |  |
| L1 | chromium › level1-lifecycle.spec.ts › L1 lifecycle: operator + fire responder, presence, marker sync, chat, close, lock, reject reuse | PASSED | 19.4 s |  |
| L2 | chromium › level2-freshness.spec.ts › L2 live: telemetry and video show Live while the drone is active | PASSED | 10.5 s |  |
| L2 | chromium › level2-freshness.spec.ts › L2 freeze: a frozen video flips from Live to Stale or Disconnected and never stays Live | PASSED | 26.5 s |  |
| L2 | chromium › level2-freshness.spec.ts › L2 catch-up: a late joiner sees prior events, and the timeline stays readable after close | PASSED | 20.6 s |  |
| L3 | chromium › level3-faults.spec.ts › L3 reconnect: a dropped socket resumes from its replay cursor with no duplicate events | PASSED | 18.0 s |  |
| L3 | chromium › level3-faults.spec.ts › L3 idempotent join: repeated joins return the same session and the operator sees one responder | PASSED | 5.2 s |  |
| L3 | chromium › level3-faults.spec.ts › L3 edge cases: responders cannot issue drone commands, and cannot close or leak an incident | PASSED | 0.1 s |  |

## Bug-detection matrix

| Bug | Mode | Verdict | Evidence |
| --- | --- | --- | --- |
| BUG_DUPLICATE_JOIN | bug on | VIOLATED | re-join created participant 38859abf-3a79-4009-9a58-c662ef05f140 (status 201) |
| BUG_FROZEN_VIDEO_LIVE | bug on | VIOLATED | video badge read Live 15 times more than 10 s after the freeze |
| BUG_MARKER_SYNC_DROP | bug on | VIOLATED | operator did not receive marker:created within 3 s (sender got its own copy) |
| BUG_CLOSED_ACCESS_LEAK | bug on | VIOLATED | after close: guest socket still connected=true, new join admitted=true (status 201) |
| BUG_STALE_TELEMETRY_MASK | bug on | SKIPPED | coverage gap: BUG_STALE_TELEMETRY_MASK needs a fault that makes telemetry Stale. Set STALE_FAULT_KIND (e.g. socket-drop) to run the calibrated probe. |
| BUG_DUPLICATE_JOIN | control (all off) | CLEAN | re-join returned the existing session (status 200) |
| BUG_FROZEN_VIDEO_LIVE | control (all off) | CLEAN | frozen video left the Live state |
| BUG_MARKER_SYNC_DROP | control (all off) | CLEAN | operator received marker:created |
| BUG_CLOSED_ACCESS_LEAK | control (all off) | CLEAN | after close: guest socket disconnected, join rejected (status 404) |
| BUG_STALE_TELEMETRY_MASK | control (all off) | SKIPPED | coverage gap: BUG_STALE_TELEMETRY_MASK needs a fault that makes telemetry Stale. Set STALE_FAULT_KIND (e.g. socket-drop) to run the calibrated probe. |

## Edge-case agent

Planner: offline fallback (no LLM key set, or the LLM call failed)

### Plain-English summary

- All scheduled tests passed. There are no failures to explain.

### Edge-case checks

| Check | Expectation | Result | Detail |
| --- | --- | --- | --- |
| join_same_name_twice | Joining twice with the same name and role returns the same participant. | PASS | first 201, second 200, same id true |
| join_blank_name | A blank name is rejected with 400. | PASS | status 400 |
| join_name_too_long | A name over 80 characters is rejected with 400. | PASS | status 400 |
| join_unknown_role | An unknown responder role is rejected with 400. | PASS | status 400 |
| join_after_close | Joining a closed incident is rejected with 404 or 410. | PASS | status 404 |
| close_wrong_owner_key | Closing with a wrong owner key is rejected with 403. | PASS | status 403 |
| unknown_incident_404 | An unknown incident id returns 404. | PASS | status 404 |
| sealed_chain_verifies | Closing an incident seals it with an intact hash chain. | PASS | status 200, verified true, sealed true |
| marker_label_too_long | A marker label over 100 characters is rejected in the socket ack. | PASS | ack ok=false, error=marker label must be between 1 and 100 characters |
| chat_blank_text | A blank chat message is rejected in the socket ack. | PASS | ack ok=false, error=message must be between 1 and 4000 characters |
| guest_command_rejected | Drone commands from a responder are rejected in the socket ack. | PASS | ack ok=false, error=drone commands are not available in incident sessions |


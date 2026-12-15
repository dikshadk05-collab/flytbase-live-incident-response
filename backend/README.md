# Backend

Express + socket.io on port 4000. It does four things:

1. Accepts the simulator on the `/sim` socket.io namespace (shared secret) and fans every telemetry payload out to browser subscribers on the `/` namespace, keeping the last value per topic so a new subscriber gets it immediately.
2. Exposes the control API under `/api` (sim start/stop/reset, take off, land, add/remove drones, video on/off, fault injection). Most of it proxies the simulator's internal control server on port 4100.
3. Manages one MediaMTX stream per drone through the MediaMTX API (`src/control/video.ts`).
4. Serves the control panel at `/dashboard` (`public/dashboard.html`, plain HTML + JS, no build step).
5. Hosts live incidents at `/api/incidents` and the authenticated `/incident` Socket.IO namespace. Event logs are append-only JSONL with a SHA-256 chain.

## Incidents

- `POST /api/incidents` accepts `{ droneIds }` and returns `{ id, ownerKey, inviteToken, incident }`.
- `POST /api/incidents/join/:token` accepts `{ name, role }` and returns `{ incidentId, participantId, sessionSecret }`.
- `GET /api/incidents/:id` requires `x-incident-owner-key`, or `x-incident-participant-id` plus `x-incident-session-secret`; it returns `{ incident, events, freshness, telemetry, integrity }`.
- `POST /api/incidents/:id/close` accepts the owner key in `x-incident-owner-key` or `{ ownerKey }`, seals the log, invalidates the invite, and disconnects guests.
- Socket clients connect to `/incident` with `auth: { incidentId, ownerKey }` or `{ incidentId, participantId, sessionSecret, lastSeq }`. The server emits `incident:snapshot`, replays `incident:event`, broadcasts participant presence, and sends assigned-drone data as `incident:telemetry`. Guest `command` events are rejected.
- Active participants can send `marker:create`, `marker:update`, `marker:delete`, `chat:send`, and `field-update:create`. Each durable write requires a per-sender `clientEventId`; duplicate IDs return the original event. Location updates use `participant:location:update` and are broadcast live rather than added to the audit log.
- Chat channels are `{ type: "broadcast" }`, `{ type: "role", role }`, and `{ type: "direct", participantId }`. Role/direct events are delivered and replayed only to their intended audience. Closed incidents reject collaboration writes.
- Freshness is computed from server receipt times: under 3 seconds is `Live`, through 10 seconds is `Delayed`, over 10 seconds is `Stale`; a lost socket/heartbeat is `Disconnected`, and a stream with no sample is `Unavailable`. Clients report `video:liveness` with advancing media `currentTime`; repeated frame time marks video `Stale`.
- `GET /api/incidents/:id` also returns live `{ freshness, telemetry, integrity }` alongside `{ incident, events }`. Telemetry preserves arbitrary simulator attribute names. Warning/error alerts are audit events; the timeline integrity summary reports whether the append-only hash chain verified and whether it is sealed.

## Run

Pick one, from the repo root:

```bash
docker compose watch         # Docker mode: runs everything, backend changes restart its container
```

or

```bash
npm run dev:backend          # Node mode: backend only, on :4000, restarts on save
```

Tests:

```bash
npm run test -w backend      # vitest, tests in tests/
```

## Environment

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | HTTP + socket.io port |
| `SIM_URL` | `http://localhost:4100` | simulator control server |
| `SIM_SHARED_SECRET` | `sim-secret` | must match the simulator |
| `ORG_ID` | `flytbase` | first segment of every topic |
| `CORS_ORIGIN` | `*` | browser origins allowed |
| `VIDEO_API_URL` | `http://localhost:9997` | MediaMTX API |
| `VIDEO_WHEP_PUBLIC_URL` | `http://localhost:8889` | WHEP base URL announced to browsers |
| `VIDEO_AUTOSTART` | `true` | start a stream per drone at boot |
| `INCIDENT_DATA_DIR` | `data/incidents` | directory containing append-only incident JSONL logs; Docker persists it in the `incident-data` volume |

## Files

| File | Responsibility |
|---|---|
| `src/app.ts` | Wires everything together |
| `src/socket/server.ts` | Handshake, `Subscribe`/`Unsubscribe`, publish, kick helpers, fault hooks |
| `src/socket/retained.ts` | Last value per topic |
| `src/control/router.ts` | Every `/api/control/*` route |
| `src/control/sim-client.ts` | HTTP client for the simulator |
| `src/control/video.ts` | MediaMTX paths and stream modes |
| `src/control/faults.ts` | Fault windows (socket) and timers (video) |
| `src/incident/` | JSONL store, incident API routes, and authenticated Socket.IO namespace |

## Extending

- **New route**: add it to `src/control/router.ts`. Validate the body, call the simulator or video controller, return JSON.
- **New fault**: add the kind to `FaultKind` and `FAULT_KINDS` in `protocol/src/index.ts`, handle it in `src/control/faults.ts`, add a button in `public/dashboard.html`.
- **New retained topic**: publish through `publish(topic, payload)` from `server.ts`; retention is automatic unless the topic ends in `/alerts`.

The full route table and fault table are in the root README.

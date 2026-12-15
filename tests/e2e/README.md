# End-to-end suite (Milestone 5)

Playwright tests for the incident cockpit: multi-user lifecycle, freshness under video and telemetry faults,
network resilience, the QA bug-detection proof, and an LLM-assisted edge-case agent.

## Run on Windows (recommended)

From PowerShell, with Node.js 20+ installed:

```powershell
cd "C:\Users\Diksha Kotibhaskar\flytbase-ahc-swe-qa-hackathon"
docker compose up -d --build

cd tests\e2e
npm install
npm run install:browsers
npm run test:e2e
```

Outputs, written to this folder:

- `REPORT.md`: plain-English summary, per-test results, failure messages, screenshot paths, bug-detection matrix, edge-case agent output.
- `report.json`: the same data, machine-readable.
- `test-results\`: screenshots and traces for failures.

## Optional environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_URL` | `http://localhost:4010` | Cockpit frontend |
| `API_URL` | `http://localhost:4000` | Backend (REST, Socket.IO, control panel) |
| `FAULT_PATH` | `/api/control/fault` | Fault-injection endpoint (`backend/src/control/router.ts`). `DELETE` on the same path clears all faults. |
| `STALE_FAULT_KIND` | unset (detector skipped) | Opt-in fault used to make telemetry Stale for the `BUG_STALE_TELEMETRY_MASK` detector, e.g. `socket-drop`. The detector first checks that the fault really produces Stale with the bug off, and reports a coverage gap if it doesn't. |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` | unset | Enables the LLM planner. With none set, the offline plan runs. |
| `ANTHROPIC_MODEL` / `OPENAI_MODEL` / `GEMINI_MODEL` | `claude-haiku-5-5` / `gpt-4o-mini` / `gemini-2.0-flash` | Model override |

## Docker alternative

On Linux, the official Playwright image can run the suite with host networking, which lets the browser reach the
`localhost:4010` and `localhost:4000` ports that compose publishes:

```bash
docker run --rm --network host -v "$PWD":/work -w /work/tests/e2e \
  mcr.microsoft.com/playwright:v1.49.0-jammy sh -c "npm install && npm run test:e2e"
```

On Windows, Docker Desktop does not give containers access to the host's `localhost` this way. The frontend bundle
is built with `API_URL=http://localhost:4000`, so the browser must reach the host directly. Run Node on Windows
instead, as above.

## Notes

- The suite runs one test at a time (`workers: 1`) because all specs share one backend.
- Bug switches are reset to `false` before the run and after every bug-detection test.
- Tests that need the video service or a stale-telemetry fault are skipped with a reason, not passed, when those
  services are not available.

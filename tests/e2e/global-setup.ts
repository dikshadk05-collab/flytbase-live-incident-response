import type { FullConfig } from '@playwright/test';

const APP_URL = process.env.APP_URL ?? 'http://localhost:4010';
const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const BUG_KEYS = [
  'BUG_DUPLICATE_JOIN',
  'BUG_FROZEN_VIDEO_LIVE',
  'BUG_MARKER_SYNC_DROP',
  'BUG_CLOSED_ACCESS_LEAK',
  'BUG_STALE_TELEMETRY_MASK',
];

/** Fail fast with a clear message if the stack is not up, and start from all-bugs-off. */
export default async function globalSetup(_config: FullConfig) {
  const health = await fetch(`${API_URL}/api/health`).catch(() => null);
  if (!health || !health.ok) {
    throw new Error(`Backend is not reachable at ${API_URL}/api/health. Start the stack first: docker compose up -d --build`);
  }
  const app = await fetch(APP_URL).catch(() => null);
  if (!app || !app.ok) {
    throw new Error(`Frontend is not reachable at ${APP_URL}. Start the stack first: docker compose up -d --build`);
  }
  const bugs = Object.fromEntries(BUG_KEYS.map((key) => [key, false]));
  const reset = await fetch(`${API_URL}/api/incidents/debug/bugs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bugs }),
  });
  if (!reset.ok) throw new Error(`Could not reset QA bug switches (${reset.status}).`);
}

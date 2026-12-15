import { defineConfig, devices } from '@playwright/test';

// Frontend (nginx, docker compose) and backend (Express + Socket.IO) on the host.
const APP_URL = process.env.APP_URL ?? 'http://localhost:4010';
const API_URL = process.env.API_URL ?? 'http://localhost:4000';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts/,
  // Every spec shares one backend, so run them one after another.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  globalSetup: './global-setup.ts',
  outputDir: 'test-results',
  reporter: [['list'], ['./reporter.ts']],
  use: {
    baseURL: APP_URL,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'off',
  },
  metadata: { appUrl: APP_URL, apiUrl: API_URL },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});

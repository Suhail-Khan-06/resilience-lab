import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against the PRODUCTION build: the real Node backend (child-process services)
 * serving the built React app, plus a static-build preview for the GitHub Pages fallback.
 * Experiments are real; the backend allows only one at a time, so tests run serially in one worker.
 *
 * Browser: by default Playwright's own Chromium. Set PLAYWRIGHT_CHROMIUM_EXECUTABLE to use a pre-installed one.
 */
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { trace: 'off', screenshot: 'only-on-failure', launchOptions: executablePath ? { executablePath } : {} },
  projects: [
    { name: 'live', testMatch: /live\..*\.spec\.ts/, use: { ...devices['Desktop Chrome'], baseURL: 'http://127.0.0.1:4173' } },
    { name: 'public', testMatch: /public\..*\.spec\.ts/, use: { ...devices['Desktop Chrome'], baseURL: 'http://127.0.0.1:4175' } },
    { name: 'static', testMatch: /static\..*\.spec\.ts/, use: { ...devices['Desktop Chrome'], baseURL: 'http://127.0.0.1:4174' } },
  ],
  webServer: [
    {
      command: 'node server/dist/server.js',
      url: 'http://127.0.0.1:4173/healthz',
      env: { PORT: '4173', HOST: '127.0.0.1', LAB_PROFILE: 'local' },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // the PUBLIC profile: tight limits, capability-token cancel, no global reset/restart for visitors
      command: 'node server/dist/server.js',
      url: 'http://127.0.0.1:4175/healthz',
      env: { PORT: '4175', HOST: '127.0.0.1', LAB_PROFILE: 'public' },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'npm run preview:static -w web',
      url: 'http://127.0.0.1:4174/',
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});

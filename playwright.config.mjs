import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/live-lab/specs',
  fullyParallel: true,
  retries: 0,
  reporter: 'list',
  outputDir: 'test-results/live-lab',
  use: { trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node tests/live-lab/server.mjs',
    wait: { stdout: /SPECTRE_LIVE_LAB_PORT=(?<SPECTRE_LIVE_LAB_PORT>\d+)/ },
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
  },
});

import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright: the SFU load test (tests/e2e/load). Run by hand with
 * `just load-test`; it is not part of CI, because its result is a set of
 * numbers for one machine rather than a pass or a fail.
 *
 * It always starts its own SFU on 127.0.0.1 and has no setting for another
 * address, so it cannot load a server that people are using.
 */
export default defineConfig({
  testDir: './tests/e2e/load',
  testMatch: '**/*.spec.ts',
  outputDir: 'test-results/load-artifacts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 10 * 60_000,
  reporter: [['list']],
  projects: [
    {
      name: 'chromium-load',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          executablePath: process.env.PW_CHROMIUM_PATH || undefined,
          args: [
            '--use-fake-device-for-media-stream=fps=30',
            '--use-fake-ui-for-media-stream',
            '--autoplay-policy=no-user-gesture-required',
            '--mute-audio',
          ],
        },
      },
    },
  ],
});

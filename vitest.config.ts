import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // happy-dom gives the UI code real HTMLElements (render hooks receive one
    // in v13+/v14) and gives mediasoup-client's FakeHandler the DOM it needs.
    environment: 'happy-dom',
    // Installs the v14-shaped Foundry globals before any test imports src/:
    // MediaSoupAVClient extends foundry.av.AVClient at module evaluation.
    setupFiles: ['tests/setup.ts'],
    // The Playwright suites run via `bun run test:e2e`, not Vitest.
    include: ['tests/unit/**/*.{test,spec}.ts'],
    // Each file gets fresh globals and a fresh module graph (the entry
    // registers hooks at import time).
    isolate: true,
    restoreMocks: false,
    // `bun run test:coverage` (CI runs it). Thresholds sit a little below the
    // measured numbers so coverage can only ratchet up; raise them as tests land.
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      // Ambient types only: no runtime code to cover.
      exclude: ['src/**/*.d.ts'],
      reporter: ['text', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage',
      // Measured 2026-12 (statements / branches / functions / lines): all
      // 92.5 / 84.7 / 95.5 / 96.0; MediaSoupAVClient 91.0 / 84.4 / 92.0 / 94.1;
      // src/ui 95.2 / 78.5 / 95.2 / 95.7. src/client as a whole sits at the
      // global level, so it gets no separate glob; the AVClient and the UI do.
      thresholds: {
        statements: 90,
        branches: 82,
        functions: 93,
        lines: 94,
        'src/client/MediaSoupAVClient.ts': {
          statements: 89,
          branches: 82,
          functions: 90,
          lines: 92,
        },
        'src/ui/**': {
          statements: 93,
          branches: 76,
          functions: 93,
          lines: 93,
        },
      },
    },
  },
});

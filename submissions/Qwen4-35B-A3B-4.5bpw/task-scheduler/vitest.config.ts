import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // The 1M-task stress gate is intentionally generous; it measures real
    // wall-clock behaviour (adds + full drain) rather than micro-optimisation.
    testTimeout: 300_000,
    hookTimeout: 60_000,
  },
});

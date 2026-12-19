import dns from 'dns';
import { defineConfig } from 'vite';
import { configDefaults } from 'vitest/config';

dns.setDefaultResultOrder('verbatim');

export default defineConfig({
  server: {
    port: 8080,
    open: true,
    fs: {
      strict: false,
    },
  },
  test: {
    globals: true,
    environment: 'happy-dom',
    // e2e tests need a real server + node WebSocket; run them via the
    // dedicated `pnpm test:e2e` config (vitest.e2e.config.mts), not the unit run.
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts'],
  },
});

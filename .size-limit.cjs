module.exports = [
  {
    path: 'dist/livekit-client.esm.mjs',
    import: '{ Room }',
    limit: '150 kB',
  },
  {
    path: 'dist/livekit-client.umd.js',
    import: '{ Room }',
    limit: '140 kB',
  },
  {
    // the light entry (livekit-client/core) without any extension
    path: 'dist/core/core.mjs',
    import: '{ createRoom }',
    // Telemetry lives in CoreRoom, so the light entry carries it: 80.5 kB on main, 91.9 kB with
    // telemetry (+11.5 kB, minified and Brotli, `pnpm size-limit --json`), so 85 kB no longer fits.
    limit: '93 kB',
  },
];

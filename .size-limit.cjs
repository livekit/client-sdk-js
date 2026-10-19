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
    // Telemetry lives in CoreRoom, so the light entry carries it (about 7 kB): 85 kB no longer fits.
    limit: '93 kB',
  },
];

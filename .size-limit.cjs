module.exports = [
  {
    path: 'dist/livekit-client.esm.mjs',
    import: '{ Room }',
    limit: '150 kB',
  },
  {
    path: 'dist/livekit-client.umd.js',
    import: '{ Room }',
    limit: '150 kB',
  },
  {
    // the light entry (livekit-client/core) without any extension
    path: 'dist/core/core.mjs',
    import: '{ createRoom }',
    limit: '100 kB',
  },
  {
    // the light entry with the telemetry extension listed: what telemetry adds to a light room
    name: 'dist/core/core.mjs + telemetry',
    path: 'dist/core/core.mjs',
    import: '{ createRoom, telemetry, disableTelemetry }',
    limit: '105 kB',
  },
];

import { expect, test, vi } from 'vitest';

const b64 = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '');
const token = `${b64({ alg: 'HS256' })}.${b64({ exp: 4102444800, observability: { write: true } })}.sig`;

test('the timer, the listeners and the log capture start with the first Room that has an ingest', async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('')),
  );
  const listen = vi.spyOn(window, 'addEventListener');
  const { runtime: telemetry } = await import('.');
  const logger = await import('../logger');
  const capture = vi.spyOn(logger, 'setLogCapture');
  try {
    // A self-hosted Room: the process runs nothing for it.
    telemetry.scope().setServer('wss://livekit.example.com', token);
    expect(vi.getTimerCount()).toBe(0);
    expect(listen).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();

    telemetry.scope().setServer('wss://proj-abc.livekit.cloud', token);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const listened = listen.mock.calls.map(([type]) => type);
    expect(listened).toEqual(expect.arrayContaining(['online', 'offline', 'pagehide']));
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    telemetry.pipeline.disable();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

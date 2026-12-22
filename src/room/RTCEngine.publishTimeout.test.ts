import { AddTrackRequest, TrackInfo, TrackPublishedResponse } from '@livekit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignalClientEvent } from '../api/SignalClient';
import RTCEngine from './RTCEngine';
import { roomOptionDefaults } from './defaults';

type EngineInternals = {
  setupSignalClientCallbacks: () => void;
  cleanupClient: () => Promise<void>;
  log: { error: (...args: unknown[]) => void; debug: (...args: unknown[]) => void };
};

describe('RTCEngine publish timeout', () => {
  let engine: RTCEngine;
  let internals: EngineInternals;
  let errorLog: ReturnType<typeof vi.spyOn>;
  let debugLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    engine = new RTCEngine(roomOptionDefaults);
    internals = engine as unknown as EngineInternals;
    vi.spyOn(engine.client, 'sendAddTrack').mockImplementation(() => {});
    internals.setupSignalClientCallbacks();
    errorLog = vi.spyOn(internals.log, 'error');
    debugLog = vi.spyOn(internals.log, 'debug');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function publish(cid: string) {
    return engine.addTrack(new AddTrackRequest({ cid, name: cid }));
  }

  function answer(cid: string, sid = `TR_${cid}`) {
    engine.client.emit(
      SignalClientEvent.LocalTrackPublished,
      new TrackPublishedResponse({ cid, track: new TrackInfo({ sid }) }),
    );
  }

  function missingResolverErrors() {
    return errorLog.mock.calls.filter((c) => String(c[0]).startsWith('missing track resolver'));
  }

  it('ignores a TrackPublishedResponse that arrives after the publish timed out', async () => {
    const published = publish('cid-late');
    const rejected = expect(published).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;

    answer('cid-late');

    expect(missingResolverErrors()).toHaveLength(0);
    expect(debugLog).toHaveBeenCalledWith(
      'ignoring trackPublishedResponse that arrived after its publish timed out',
      expect.objectContaining({ cid: 'cid-late', track: 'TR_cid-late' }),
    );
  });

  it('still reports a response for a cid that was never published', () => {
    answer('cid-unknown');
    expect(missingResolverErrors()).toHaveLength(1);
  });

  it('reports a second late response for the same cid, since only one answer is expected', async () => {
    const published = publish('cid-twice');
    const rejected = expect(published).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;

    answer('cid-twice');
    answer('cid-twice');
    expect(missingResolverErrors()).toHaveLength(1);
  });

  it('resolves a retry with the same cid from the next response', async () => {
    const first = publish('cid-retry');
    const rejected = expect(first).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;

    const retry = publish('cid-retry');
    answer('cid-retry', 'TR_retry');
    await expect(retry).resolves.toMatchObject({ sid: 'TR_retry' });
    expect(missingResolverErrors()).toHaveLength(0);
  });

  it('forgets timed-out cids when the signal client is cleaned up', async () => {
    const published = publish('cid-reset');
    const rejected = expect(published).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;

    await internals.cleanupClient();
    internals.setupSignalClientCallbacks();
    answer('cid-reset');
    expect(missingResolverErrors()).toHaveLength(1);
  });
});

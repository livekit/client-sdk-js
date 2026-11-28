import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceUnsupportedError, TrackInvalidError } from '../errors';
import LocalAudioTrack from './LocalAudioTrack';

function audioCapture() {
  return Object.assign(new EventTarget(), {
    kind: 'audio',
    id: 'audio-capture',
    label: 'capture',
    enabled: true,
    muted: false,
    readyState: 'live',
    stop: vi.fn(),
    getSettings: () => ({}),
    getConstraints: () => ({}),
  }) as unknown as MediaStreamTrack;
}

describe('setProcessor', () => {
  it('rejects with a TrackInvalidError and destroys the processor when the track is stopped during init', async () => {
    const track = new LocalAudioTrack(audioCapture(), undefined, true, {} as AudioContext);
    let processorInitialized!: () => void;
    const destroy = vi.fn(async () => {});

    const setProcessor = track.setProcessor({
      name: 'slow',
      processedTrack: audioCapture(),
      init: () => new Promise<void>((resolve) => (processorInitialized = resolve)),
      destroy,
      restart: async () => {},
    });
    await vi.waitFor(() => expect(processorInitialized).toBeDefined());
    track.stop();
    processorInitialized();

    await expect(setProcessor).rejects.toBeInstanceOf(TrackInvalidError);
    expect(destroy).toHaveBeenCalledOnce();
    expect(track.getProcessor()).toBeUndefined();
  });
});

describe('pauseUpstream', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function publishedTrack(userAgent: string) {
    vi.stubGlobal('navigator', { userAgent });
    const track = new LocalAudioTrack(audioCapture(), undefined, true, {} as AudioContext);
    const replaceTrack = vi.fn(async () => {});
    Object.assign(track, { sender: { transport: { state: 'connected' }, replaceTrack } });
    return { track, replaceTrack };
  }

  it.each([
    [
      'iPhone',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) MyApp/1.0',
    ],
    [
      'iPad',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) MyApp/1.0',
    ],
  ])('pauses in a WKWebView without a Version token (%s)', async (_device, userAgent) => {
    const { track, replaceTrack } = publishedTrack(userAgent);

    await track.pauseUpstream();

    expect(track.isUpstreamPaused).toBe(true);
    expect(replaceTrack).toHaveBeenCalledWith(null);
  });

  it('still refuses Safari 11', async () => {
    const { track } = publishedTrack(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_13_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/11.1.2 Safari/605.1.15',
    );

    await expect(track.pauseUpstream()).rejects.toBeInstanceOf(DeviceUnsupportedError);
  });
});

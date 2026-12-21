import { afterEach, describe, expect, it, vi } from 'vitest';
import { TrackInvalidError } from '../errors';
import { isChromiumBased } from '../utils';
import LocalVideoTrack, { videoLayersFromEncodings } from './LocalVideoTrack';
import type { SimulcastTrackInfo } from './LocalVideoTrack';
import { Track, VideoQuality } from './Track';
import type { VideoCodec } from './options';
import { waitForFirstVideoFrame } from './utils';

vi.mock('../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils')>()),
  isChromiumBased: vi.fn(() => true),
}));

vi.mock('./utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils')>()),
  waitForFirstVideoFrame: vi.fn(async () => true),
}));

describe('videoLayersFromEncodings', () => {
  it('returns single layer for no encoding', () => {
    const layers = videoLayersFromEncodings(640, 360);
    expect(layers).toHaveLength(1);
    expect(layers[0].quality).toBe(VideoQuality.HIGH);
    expect(layers[0].width).toBe(640);
    expect(layers[0].height).toBe(360);
  });

  it('returns single layer for explicit encoding', () => {
    const layers = videoLayersFromEncodings(640, 360, [
      {
        maxBitrate: 200_000,
      },
    ]);
    expect(layers).toHaveLength(1);
    expect(layers[0].quality).toBe(VideoQuality.HIGH);
    expect(layers[0].bitrate).toBe(200_000);
  });

  it('returns three layers for simulcast', () => {
    const layers = videoLayersFromEncodings(1280, 720, [
      {
        scaleResolutionDownBy: 4,
        rid: 'q',
        maxBitrate: 125_000,
      },
      {
        scaleResolutionDownBy: 2,
        rid: 'h',
        maxBitrate: 500_000,
      },
      {
        rid: 'f',
        maxBitrate: 1_200_000,
      },
    ]);

    expect(layers).toHaveLength(3);
    expect(layers[0].quality).toBe(VideoQuality.LOW);
    expect(layers[0].width).toBe(320);
    expect(layers[2].quality).toBe(VideoQuality.HIGH);
    expect(layers[2].height).toBe(720);
  });

  it('returns qualities starting from lowest for SVC', () => {
    const layers = videoLayersFromEncodings(
      1280,
      720,
      [
        {
          /** @ts-ignore */
          scalabilityMode: 'L2T2',
        },
      ],
      true,
    );

    expect(layers).toHaveLength(2);
    expect(layers[0].quality).toBe(VideoQuality.MEDIUM);
    expect(layers[0].width).toBe(1280);
    expect(layers[1].quality).toBe(VideoQuality.LOW);
    expect(layers[1].width).toBe(640);
  });

  it('returns qualities starting from lowest for SVC (three layers)', () => {
    const layers = videoLayersFromEncodings(
      1280,
      720,
      [
        {
          /** @ts-ignore */
          scalabilityMode: 'L3T3',
        },
      ],
      true,
    );

    expect(layers).toHaveLength(3);
    expect(layers[0].quality).toBe(VideoQuality.HIGH);
    expect(layers[0].width).toBe(1280);
    expect(layers[1].quality).toBe(VideoQuality.MEDIUM);
    expect(layers[1].width).toBe(640);
    expect(layers[2].quality).toBe(VideoQuality.LOW);
    expect(layers[2].width).toBe(320);
  });

  it('returns qualities starting from lowest for SVC (single layer)', () => {
    const layers = videoLayersFromEncodings(
      1280,
      720,
      [
        {
          /** @ts-ignore */
          scalabilityMode: 'L1T2',
        },
      ],
      true,
    );

    expect(layers).toHaveLength(1);
    expect(layers[0].quality).toBe(VideoQuality.LOW);
    expect(layers[0].width).toBe(1280);
  });

  it('handles portrait', () => {
    const layers = videoLayersFromEncodings(720, 1280, [
      {
        scaleResolutionDownBy: 4,
        rid: 'q',
        maxBitrate: 125_000,
      },
      {
        scaleResolutionDownBy: 2,
        rid: 'h',
        maxBitrate: 500_000,
      },
      {
        rid: 'f',
        maxBitrate: 1_200_000,
      },
    ]);
    expect(layers).toHaveLength(3);
    expect(layers[0].quality).toBe(VideoQuality.LOW);
    expect(layers[0].height).toBe(320);
    expect(layers[2].quality).toBe(VideoQuality.HIGH);
    expect(layers[2].width).toBe(720);
  });
});

function makeSender(label = 'sender', events: string[] = []) {
  let params: RTCRtpSendParameters = {
    encodings: [],
    transactionId: '',
    codecs: [],
    headerExtensions: [],
    rtcp: {},
  };
  return {
    getParameters: () => params,
    // resolves on a later task, like the real setParameters, so that a caller
    // which fails to await it never observes the update
    setParameters: vi.fn(async (next: RTCRtpSendParameters) => {
      events.push(`${label}:start`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      params = next;
      events.push(`${label}:done`);
    }),
    get degradationPreference() {
      return params.degradationPreference;
    },
  };
}

function makeTrack() {
  const track = Object.create(LocalVideoTrack.prototype) as LocalVideoTrack;
  Object.assign(track, {
    log: { debug: vi.fn(), warn: vi.fn() },
    simulcastCodecs: new Map<VideoCodec, SimulcastTrackInfo>(),
    subscribedCodecs: undefined,
  });
  // logContext and mediaStreamTrack are getters we don't set up state for here
  Object.defineProperty(track, 'logContext', { get: () => ({}) });
  Object.defineProperty(track, 'mediaStreamTrack', { get: () => ({ clone: () => ({}) }) });
  return track;
}

describe('setDegradationPreference', () => {
  it('applies the preference to the primary sender', async () => {
    const track = makeTrack();
    const sender = makeSender();
    Object.assign(track, { _sender: sender });

    await track.setDegradationPreference('maintain-resolution');

    expect(sender.degradationPreference).toBe('maintain-resolution');
  });

  it('applies the resolved preference to a backup codec sender', async () => {
    const track = makeTrack();
    const primary = makeSender();
    Object.assign(track, { _sender: primary });

    await track.setDegradationPreference('maintain-resolution');

    // the backup codec transceiver is created later, when the server asks for it
    const backupInfo = track.addSimulcastTrack('vp8', [])!;
    const backup = makeSender();
    await track.setSimulcastTrackSender('vp8', backup as unknown as RTCRtpSender);

    expect(backupInfo.sender).toBe(backup);
    expect(backup.degradationPreference).toBe('maintain-resolution');
    expect(primary.degradationPreference).toBe('maintain-resolution');
  });

  it('updates every sender when the preference changes after the backup is published', async () => {
    const track = makeTrack();
    const primary = makeSender();
    Object.assign(track, { _sender: primary });
    await track.setDegradationPreference('maintain-framerate');

    track.addSimulcastTrack('vp8', []);
    const backup = makeSender();
    await track.setSimulcastTrackSender('vp8', backup as unknown as RTCRtpSender);

    await track.setDegradationPreference('balanced');

    expect(primary.degradationPreference).toBe('balanced');
    expect(backup.degradationPreference).toBe('balanced');
  });

  it('applies to senders one at a time', async () => {
    const events: string[] = [];
    const track = makeTrack();
    const primary = makeSender('primary', events);
    Object.assign(track, { _sender: primary });
    track.addSimulcastTrack('vp8', []);
    await track.setSimulcastTrackSender(
      'vp8',
      makeSender('backup', events) as unknown as RTCRtpSender,
    );
    events.length = 0;

    await track.setDegradationPreference('balanced');

    // setParameters is only valid against the most recent getParameters, so the
    // writes must not overlap
    expect(events).toEqual(['primary:start', 'primary:done', 'backup:start', 'backup:done']);
  });
});

/** A capture whose getSettings() reports `settings`, which a test may change in place */
function videoCapture(settings: MediaTrackSettings) {
  return Object.assign(new EventTarget(), {
    kind: 'video',
    id: 'video-capture',
    label: 'capture',
    enabled: true,
    muted: false,
    readyState: 'live',
    getSettings: () => settings,
    getConstraints: () => ({}),
  }) as unknown as MediaStreamTrack;
}

describe('waitForDimensions', () => {
  afterEach(() => {
    vi.mocked(waitForFirstVideoFrame).mockClear();
    vi.mocked(isChromiumBased).mockReset().mockReturnValue(true);
  });

  it('reads a screen share once its first frame has arrived', async () => {
    // Chrome reports the requested resolution until the shared tab delivers its first frame
    const settings: MediaTrackSettings = { width: 1920, height: 1080 };
    vi.mocked(waitForFirstVideoFrame).mockImplementationOnce(async () => {
      Object.assign(settings, { width: 1536, height: 664 });
      return true;
    });
    const track = new LocalVideoTrack(videoCapture(settings));
    track.source = Track.Source.ScreenShare;

    await expect(track.waitForDimensions()).resolves.toEqual({ width: 1536, height: 664 });
  });

  it('reads a camera without waiting for a frame', async () => {
    const track = new LocalVideoTrack(videoCapture({ width: 1280, height: 720 }));
    track.source = Track.Source.Camera;

    await expect(track.waitForDimensions()).resolves.toEqual({ width: 1280, height: 720 });
    expect(waitForFirstVideoFrame).not.toHaveBeenCalled();
  });

  it('reads a screen share outside Chromium without waiting for a frame', async () => {
    // Firefox and Safari already report the delivered size from getSettings()
    vi.mocked(isChromiumBased).mockReturnValue(false);
    const track = new LocalVideoTrack(videoCapture({ width: 1536, height: 664 }));
    track.source = Track.Source.ScreenShare;

    await expect(track.waitForDimensions()).resolves.toEqual({ width: 1536, height: 664 });
    expect(waitForFirstVideoFrame).not.toHaveBeenCalled();
  });
});

describe('restartTrack', () => {
  afterEach(() => {
    // @ts-expect-error removes the own property again, which uncovers happy-dom's
    delete navigator.mediaDevices;
  });

  it('rejects with a TrackInvalidError when the track is stopped while its processor restarts', async () => {
    const restarted = Object.assign(videoCapture({}), { stop: vi.fn(), applyConstraints: vi.fn() });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [restarted] }) },
    });
    const track = new LocalVideoTrack(Object.assign(videoCapture({}), { stop: vi.fn() }));
    let processorRestarted!: () => void;
    // a processor whose restart() is still pending when the server unpublishes the track
    await track.setProcessor({
      name: 'slow',
      processedTrack: videoCapture({}),
      init: async () => {},
      destroy: async () => {},
      restart: () => new Promise<void>((resolve) => (processorRestarted = resolve)),
    });

    const restart = track.restartTrack();
    await vi.waitFor(() => expect(processorRestarted).toBeDefined());
    track.stop();
    processorRestarted();

    await expect(restart).rejects.toBeInstanceOf(TrackInvalidError);
  });

  it('asks for the device that the constructor was given', async () => {
    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [Object.assign(videoCapture({}), { applyConstraints: vi.fn() })],
    }));
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    // what the browser reports as requested, before createLocalTracks pins the granted device
    const capture = Object.assign(videoCapture({}), {
      getConstraints: () => ({ deviceId: { ideal: 'default' } }),
      stop: vi.fn(),
    });
    const track = new LocalVideoTrack(capture, { deviceId: 'granted' }, false);

    await track.restartTrack();

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: { deviceId: 'granted', facingMode: undefined },
    });
  });
});

describe('setDeviceId', () => {
  afterEach(() => {
    // @ts-expect-error removes the own property again, which uncovers happy-dom's
    delete navigator.mediaDevices;
  });

  it('keeps the capture when asked for the camera it already uses', async () => {
    const track = new LocalVideoTrack(videoCapture({ deviceId: 'camera-1' }));
    // the constructor adopts the capture under the track lock, which defers the check
    await new Promise((resolve) => setTimeout(resolve, 0));
    const restartTrack = vi.spyOn(track, 'restartTrack').mockResolvedValue();

    // Room.switchActiveDevice passes a new { exact } object on every call
    await expect(track.setDeviceId({ exact: 'camera-1' })).resolves.toBe(true);

    expect(restartTrack).not.toHaveBeenCalled();
  });

  it('restarts when a replacement in flight moves the capture off the requested camera', async () => {
    const track = new LocalVideoTrack(
      Object.assign(videoCapture({ deviceId: 'camera-1' }), { stop: vi.fn() }),
    );
    const replacement = videoCapture({ deviceId: 'camera-2' });
    let senderReplaced!: () => void;
    // holds only the replacement, not the capture the constructor hands to the sender
    track.sender = {
      replaceTrack: async (capture: MediaStreamTrack) => {
        if (capture === replacement) {
          await new Promise<void>((resolve) => (senderReplaced = resolve));
        }
      },
    } as unknown as RTCRtpSender;
    const restartTrack = vi.spyOn(track, 'restartTrack').mockResolvedValue();

    const replace = track.replaceTrack(replacement, false);
    await vi.waitFor(() => expect(senderReplaced).toBeDefined());
    const switched = track.setDeviceId({ exact: 'camera-1' });
    senderReplaced();
    await replace;
    await switched;

    expect(restartTrack).toHaveBeenCalledOnce();
  });

  it('stops the new capture when the track is stopped right after a switch', async () => {
    const replacement = Object.assign(videoCapture({ deviceId: 'camera-2' }), {
      applyConstraints: vi.fn(),
      stop: vi.fn(),
    });
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [replacement] }));
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    const track = new LocalVideoTrack(
      Object.assign(videoCapture({ deviceId: 'camera-1' }), { stop: vi.fn() }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const switched = track.setDeviceId({ exact: 'camera-2' });
    track.stop();
    await switched;

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(replacement.stop).toHaveBeenCalled();
  });

  it('asks for the camera it was last given when the capture restarts later', async () => {
    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [Object.assign(videoCapture({}), { applyConstraints: vi.fn() })],
    }));
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    const capture = Object.assign(videoCapture({ deviceId: 'camera-1' }), { stop: vi.fn() });
    const track = new LocalVideoTrack(capture, { deviceId: 'camera-0' }, false);
    await new Promise((resolve) => setTimeout(resolve, 0));

    await track.setDeviceId({ exact: 'camera-1' });
    await track.restartTrack();

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: { deviceId: { exact: 'camera-1' }, facingMode: undefined },
    });
  });
});

describe('setProcessor', () => {
  it('rejects with a TrackInvalidError and destroys the processor when the track is stopped during init', async () => {
    const track = new LocalVideoTrack(Object.assign(videoCapture({}), { stop: vi.fn() }));
    let processorInitialized!: () => void;
    const destroy = vi.fn(async () => {});

    const setProcessor = track.setProcessor({
      name: 'slow',
      processedTrack: videoCapture({}),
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

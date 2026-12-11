import { describe, expect, it, vi } from 'vitest';
import { TrackEvent } from '../events';
import LocalAudioTrack from './LocalAudioTrack';

// `LocalTrack` is abstract, so its upstream pause/resume is exercised through
// the concrete `LocalAudioTrack`.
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

function fakeSender() {
  return {
    transport: { state: 'connected' },
    replaceTrack: vi.fn(async () => {}),
  } as unknown as RTCRtpSender;
}

async function newAudioTrack() {
  const track = new LocalAudioTrack(audioCapture(), undefined, true, {} as AudioContext);
  // The constructor swaps the media stream track on a deferred chain that ends
  // in `resumeUpstream()`. Let it settle before a sender is installed so that
  // it cannot interfere with the calls below.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return track;
}

describe('pauseUpstream', () => {
  it('replaces the sender track when no listener unpublishes the track', async () => {
    const track = await newAudioTrack();
    const sender = fakeSender();
    track.sender = sender;

    await track.pauseUpstream();

    expect(track.isUpstreamPaused).toBe(true);
    expect(sender.replaceTrack).toHaveBeenCalledOnce();
    expect(sender.replaceTrack).toHaveBeenCalledWith(null);
  });

  it('resolves without touching the sender when an UpstreamPaused listener unpublishes the track', async () => {
    const track = await newAudioTrack();
    const sender = fakeSender();
    track.sender = sender;
    track.on(TrackEvent.UpstreamPaused, () => {
      // `LocalParticipant.unpublishTrack` clears the sender synchronously,
      // before its first await, so the clear takes effect inside the emit.
      track.sender = undefined;
    });

    await expect(track.pauseUpstream()).resolves.toBeUndefined();

    // The paused flag was flipped before the event fired, so a listener has
    // already observed it; the guard leaves it in place.
    expect(track.isUpstreamPaused).toBe(true);
    expect(sender.replaceTrack).not.toHaveBeenCalled();
  });
});

describe('resumeUpstream', () => {
  it('replaces the sender track when no listener unpublishes the track', async () => {
    const track = await newAudioTrack();
    const sender = fakeSender();
    track.sender = sender;
    await track.pauseUpstream();
    sender.replaceTrack.mockClear();

    await track.resumeUpstream();

    expect(track.isUpstreamPaused).toBe(false);
    expect(sender.replaceTrack).toHaveBeenCalledOnce();
    expect(sender.replaceTrack).toHaveBeenCalledWith(track.mediaStreamTrack);
  });

  it('resolves without touching the sender when an UpstreamResumed listener unpublishes the track', async () => {
    const track = await newAudioTrack();
    const sender = fakeSender();
    track.sender = sender;
    await track.pauseUpstream();
    sender.replaceTrack.mockClear();
    track.on(TrackEvent.UpstreamResumed, () => {
      track.sender = undefined;
    });

    await expect(track.resumeUpstream()).resolves.toBeUndefined();

    expect(track.isUpstreamPaused).toBe(false);
    expect(sender.replaceTrack).not.toHaveBeenCalled();
  });
});

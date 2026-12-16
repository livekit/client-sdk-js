import {
  FECProtectionLevel,
  FECProtectionMode,
  TrackInfo,
  TrackType,
  type UpdateTrackSettings,
} from '@livekit/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import MockMediaStreamTrack from '../../test/MockMediaStreamTrack';
import { TrackInvalidError } from '../errors';
import { TrackEvent } from '../events';
import RemoteTrackPublication from './RemoteTrackPublication';
import RemoteVideoTrack from './RemoteVideoTrack';
import { Track, VideoQuality } from './Track';
import type { AdaptiveStreamSettings } from './types';

const trackSid = 'TR_video';

function videoPublication() {
  return new RemoteTrackPublication(
    Track.Kind.Video,
    new TrackInfo({ sid: trackSid, type: TrackType.VIDEO }),
    true,
  );
}

function videoTrack(adaptiveStreamSettings?: AdaptiveStreamSettings) {
  return new RemoteVideoTrack(
    new MockMediaStreamTrack(),
    trackSid,
    undefined,
    adaptiveStreamSettings,
  );
}

describe('RemoteTrackPublication FEC protection', () => {
  let pub: RemoteTrackPublication;
  let sent: UpdateTrackSettings[];

  beforeEach(() => {
    pub = videoPublication();
    sent = [];
    pub.on(TrackEvent.UpdateSettings, (settings: UpdateTrackSettings) => sent.push(settings));
  });

  it('defaults to disabled', () => {
    expect(pub.fecProtection).toEqual({ mode: 'disabled' });
  });

  it('omits fec until it is requested', () => {
    pub.setTrack(videoTrack());
    pub.setVideoQuality(VideoQuality.LOW);

    expect(sent).toHaveLength(1);
    expect(sent[0].fec).toBeUndefined();
  });

  it('sends a protection set before subscribing once the track is attached', () => {
    pub.setFecProtection({ mode: 'fixed', level: 'medium' });
    expect(sent).toHaveLength(0);
    expect(pub.fecProtection).toEqual({ mode: 'fixed', level: 'medium' });

    pub.setTrack(videoTrack());

    expect(sent).toHaveLength(1);
    expect(sent[0].trackSids).toEqual([trackSid]);
    expect(sent[0].fec?.mode).toBe(FECProtectionMode.FEC_MODE_FIXED);
    expect(sent[0].fec?.level).toBe(FECProtectionLevel.FEC_LEVEL_MEDIUM);
  });

  it('sends updates and repeats the protection with other settings', () => {
    pub.setTrack(videoTrack());

    pub.setFecProtection({ mode: 'adaptive' });
    pub.setVideoQuality(VideoQuality.LOW);

    expect(sent).toHaveLength(2);
    expect(sent[0].fec?.mode).toBe(FECProtectionMode.FEC_MODE_ADAPTIVE);
    expect(sent[1].fec?.mode).toBe(FECProtectionMode.FEC_MODE_ADAPTIVE);
    expect(sent[1].quality).toBe(VideoQuality.LOW);
  });

  it('sends disabled explicitly', () => {
    pub.setTrack(videoTrack());
    pub.setFecProtection({ mode: 'minimum', level: 'high' });

    pub.setFecProtection({ mode: 'disabled' });

    expect(sent).toHaveLength(2);
    expect(sent[1].fec).toBeDefined();
    expect(sent[1].fec?.mode).toBe(FECProtectionMode.FEC_MODE_DISABLED);
    expect(pub.fecProtection).toEqual({ mode: 'disabled' });
  });

  it('does not send an unchanged protection again', () => {
    pub.setTrack(videoTrack());

    pub.setFecProtection({ mode: 'fixed', level: 'low' });
    pub.setFecProtection({ mode: 'fixed', level: 'low' });
    pub.setFecProtection({ mode: 'fixed', level: 'high' });

    expect(sent.map((s) => s.fec?.level)).toEqual([
      FECProtectionLevel.FEC_LEVEL_LOW,
      FECProtectionLevel.FEC_LEVEL_HIGH,
    ]);
  });

  it.each([
    ['without adaptive stream', undefined],
    ['with adaptive stream', {}],
  ])('sends the protection again for a new subscription %s', (_, adaptiveStreamSettings) => {
    pub.setTrack(videoTrack(adaptiveStreamSettings));
    pub.setFecProtection({ mode: 'minimum', level: 'high' });

    pub.setTrack(undefined);
    sent = [];
    pub.setTrack(videoTrack(adaptiveStreamSettings));

    expect(sent).toHaveLength(1);
    expect(sent[0].fec?.mode).toBe(FECProtectionMode.FEC_MODE_MINIMUM);
    expect(sent[0].fec?.level).toBe(FECProtectionLevel.FEC_LEVEL_HIGH);
  });

  it('does not let callers change the stored protection', () => {
    const protection = { mode: 'fixed', level: 'low' } as const;
    pub.setFecProtection(protection);

    const read = pub.fecProtection;
    (read as { mode: string }).mode = 'adaptive';

    expect(pub.fecProtection).toEqual(protection);
  });

  it('sends every switch in order, so the latest one is in effect', () => {
    pub.setTrack(videoTrack());

    pub.setFecProtection({ mode: 'adaptive' });
    pub.setFecProtection({ mode: 'fixed', level: 'low' });
    pub.setFecProtection({ mode: 'disabled' });

    expect(sent.map((s) => s.fec?.mode)).toEqual([
      FECProtectionMode.FEC_MODE_ADAPTIVE,
      FECProtectionMode.FEC_MODE_FIXED,
      FECProtectionMode.FEC_MODE_DISABLED,
    ]);
  });

  it('ignores protection when the room disables FlexFEC', () => {
    pub.setFlexFecEnabled(false);
    pub.setTrack(videoTrack());
    sent = [];

    pub.setFecProtection({ mode: 'fixed', level: 'high' });

    expect(sent).toHaveLength(0);
    expect(pub.getRequestedFecProtection()).toBeUndefined();
    expect(pub.fecProtection).toEqual({ mode: 'disabled' });
  });

  it('throws for audio tracks', () => {
    const audioPub = new RemoteTrackPublication(
      Track.Kind.Audio,
      new TrackInfo({ sid: 'TR_audio', type: TrackType.AUDIO }),
      true,
    );
    audioPub.on(TrackEvent.UpdateSettings, (settings: UpdateTrackSettings) => sent.push(settings));

    expect(() => audioPub.setFecProtection({ mode: 'adaptive' })).toThrow(TrackInvalidError);
    expect(sent).toHaveLength(0);
  });
});

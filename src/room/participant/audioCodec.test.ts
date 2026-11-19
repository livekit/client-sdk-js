import { ParticipantInfo, ParticipantPermission, TrackInfo } from '@livekit/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { SignalConnectionState } from '../../api/SignalClient';
import { CoreRoom } from '../CoreRoom';
import type { PCTransportManager } from '../PCTransportManager';
import LocalAudioTrack from '../track/LocalAudioTrack';
import { Track } from '../track/Track';
import type { AudioCodec, TrackPublishOptions } from '../track/options';

class Microphone extends EventTarget {
  readonly kind = 'audio';

  readonly id = 'mic';

  enabled = true;

  stop = vi.fn();

  getSettings = () => ({ channelCount: 2 });

  getConstraints = () => ({});
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each<{
  name: string;
  publishDefaults?: TrackPublishOptions;
  options?: TrackPublishOptions;
  codec?: AudioCodec;
  disableRed: boolean;
  prepared?: boolean;
}>([
  {
    name: 'room default',
    publishDefaults: { audioCodec: 'pcma' },
    codec: 'pcma',
    disableRed: true,
  },
  {
    name: 'per-track override',
    publishDefaults: { audioCodec: 'pcma' },
    options: { audioCodec: { codec: 'pcmu' } },
    codec: 'pcmu',
    disableRed: true,
  },
  { name: 'explicit Opus', options: { audioCodec: 'opus' }, disableRed: true },
  { name: 'explicit RED', options: { audioCodec: 'red' }, disableRed: false },
  { name: 'default negotiation', disableRed: false },
  {
    name: 'prepared PCMA',
    options: { audioCodec: 'pcma' },
    codec: 'pcma',
    disableRed: true,
    prepared: true,
  },
  {
    name: 'prepared PCMU',
    options: { audioCodec: { codec: 'pcmu' } },
    codec: 'pcmu',
    disableRed: true,
    prepared: true,
  },
])(
  'sends the expected AddTrack codec for $name',
  async ({ publishDefaults, options, codec, disableRed, prepared }) => {
    vi.stubGlobal('MediaStreamTrack', Microphone);
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: () => ({
        codecs: [
          { mimeType: 'audio/opus' },
          { mimeType: 'audio/PCMA' },
          { mimeType: 'audio/PCMU' },
        ],
      }),
    });

    const participant = new CoreRoom({
      publishDefaults: { audioPreset: { maxBitrate: 24_000, priority: 'low' }, ...publishDefaults },
    }).localParticipant;
    const engine = participant.engine;
    participant.updateInfo(
      new ParticipantInfo({ permission: new ParticipantPermission({ canPublish: true }) }),
    );
    vi.spyOn(engine, 'isClosed', 'get').mockReturnValue(false);
    vi.spyOn(engine.client, 'currentState', 'get').mockReturnValue(SignalConnectionState.CONNECTED);

    const track = new Microphone() as unknown as MediaStreamTrack;
    engine.pcManager = {
      publisher: { getTransceivers: () => [] },
    } as unknown as PCTransportManager;
    const createSender = vi
      .spyOn(engine, 'createSender')
      .mockResolvedValue({ track } as RTCRtpSender);
    vi.spyOn(engine, 'negotiate').mockResolvedValue();
    // The SFU may choose a different codec from the one requested.
    const addTrack = vi
      .spyOn(engine, 'addTrack')
      .mockResolvedValue(new TrackInfo({ sid: 'TR_mic', codecs: [{ mimeType: 'audio/opus' }] }));

    const publish = () => {
      if (!prepared) return participant.publishTrack(track, options);
      const plan = participant.preparePublication(
        { source: Track.Source.Microphone, publishOptions: options },
        () => {},
      );
      expect(plan.canReserve).toBe(false);
      expect(plan.request.simulcastCodecs).toEqual([]);
      plan.skipReservation();
      return plan.attachTrack(new LocalAudioTrack(track));
    };
    const publication = await publish();
    publication.track?.stop();

    const simulcastCodecs = codec ? [expect.objectContaining({ codec, cid: track.id })] : [];
    expect(addTrack).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ simulcastCodecs, disableRed }),
    );
    if (codec) {
      expect(addTrack.mock.calls[0]?.[0]).toMatchObject({ disableDtx: true, stereo: false });
      expect(createSender.mock.calls[0]?.[2]?.[0]).toMatchObject({
        maxBitrate: undefined,
        priority: 'low',
        networkPriority: 'low',
      });
    }
  },
);

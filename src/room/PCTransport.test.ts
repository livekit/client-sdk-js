import { type MediaDescription, parse, write } from 'sdp-transform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PCTransport, {
  applyVideoStartBitrate,
  computeConnectionStartBitrate,
  computeTrackStartBitrate,
  conformBundledCodecFmtp,
  ensureAudioNackAndStereo,
  ensureVideoDDExtension,
  extractStereoAndNackAudioFromOffer,
  findTrackCodecPayload,
  fmtpConfigHasParam,
  isDuplicateAnswer,
  placeholderMidsFromTransceivers,
} from './PCTransport';
import { PCTransportManager } from './PCTransportManager';
import { ddExtensionURI } from './utils';

/** Parse the `key[=value]` pairs of an fmtp config into a comparable set. */
const paramSet = (config: string) => new Set(config.split(';').filter(Boolean));

const fmtpOf = (media: MediaDescription[], mid: string, payload: number) => {
  const m = media.find((section) => `${section.mid}` === mid)!;
  return m.fmtp.find((f) => f.payload === payload)?.config;
};

/** Predicate for conformBundledCodecFmtp based on an explicit set of mids. */
const placeholders = (mids: string[]) => {
  const set = new Set(mids);
  return (m: MediaDescription) => set.has(`${m.mid}`);
};

// One publisher bundle: a published mic + camera (real sends, with msid/ssrc)
// and their pre-populated recvonly placeholders.
const PUBLISHER_SDP = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1 2 3
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=msid:s mic
a=ssrc:1111 cname:a
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;useinbandfec=1;usedtx=1
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:1
a=recvonly
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;useinbandfec=1
m=video 9 UDP/TLS/RTP/SAVPF 49
c=IN IP4 0.0.0.0
a=mid:2
a=sendonly
a=msid:s cam
a=ssrc:2222 cname:b
a=rtpmap:49 H265/90000
a=fmtp:49 level-id=186;profile-id=1;tier-flag=0;tx-mode=SRST
m=video 9 UDP/TLS/RTP/SAVPF 49
c=IN IP4 0.0.0.0
a=mid:3
a=recvonly
a=rtpmap:49 H265/90000
a=fmtp:49 level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST`;

const TWO_VIDEO_SECTIONS = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=msid:PA_remote|camera other-track
a=rtpmap:96 VP8/90000
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=msid:PA_remote|camera camera-cid
a=rtpmap:96 VP8/90000`;

// The same bundle after the screen share is unpublished: `unpublishTrack` sets the
// transceiver to `inactive`, but the section keeps its `a=msid`, so it still matches the
// append-only trackBitrates entry. Only the camera is still sending.
const UNPUBLISHED_SCREEN_SHARE = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:0
a=inactive
a=msid:PA_remote|camera other-track
a=rtpmap:96 VP8/90000
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=msid:PA_remote|camera camera-cid
a=rtpmap:96 VP8/90000`;

// The legacy `addTrack` fallback (no `addTransceiver` support) reuses a transceiver instead
// of creating a sendonly one, so the published camera lands on a `sendrecv` section. Mid 1
// omits the direction attribute entirely, which SDP also defaults to sendrecv. Both send.
const LEGACY_ADD_TRACK_SECTIONS = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:0
a=sendrecv
a=msid:PA_remote|camera camera-cid
a=rtpmap:96 VP8/90000
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:1
a=msid:PA_remote|camera other-track
a=rtpmap:96 VP8/90000`;

describe('video start bitrate', () => {
  it('matches only the section whose msid track ID matches the cid', () => {
    const { media } = parse(TWO_VIDEO_SECTIONS);

    expect(findTrackCodecPayload(media[0], 'camera-cid', 'VP8')).toBeUndefined();
    expect(findTrackCodecPayload(media[1], 'camera-cid', 'VP8')).toBe(96);
    // Section belongs to the track but does not offer the codec.
    expect(findTrackCodecPayload(media[1], 'camera-cid', 'AV1')).toBe(0);
  });

  it('applies the bitrate only to the section it is given', () => {
    const { media } = parse(TWO_VIDEO_SECTIONS);

    applyVideoStartBitrate(media[1], 96, 900);

    expect(fmtpOf(media, '0', 96)).toBeUndefined();
    expect(paramSet(fmtpOf(media, '1', 96)!)).toContain('x-google-start-bitrate=900');
  });

  it('caps camera at 1 Mbps but leaves screen share uncapped', () => {
    const camera = { cid: 'c', codec: 'VP8', maxbr: 3_000 };
    const screenShare = { ...camera, isScreenShare: true };

    expect(computeTrackStartBitrate(camera)).toBe(1_000);
    expect(computeTrackStartBitrate(screenShare)).toBe(2_700);
  });

  it('gives no hint below the 300 kbps target floor', () => {
    expect(computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 299 })).toBeUndefined();
    expect(computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 300 })).toBe(270);
  });

  it('ramps the cap down with connection setup time', () => {
    // A 3 Mbps camera target, so only the cap moves.
    const camera = (ms: number) =>
      computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 3_000 }, ms);

    expect(camera(0)).toBe(1_000);
    expect(camera(471)).toBe(1_000); // unshaped baseline
    expect(camera(1_273)).toBe(1_000); // 1 Mbps link median
    expect(camera(1_500)).toBe(1_000); // the fast anchor
    expect(camera(1_724)).toBe(922); // 1 Mbps link slow attempt
    expect(camera(2_334)).toBe(708); // 500 kbps link median
    expect(camera(2_500)).toBe(650); // midpoint of the ramp
    expect(camera(3_093)).toBe(442); // 300 kbps link fastest attempt
    expect(camera(3_500)).toBe(300); // the slow anchor
    expect(camera(18_131)).toBe(300); // anything slower stays at the floor
  });

  it('keeps the 1 Mbps ceiling without a setup time', () => {
    expect(computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 3_000 }, undefined)).toBe(
      1_000,
    );
  });

  it('still applies 90% of the target under the ramp, and hints at the floor', () => {
    expect(computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 500 }, 2_500)).toBe(450);
    expect(computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 300 }, 3_500)).toBe(270);
  });

  it('leaves screen share uncapped however slow the setup', () => {
    const screenShare = (ms: number) =>
      computeTrackStartBitrate({ cid: 's', codec: 'VP8', maxbr: 3_000, isScreenShare: true }, ms);

    expect(screenShare(1_273)).toBe(2_700);
    expect(screenShare(2_500)).toBe(2_700);
    expect(screenShare(4_061)).toBe(2_700);
  });

  it('applies the setup time to the connection-level value', () => {
    const { media } = parse(TWO_VIDEO_SECTIONS);
    const camera = { cid: 'camera-cid', codec: 'VP8', maxbr: 3_000 };
    const screenShare = { cid: 'other-track', codec: 'VP8', maxbr: 3_000, isScreenShare: true };

    expect(computeConnectionStartBitrate(media, [camera], 1_000)).toBe(1_000);
    expect(computeConnectionStartBitrate(media, [camera], 2_500)).toBe(650);
    // The uncapped screen share still wins the connection-level max on a slow setup.
    expect(computeConnectionStartBitrate(media, [camera, screenShare], 2_500)).toBe(2_700);
  });

  describe('browser effective connection type', () => {
    const withEffectiveType = (effectiveType: string | undefined) =>
      vi.stubGlobal('navigator', { connection: effectiveType ? { effectiveType } : undefined });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // A 3 Mbps camera target, so only the cap moves.
    const camera = (setupTimeMs?: number) =>
      computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 3_000 }, setupTimeMs);

    it('caps 2g and slow-2g at 300 kbps and 3g at 500 kbps', () => {
      withEffectiveType('slow-2g');
      expect(camera(500)).toBe(300);
      withEffectiveType('2g');
      expect(camera(500)).toBe(300);
      withEffectiveType('3g');
      expect(camera(500)).toBe(500);
    });

    it('gives no cap for 4g or without the API', () => {
      withEffectiveType('4g');
      expect(camera(500)).toBe(1_000);
      withEffectiveType(undefined);
      expect(camera(500)).toBe(1_000);
      vi.stubGlobal('navigator', undefined);
      expect(camera(500)).toBe(1_000);
    });

    it('takes the lower of the setup time cap and the effective type cap', () => {
      withEffectiveType('3g');
      expect(camera(2_500)).toBe(500); // setup time alone allows 650
      expect(camera(3_093)).toBe(442); // setup time is lower
      expect(camera()).toBe(500);
    });

    it('still applies 90% of a target below the cap', () => {
      withEffectiveType('3g');
      expect(computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 450 }, 500)).toBe(405);
    });

    it('leaves screen share uncapped', () => {
      withEffectiveType('slow-2g');
      expect(
        computeTrackStartBitrate(
          { cid: 's', codec: 'VP8', maxbr: 3_000, isScreenShare: true },
          500,
        ),
      ).toBe(2_700);
    });
  });

  describe('connection setup time while still connecting', () => {
    beforeEach(() => {
      // The constructor creates its peer connection eagerly; only its event handlers are set.
      vi.stubGlobal('RTCPeerConnection', class {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    const estimate = (transport: PCTransport) =>
      (
        transport as unknown as { connectionSetupTimeEstimateMs(): number | undefined }
      ).connectionSetupTimeEstimateMs();

    it('uses the time elapsed since the join started before the setup time is measured', () => {
      const transport = new PCTransport();
      vi.spyOn(performance, 'now').mockReturnValue(10_000);
      transport.setConnectionStartedAt(7_500);

      expect(estimate(transport)).toBe(2_500);
      expect(
        computeTrackStartBitrate({ cid: 'c', codec: 'VP8', maxbr: 3_000 }, estimate(transport)),
      ).toBe(650);
    });

    it('prefers the measured setup time once known', () => {
      const transport = new PCTransport();
      vi.spyOn(performance, 'now').mockReturnValue(10_000);
      transport.setConnectionStartedAt(7_500);
      transport.setConnectionSetupTime(3_600);

      expect(estimate(transport)).toBe(3_600);
    });

    it('has no estimate without any timing', () => {
      expect(estimate(new PCTransport())).toBeUndefined();
    });
  });

  it('uses one connection-level value: the largest hint across video sections', () => {
    const { media } = parse(TWO_VIDEO_SECTIONS);

    const startBitrate = computeConnectionStartBitrate(media, [
      { cid: 'camera-cid', codec: 'VP8', maxbr: 1_000 },
      { cid: 'other-track', codec: 'VP8', maxbr: 3_000, isScreenShare: true },
    ]);

    expect(startBitrate).toBe(2_700);
  });

  it('ignores registered tracks with no section in the current SDP', () => {
    const { media } = parse(TWO_VIDEO_SECTIONS);

    const startBitrate = computeConnectionStartBitrate(media, [
      { cid: 'camera-cid', codec: 'VP8', maxbr: 1_000 },
      // Stale entry: trackBitrates is append-only and outlives an unpublish.
      { cid: 'unpublished-cid', codec: 'VP8', maxbr: 8_000, isScreenShare: true },
    ]);

    expect(startBitrate).toBe(900);
  });

  it('ignores a section that stopped sending but kept its msid', () => {
    const trackBitrates = [
      { cid: 'camera-cid', codec: 'VP8', maxbr: 1_000 },
      { cid: 'other-track', codec: 'VP8', maxbr: 8_000, isScreenShare: true },
    ];

    // While both send, the uncapped screen share wins the connection-level max.
    expect(computeConnectionStartBitrate(parse(TWO_VIDEO_SECTIONS).media, trackBitrates)).toBe(
      7_200,
    );
    // Once it is unpublished its entry is stale, so only the capped camera counts. Both
    // directions a removed sender can land on are excluded: `inactive` from a sendonly
    // transceiver, `recvonly` from the sendrecv one the addTrack fallback reuses.
    expect(
      computeConnectionStartBitrate(parse(UNPUBLISHED_SCREEN_SHARE).media, trackBitrates),
    ).toBe(900);
    expect(
      computeConnectionStartBitrate(
        parse(UNPUBLISHED_SCREEN_SHARE.replace('a=inactive', 'a=recvonly')).media,
        trackBitrates,
      ),
    ).toBe(900);
  });

  it('gives no connection value when no section maps to a published track', () => {
    const { media } = parse(TWO_VIDEO_SECTIONS);

    expect(computeConnectionStartBitrate(media, [])).toBeUndefined();
  });

  it('counts sendrecv and direction-less sections, which still send local media', () => {
    // The legacy addTrack fallback never produces `sendonly`, so a strict match on it would
    // leave those clients with no hint at all.
    const { media } = parse(LEGACY_ADD_TRACK_SECTIONS);

    expect(
      computeConnectionStartBitrate(media, [{ cid: 'camera-cid', codec: 'VP8', maxbr: 1_000 }]),
    ).toBe(900);
    expect(
      computeConnectionStartBitrate(media, [
        { cid: 'other-track', codec: 'VP8', maxbr: 2_000, isScreenShare: true },
      ]),
    ).toBe(1_800);
  });

  it('leaves the hint unset when only non-sending sections match', () => {
    // Nothing is published, so the one-shot hint must not be consumed on a dead section.
    const { media } = parse(UNPUBLISHED_SCREEN_SHARE);

    expect(
      computeConnectionStartBitrate(media, [
        { cid: 'other-track', codec: 'VP8', maxbr: 8_000, isScreenShare: true },
      ]),
    ).toBeUndefined();
  });
});

describe('createProbeOffer', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('creates no peer connection when the transport closed while it waited', async () => {
    let releaseFirstOffer = () => {};
    const firstOfferReleased = new Promise<void>((resolve) => (releaseFirstOffer = resolve));
    let constructed = 0;
    let offers = 0;
    vi.stubGlobal(
      'RTCPeerConnection',
      class {
        constructor() {
          constructed += 1;
        }

        close() {}

        async createOffer() {
          offers += 1;
          await firstOfferReleased;
          return { type: 'offer', sdp: 'first' };
        }
      },
    );
    const transport = new PCTransport();

    const first = transport.createProbeOffer();
    await vi.waitFor(() => expect(offers).toBe(1));
    const waiting = transport.createProbeOffer();
    transport.close();
    releaseFirstOffer();

    expect(await first).toBe('first');
    expect(await waiting).toBe('');
    expect(constructed).toBe(1);
  });

  it('waits for a negotiation that is between createOffer and setLocalDescription', async () => {
    let releaseFirstOffer = () => {};
    const firstOfferReleased = new Promise<void>((resolve) => (releaseFirstOffer = resolve));
    let version = 0;
    let lastCreatedOffer = '';
    // Like Chrome, accept only the most recently created offer as a local description.
    vi.stubGlobal(
      'RTCPeerConnection',
      class {
        signalingState = 'stable';

        getTransceivers = () => [];

        async createOffer() {
          version += 1;
          const sdp = `v=0\r\no=- 1 ${version} IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n`;
          lastCreatedOffer = sdp;
          if (version === 1) await firstOfferReleased;
          return { type: 'offer', sdp };
        }

        async setLocalDescription(sd: RTCSessionDescriptionInit) {
          if (sd.sdp !== lastCreatedOffer) throw new Error('SDP is modified');
        }
      },
    );
    const transport = new PCTransport();
    transport.onOffer = vi.fn();

    const negotiation = transport.createAndSendOffer();
    await vi.waitFor(() => expect(version).toBe(1));
    const probe = transport.createProbeOffer();
    releaseFirstOffer();

    await expect(negotiation).resolves.toBeUndefined();
    expect(transport.onOffer).toHaveBeenCalledTimes(1);
    expect(await probe).toContain('o=- 1 2 IN');
  });
});

describe('placeholderMidsFromTransceivers', () => {
  const tr = (mid: string | null, track: unknown) =>
    ({ mid, sender: { track } }) as unknown as RTCRtpTransceiver;

  it('includes transceivers with a mid and no outgoing track', () => {
    const mids = placeholderMidsFromTransceivers([
      tr('0', {}), // real send
      tr('1', null), // pre-populated placeholder
      tr('2', null), // reverted after unpublish (msid may linger in SDP, but no track)
      tr(null, null), // not yet negotiated — no mid, excluded
    ]);
    expect(mids).toEqual(new Set(['1', '2']));
  });
});

describe('conformBundledCodecFmtp', () => {
  it('copies opus and H.265 fmtp from real sections onto placeholders', () => {
    const { media } = parse(PUBLISHER_SDP);

    conformBundledCodecFmtp(media, placeholders(['1', '3']));

    expect(fmtpOf(media, '1', 111)).toBe(fmtpOf(media, '0', 111));
    expect(paramSet(fmtpOf(media, '1', 111)!)).toContain('usedtx=1');
    expect(fmtpOf(media, '3', 49)).toBe(fmtpOf(media, '2', 49));
    expect(paramSet(fmtpOf(media, '3', 49)!)).toContain('level-id=186');
  });

  it('never rewrites the real (non-placeholder) sections', () => {
    const { media } = parse(PUBLISHER_SDP);

    conformBundledCodecFmtp(media, placeholders(['1', '3']));

    expect(fmtpOf(media, '0', 111)).toBe('minptime=10;useinbandfec=1;usedtx=1');
    expect(paramSet(fmtpOf(media, '2', 49)!)).toContain('level-id=186');
  });

  it('converges divergent placeholders even when no real section declares the payload', () => {
    // Two placeholders that disagree (a reverted one kept level 186, a fresh one
    // has 180) with no active send present.
    const { media } = parse(`v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 10 11
m=video 9 UDP/TLS/RTP/SAVPF 49
a=mid:10
a=rtpmap:49 H265/90000
a=fmtp:49 level-id=186;profile-id=1;tier-flag=0;tx-mode=SRST
m=video 9 UDP/TLS/RTP/SAVPF 49
a=mid:11
a=rtpmap:49 H265/90000
a=fmtp:49 level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST`);

    conformBundledCodecFmtp(media, placeholders(['10', '11']));

    expect(fmtpOf(media, '10', 49)).toBe(fmtpOf(media, '11', 49));
  });

  it('conforms a reverted section that kept its msid (second-publish case)', () => {
    // The real second publish: a live camera send (level 186), plus the section
    // left over from the first (unpublished) track. Chrome keeps that section's
    // `a=msid`/`a=ssrc` even though it no longer sends, so it must be identified
    // as a placeholder by its transceiver (no track), not by SDP.
    const { media } = parse(`v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 3 4 5
m=video 9 UDP/TLS/RTP/SAVPF 49
a=mid:3
a=sendonly
a=msid:s cam
a=ssrc:9 cname:c
a=rtpmap:49 H265/90000
a=fmtp:49 level-id=186;profile-id=1;tier-flag=0;tx-mode=SRST
m=video 9 UDP/TLS/RTP/SAVPF 49
a=mid:4
a=sendonly
a=msid:s stale
a=ssrc:8 cname:d
a=rtpmap:49 H265/90000
a=fmtp:49 level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST
m=video 9 UDP/TLS/RTP/SAVPF 49
a=mid:5
a=recvonly
a=rtpmap:49 H265/90000
a=fmtp:49 level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST`);

    // mid 4 still has msid/ssrc in the SDP, but its transceiver has no track.
    conformBundledCodecFmtp(media, placeholders(['4', '5']));

    expect(paramSet(fmtpOf(media, '3', 49)!)).toContain('level-id=186'); // real send untouched
    expect(fmtpOf(media, '4', 49)).toBe(fmtpOf(media, '3', 49)); // stale conformed
    expect(fmtpOf(media, '5', 49)).toBe(fmtpOf(media, '3', 49)); // placeholder conformed
  });

  const vp8Bundle = (sendFmtp?: string, placeholderFmtp?: string) =>
    parse(`v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=video 9 UDP/TLS/RTP/SAVPF 96
a=mid:0
a=sendonly
a=msid:s screen
a=ssrc:1 cname:a
a=rtpmap:96 VP8/90000${sendFmtp ? `\na=fmtp:96 ${sendFmtp}` : ''}
m=video 9 UDP/TLS/RTP/SAVPF 96
a=mid:1
a=recvonly
a=rtpmap:96 VP8/90000${placeholderFmtp ? `\na=fmtp:96 ${placeholderFmtp}` : ''}`).media;

  it('adds the fmtp to a placeholder that has none for the payload', () => {
    const media = vp8Bundle('x-google-start-bitrate=1000');

    conformBundledCodecFmtp(media, placeholders(['1']));

    expect(fmtpOf(media, '1', 96)).toBe('x-google-start-bitrate=1000');
  });

  it('removes a placeholder fmtp when the real section has none', () => {
    const media = vp8Bundle(undefined, 'x-google-start-bitrate=1000');

    conformBundledCodecFmtp(media, placeholders(['1']));

    expect(fmtpOf(media, '0', 96)).toBeUndefined();
    expect(fmtpOf(media, '1', 96)).toBeUndefined();
  });

  it('does not add an fmtp for a codec the placeholder does not offer', () => {
    const media = vp8Bundle('x-google-start-bitrate=1000');
    media[1].rtp = [{ payload: 98, codec: 'VP9', rate: 90000 }];

    conformBundledCodecFmtp(media, placeholders(['1']));

    expect(media[1].fmtp ?? []).toEqual([]);
  });
});

describe('fmtpConfigHasParam', () => {
  it('matches a whole `;`-delimited parameter, not a substring', () => {
    // `stereo=1` is a substring of `sprop-stereo=1` — an exact-token match must
    // not treat the latter as declaring the former.
    expect(fmtpConfigHasParam('minptime=10;stereo=1', 'stereo=1')).toBe(true);
    expect(fmtpConfigHasParam('minptime=10;sprop-stereo=1', 'stereo=1')).toBe(false);
    expect(fmtpConfigHasParam('minptime=10;sprop-stereo=1', 'sprop-stereo=1')).toBe(true);
  });

  it('tolerates surrounding whitespace between parameters', () => {
    expect(fmtpConfigHasParam('minptime=10; stereo=1', 'stereo=1')).toBe(true);
  });
});

/** Build a parsed audio media section from its `a=` lines for the munge helpers. */
const audioSection = (rtpmap: string, fmtp: string, mid = '0') =>
  parse(`v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
m=audio 9 UDP/TLS/RTP/SAVPF 111
a=mid:${mid}
${rtpmap}
${fmtp}`).media[0];

describe('ensureAudioNackAndStereo', () => {
  it('adds stereo=1 even when sprop-stereo=1 is already present', () => {
    const media = audioSection(
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;sprop-stereo=1',
    );

    ensureAudioNackAndStereo(media as any, ['all'], []);

    const config = media.fmtp.find((f) => f.payload === 111)!.config;
    expect(paramSet(config)).toContain('stereo=1');
    expect(paramSet(config)).toContain('sprop-stereo=1');
  });

  it('does not add a duplicate stereo=1 when it is already present', () => {
    const media = audioSection('a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;stereo=1');

    ensureAudioNackAndStereo(media as any, ['all'], []);

    const config = media.fmtp.find((f) => f.payload === 111)!.config;
    expect(config.match(/(?:^|;)stereo=1(?:;|$)/g)).toHaveLength(1);
  });

  it('matches the opus codec case-insensitively (RFC 4855)', () => {
    const media = audioSection('a=rtpmap:111 OPUS/48000/2', 'a=fmtp:111 minptime=10');

    ensureAudioNackAndStereo(media as any, ['all'], []);

    expect(paramSet(media.fmtp.find((f) => f.payload === 111)!.config)).toContain('stereo=1');
  });

  it('adds Opus NACK to any section when given all', () => {
    const media = audioSection('a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10');

    ensureAudioNackAndStereo(media as any, [], ['all']);

    expect(media.rtcpFb).toContainEqual({ payload: 111, type: 'nack' });
  });
});

describe('extractStereoAndNackAudioFromOffer', () => {
  const offerWith = (rtpmap: string, fmtp: string) => ({
    type: 'offer' as const,
    sdp: `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
m=audio 9 UDP/TLS/RTP/SAVPF 111
a=mid:0
${rtpmap}
${fmtp}`,
  });

  it('detects sprop-stereo=1 as a whole parameter', () => {
    const { stereoMids } = extractStereoAndNackAudioFromOffer(
      offerWith('a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;sprop-stereo=1'),
    );
    expect(stereoMids).toEqual(['0']);
  });

  it('does not treat plain stereo=1 as sprop-stereo=1', () => {
    const { stereoMids } = extractStereoAndNackAudioFromOffer(
      offerWith('a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;stereo=1'),
    );
    expect(stereoMids).toEqual([]);
  });

  it('matches the opus codec case-insensitively (RFC 4855)', () => {
    const { stereoMids } = extractStereoAndNackAudioFromOffer(
      offerWith('a=rtpmap:111 OPUS/48000/2', 'a=fmtp:111 minptime=10;sprop-stereo=1'),
    );
    expect(stereoMids).toEqual(['0']);
  });
});

// A single peer connection bundle as Chrome offers it: the section our camera sends on, the
// recvonly sections subscribed tracks arrive on, and one that lost AV1 in negotiation.
const SINGLE_PC_OFFER = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1 2
m=video 9 UDP/TLS/RTP/SAVPF 96 45
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=msid:s cam
a=rtpmap:96 VP8/90000
a=rtpmap:45 AV1/90000
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time
a=extmap:11 urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id
m=video 9 UDP/TLS/RTP/SAVPF 96 45
c=IN IP4 0.0.0.0
a=mid:1
a=recvonly
a=rtpmap:96 VP8/90000
a=rtpmap:45 AV1/90000
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:2
a=recvonly
a=rtpmap:96 VP8/90000
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time`;

const sectionOf = (media: MediaDescription[], mid: string) =>
  media.find((section) => `${section.mid}` === mid)!;

const ddOf = (media: MediaDescription[], mid: string) =>
  sectionOf(media, mid).ext?.find((ext) => ext.uri === ddExtensionURI)?.value;

describe('ensureVideoDDExtension', () => {
  it('assigns an id above every extension in the bundle', () => {
    const sdp = parse(SINGLE_PC_OFFER);
    // 11 is the highest in use, across all sections rather than just this one
    expect(ensureVideoDDExtension(sectionOf(sdp.media, '1'), sdp, 0)).toBe(12);
    expect(ddOf(sdp.media, '1')).toBe(12);
  });

  it('reuses the id already chosen for the connection', () => {
    const sdp = parse(SINGLE_PC_OFFER);
    expect(ensureVideoDDExtension(sectionOf(sdp.media, '1'), sdp, 7)).toBe(7);
    expect(ensureVideoDDExtension(sectionOf(sdp.media, '2'), sdp, 7)).toBe(7);
    expect(ddOf(sdp.media, '1')).toBe(7);
    expect(ddOf(sdp.media, '2')).toBe(7);
  });

  it('leaves a section that already carries the extension alone, and reports its id', () => {
    const sdp = parse(`${SINGLE_PC_OFFER}
a=extmap:3 ${ddExtensionURI}`);
    expect(ensureVideoDDExtension(sectionOf(sdp.media, '2'), sdp, 0)).toBe(3);
    expect(sectionOf(sdp.media, '2').ext).toHaveLength(2);
    expect(ddOf(sdp.media, '2')).toBe(3);
  });

  it('adopts the id the browser already advertises rather than inventing a second one', () => {
    // Chrome maps the extension itself on the section it sends AV1 on, but not on recvonly
    // ones. A bundle has to map the URI to one id, so the send section's id has to win over
    // both a fresh id and the cached one.
    const sdp = parse(SINGLE_PC_OFFER);
    sectionOf(sdp.media, '0').ext!.push({ value: 13, uri: ddExtensionURI });

    expect(ensureVideoDDExtension(sectionOf(sdp.media, '1'), sdp, 0)).toBe(13);
    expect(ensureVideoDDExtension(sectionOf(sdp.media, '2'), sdp, 7)).toBe(13);
    expect(ddOf(sdp.media, '1')).toBe(13);
    expect(ddOf(sdp.media, '2')).toBe(13);
  });

  it('steps over the id RFC 8285 reserves', () => {
    const sdp = parse(SINGLE_PC_OFFER);
    sectionOf(sdp.media, '0').ext!.push({ value: 14, uri: 'urn:3gpp:video-orientation' });

    expect(ensureVideoDDExtension(sectionOf(sdp.media, '1'), sdp, 0)).toBe(16);
  });

  it('abandons the cached id once something else stands for it', () => {
    // The id was free when it was picked, then the first section we send on brought the fuller
    // extension set along and claimed it. Reusing it anyway is what makes the browser reject
    // the offer with "a BUNDLE group contains a codec collision for header extension id".
    const sdp = parse(SINGLE_PC_OFFER);
    sectionOf(sdp.media, '0').ext!.push({ value: 12, uri: 'urn:3gpp:video-orientation' });

    expect(ensureVideoDDExtension(sectionOf(sdp.media, '1'), sdp, 12)).toBe(13);
    expect(ddOf(sdp.media, '1')).toBe(13);
  });

  it('leaves the offer alone when the mapped id is contested', () => {
    // Nothing consistent for the whole bundle is available: the extension is mapped to 12 on one
    // section and 12 means something else on another, and the browser's half of the map is not
    // ours to renumber. Losing AV1 beats an offer that cannot be applied at all.
    const sdp = parse(SINGLE_PC_OFFER);
    sectionOf(sdp.media, '0').ext!.push({ value: 12, uri: 'urn:3gpp:video-orientation' });
    sectionOf(sdp.media, '2').ext!.push({ value: 12, uri: ddExtensionURI });

    expect(ensureVideoDDExtension(sectionOf(sdp.media, '1'), sdp, 0)).toBe(0);
    expect(ddOf(sdp.media, '1')).toBeUndefined();
  });

  it('adds the extension to a section that has none', () => {
    const sdp = parse(SINGLE_PC_OFFER);
    const section = sectionOf(sdp.media, '1');
    delete section.ext;
    expect(ensureVideoDDExtension(section, sdp, 0)).toBe(12);
    expect(ddOf(sdp.media, '1')).toBe(12);
  });
});

describe('isDuplicateAnswer', () => {
  it('drops an answer while the same offer is still being answered', () => {
    expect(isDuplicateAnswer(3, 3, 0, 'have-local-offer', false)).toBe(true);
  });

  it('drops a repeat of an unnumbered answer while the first is still applying', () => {
    expect(isDuplicateAnswer(0, 0, 0, 'have-local-offer', false)).toBe(true);
  });

  it('drops an answer for an offer whose answer was already applied', () => {
    expect(isDuplicateAnswer(3, undefined, 3, 'stable', false)).toBe(true);
  });

  it('accepts a retry after a failed apply: nothing in flight, nothing applied', () => {
    expect(isDuplicateAnswer(3, undefined, 2, 'have-local-offer', false)).toBe(false);
  });

  it('accepts the answer for a new offer', () => {
    expect(isDuplicateAnswer(4, undefined, 3, 'have-local-offer', false)).toBe(false);
  });

  it('without an offerId, drops an answer in stable', () => {
    expect(isDuplicateAnswer(0, undefined, 0, 'stable', false)).toBe(true);
  });

  it('without an offerId, accepts the answer to a deferred initial offer', () => {
    expect(isDuplicateAnswer(0, undefined, 0, 'stable', true)).toBe(false);
  });
});

const AUDIO_OFFER_IN_EVERY_DIRECTION = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1 2
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=msid:s mic
a=rtpmap:111 opus/48000/2
a=rtcp-fb:111 transport-cc
a=fmtp:111 minptime=10;useinbandfec=1
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:1
a=recvonly
a=rtpmap:111 opus/48000/2
a=rtcp-fb:111 transport-cc
a=fmtp:111 minptime=10;useinbandfec=1
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:2
a=sendrecv
a=msid:s legacy-mic
a=rtpmap:111 opus/48000/2
a=rtcp-fb:111 transport-cc
a=fmtp:111 minptime=10;useinbandfec=1`;

const MIC_FIRST_OFFER = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=application 9 UDP/DTLS/SCTP webrtc-datachannel
c=IN IP4 0.0.0.0
a=mid:0
a=sctp-port:5000
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=msid:s mic
a=rtpmap:111 opus/48000/2
a=rtcp-fb:111 transport-cc
a=fmtp:111 minptime=10;useinbandfec=1`;

const SERVER_ANSWER = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=-
t=0 0
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtpmap:111 opus/48000/2`;

const opusNackMids = (sdp: string) =>
  parse(sdp)
    .media.filter((media) => media.rtcpFb?.some((fb) => fb.payload === 111 && fb.type === 'nack'))
    .map((media) => `${media.mid}`);

const stubPeerConnectionReturning = (sdp: string, { rejectsMungedLocalDescription = false } = {}) =>
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      signalingState: RTCSignalingState = 'stable';

      localDescription?: RTCSessionDescriptionInit;

      remoteDescription?: RTCSessionDescriptionInit;

      async createOffer() {
        return { type: 'offer' as const, sdp };
      }

      async setLocalDescription(description: RTCSessionDescriptionInit) {
        if (rejectsMungedLocalDescription && description.sdp !== sdp) {
          throw new Error('munged local description rejected');
        }
        this.localDescription = description;
      }

      async setRemoteDescription(description: RTCSessionDescriptionInit) {
        this.remoteDescription = description;
      }

      getTransceivers() {
        return [];
      }
    },
  );

describe('audio NACK negotiation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const publisherOfferSdp = async (mode: ConstructorParameters<typeof PCTransportManager>[0]) => {
    const manager = new PCTransportManager(mode, {});
    let sentSdp = '';
    manager.onPublisherOffer = (offer) => {
      sentSdp = offer.sdp ?? '';
    };
    await manager.publisher.createAndSendOffer();
    return sentSdp;
  };

  it('offers Opus NACK on every audio section with a single peer connection', async () => {
    stubPeerConnectionReturning(AUDIO_OFFER_IN_EVERY_DIRECTION);

    expect(opusNackMids(await publisherOfferSdp('publisher-only'))).toEqual(['0', '1', '2']);
  });

  it.each(['publisher-primary', 'subscriber-primary'] as const)(
    'offers no Opus NACK from a %s publisher',
    async (mode) => {
      stubPeerConnectionReturning(AUDIO_OFFER_IN_EVERY_DIRECTION);

      expect(opusNackMids(await publisherOfferSdp(mode))).toEqual([]);
    },
  );

  it('offers Opus NACK on a mic published before any subscribed audio section, as on React Native', async () => {
    stubPeerConnectionReturning(MIC_FIRST_OFFER);

    expect(opusNackMids(await publisherOfferSdp('publisher-only'))).toEqual(['1']);
  });

  describe('initial offer sent with the join', () => {
    const initialOfferAndTransport = async (
      stubOptions?: Parameters<typeof stubPeerConnectionReturning>[1],
    ) => {
      stubPeerConnectionReturning(AUDIO_OFFER_IN_EVERY_DIRECTION, stubOptions);
      const transport = new PCTransport(undefined, {}, { singlePeerConnection: true });
      return { transport, initial: (await transport.createInitialOffer())! };
    };

    it('applies a reserved camera start bitrate set before the initial offer', async () => {
      const sdp = TWO_VIDEO_SECTIONS.replace('a=sendonly', 'a=recvonly').replace(
        'a=msid:PA_remote|camera other-track',
        '',
      );
      stubPeerConnectionReturning(sdp);
      const transport = new PCTransport(undefined, {}, { singlePeerConnection: true });
      // the engine registers a reservation's start bitrate before it builds the JOIN offer
      transport.setTrackCodecBitrate({ cid: 'camera-cid', codec: 'vp8', maxbr: 3000 });
      const initial = await transport.createInitialOffer();
      expect(initial?.offer.sdp).toContain('x-google-start-bitrate=');
      expect(transport.getLocalDescription()).toBeUndefined();
      const media = parse(initial!.offer.sdp!).media;
      expect(fmtpOf(media, '0', 96)).toBe(fmtpOf(media, '1', 96));
    });

    it('offers Opus NACK on every audio section', async () => {
      const { initial } = await initialOfferAndTransport();

      expect(opusNackMids(initial.offer.sdp ?? '')).toEqual(['0', '1', '2']);
    });

    it('sets the same offer locally that it sent once the answer arrives', async () => {
      const { transport, initial } = await initialOfferAndTransport();

      await transport.setRemoteDescription({ type: 'answer', sdp: SERVER_ANSWER }, initial.offerId);

      expect(transport.getLocalDescription()?.sdp).toBe(initial.offer.sdp);
    });

    it("sets the browser's own offer locally when the munged one is rejected", async () => {
      const { transport, initial } = await initialOfferAndTransport({
        rejectsMungedLocalDescription: true,
      });

      await transport.setRemoteDescription({ type: 'answer', sdp: SERVER_ANSWER }, initial.offerId);

      expect(transport.getLocalDescription()?.sdp).toBe(AUDIO_OFFER_IN_EVERY_DIRECTION);
    });
  });
});

describe('ICE restart offer carried in the resume request', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A transport that has completed one offer/answer exchange, as a resuming session has. */
  const negotiatedTransport = async (
    stubOptions?: Parameters<typeof stubPeerConnectionReturning>[1],
  ) => {
    stubPeerConnectionReturning(AUDIO_OFFER_IN_EVERY_DIRECTION, stubOptions);
    const transport = new PCTransport(undefined, {}, { singlePeerConnection: true });
    const initial = (await transport.createInitialOffer())!;
    await transport.setRemoteDescription({ type: 'answer', sdp: SERVER_ANSWER }, initial.offerId);
    return transport;
  };

  it('offers under a new offer id', async () => {
    const transport = await negotiatedTransport();

    const restart = await transport.createIceRestartOffer();

    expect(restart?.offerId).toBe(2);
    expect(transport.restartingIce).toBe(true);
  });

  /**
   * The point of carrying the offer in the resume request: the credentials in use stay valid
   * until the server has answered, and the ICE servers from the reconnect response are applied
   * before gathering starts.
   */
  it('does not apply the offer locally until the answer arrives', async () => {
    const transport = await negotiatedTransport();
    const beforeRestart = transport.getLocalDescription()?.sdp;

    const restart = (await transport.createIceRestartOffer())!;
    expect(transport.getLocalDescription()?.sdp).toBe(beforeRestart);

    await transport.setRemoteDescription({ type: 'answer', sdp: SERVER_ANSWER }, restart.offerId);
    expect(transport.getLocalDescription()?.sdp).toBe(restart.offer.sdp);
  });

  it('leaves the offer undelivered once discarded, so a later answer cannot apply it', async () => {
    const transport = await negotiatedTransport();
    const restart = (await transport.createIceRestartOffer())!;
    const beforeRestart = transport.getLocalDescription()?.sdp;

    transport.discardPendingLocalOffer();
    await transport.setRemoteDescription({ type: 'answer', sdp: SERVER_ANSWER }, restart.offerId);

    expect(transport.getLocalDescription()?.sdp).toBe(beforeRestart);
  });

  // nothing to restart on top of: the caller falls back to restarting ICE over the signal channel
  it('declines before anything has been negotiated', async () => {
    stubPeerConnectionReturning(AUDIO_OFFER_IN_EVERY_DIRECTION);
    const transport = new PCTransport(undefined, {}, { singlePeerConnection: true });

    expect(await transport.createIceRestartOffer()).toBeUndefined();
  });

  it('declines while an offer is already in flight', async () => {
    const transport = await negotiatedTransport();
    const pc = (transport as unknown as { _pc: { signalingState: RTCSignalingState } })._pc;
    pc.signalingState = 'have-local-offer';

    expect(await transport.createIceRestartOffer()).toBeUndefined();
  });
});

describe('waitForNewIceSession', () => {
  type Pair = { id: string; localUfrag?: string };

  /** A peer connection stuck in whatever states and nominated pair the test sets. */
  class FakePC {
    connectionState: RTCPeerConnectionState = 'connected';

    iceConnectionState: RTCIceConnectionState = 'connected';

    signalingState: RTCSignalingState = 'stable';

    onconnectionstatechange: (() => void) | null = null;

    oniceconnectionstatechange: (() => void) | null = null;

    pair: Pair | undefined = { id: 'old', localUfrag: 'ufrag-old' };

    /** ufrag of the local description; an ICE restart offer or answer changes it */
    ufrag = 'ufrag-old';

    get localDescription() {
      return { sdp: `v=0\r\na=ice-ufrag:${this.ufrag}\r\na=ice-pwd:x\r\n` };
    }

    async getStats() {
      const report = new Map<string, Record<string, unknown>>();
      if (this.pair) {
        report.set('T', { type: 'transport', id: 'T', selectedCandidatePairId: this.pair.id });
        report.set(this.pair.id, {
          type: 'candidate-pair',
          id: this.pair.id,
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'local',
        });
        report.set('local', { type: 'local-candidate', usernameFragment: this.pair.localUfrag });
      }
      return report;
    }

    /** the restart offer is applied locally and a pair of the new generation gets selected */
    restartTo(pair: Pair) {
      this.ufrag = 'ufrag-new';
      this.pair = pair;
    }

    setConnectionState(state: RTCPeerConnectionState) {
      this.connectionState = state;
      this.onconnectionstatechange?.();
    }

    close() {}
  }

  let originalRTCPeerConnection: unknown;
  let pc: FakePC;
  let transport: PCTransport;

  beforeEach(() => {
    originalRTCPeerConnection = globalThis.RTCPeerConnection;
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePC;
    vi.useFakeTimers();
    transport = new PCTransport();
    pc = (transport as unknown as { _pc: FakePC })._pc;
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection =
      originalRTCPeerConnection;
  });

  /** starts the wait against a snapshot of the current session */
  const startWait = async () => {
    const before = await transport.getIceSession();
    return { wait: transport.waitForNewIceSession(before, 2000) };
  };

  it('snapshots the ufrag of the local description and of the selected pair', async () => {
    expect(await transport.getIceSession()).toEqual({
      localUfrag: 'ufrag-old',
      pairUfrag: 'ufrag-old',
    });
    pc.pair = undefined;
    expect(await transport.getIceSession()).toEqual({ localUfrag: 'ufrag-old' });
  });

  it('ends on a transition onto a pair of the new generation', async () => {
    const { wait } = await startWait();
    pc.setConnectionState('connecting');
    pc.restartTo({ id: 'new', localUfrag: 'ufrag-new' });
    pc.setConnectionState('connected');
    // no poll interval passes: the state change itself ends the wait
    await vi.advanceTimersByTimeAsync(0);
    expect(await wait).toBe('transition');
  });

  it('ends on a selected pair of the new generation without any state change', async () => {
    const { wait } = await startWait();
    await vi.advanceTimersByTimeAsync(300);
    pc.restartTo({ id: 'new', localUfrag: 'ufrag-new' });
    await vi.advanceTimersByTimeAsync(100);
    expect(await wait).toBe('new-pair');
  });

  it('ignores the old pair dropping and recovering before the restart', async () => {
    const { wait } = await startWait();
    pc.setConnectionState('disconnected');
    pc.setConnectionState('connected');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await wait).toBe('timeout');
  });

  it('ignores the old pair recovering after the restart offer is applied', async () => {
    pc.connectionState = 'disconnected';
    const { wait } = await startWait();
    // the offer is set locally at once; the pair that comes back is the old generation's
    pc.restartTo({ id: 'old', localUfrag: 'ufrag-old' });
    pc.setConnectionState('connected');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await wait).toBe('timeout');
  });

  it('ignores a switch to another pair of the old generation', async () => {
    const { wait } = await startWait();
    pc.restartTo({ id: 'other-old', localUfrag: 'ufrag-old' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await wait).toBe('timeout');
  });

  it('times out when the stats carry no username fragment to tell the generation by', async () => {
    pc.pair = { id: 'old' };
    const { wait } = await startWait();
    pc.setConnectionState('connecting');
    pc.restartTo({ id: 'new' });
    pc.setConnectionState('connected');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await wait).toBe('timeout');
  });

  it('times out while the old pair still carries the connection', async () => {
    const { wait } = await startWait();
    let settled = false;
    wait.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await wait).toBe('timeout');
  });

  it('does not end on a new pair while the connection is not connected', async () => {
    const { wait } = await startWait();
    pc.connectionState = 'connecting';
    pc.restartTo({ id: 'new', localUfrag: 'ufrag-new' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await wait).toBe('timeout');
  });
});

describe('trackless outgoing microphone codec settings', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('preserves the reserved microphone answer and conforms receive placeholders to it', async () => {
    const incoming = { mid: '1', sender: { track: null } } as unknown as RTCRtpTransceiver;
    const outgoing = { mid: '0', sender: { track: null } } as unknown as RTCRtpTransceiver;
    let applied = '';
    vi.stubGlobal(
      'RTCPeerConnection',
      class {
        signalingState = 'have-local-offer';

        getTransceivers() {
          return [incoming, outgoing];
        }

        async setRemoteDescription(description: RTCSessionDescriptionInit) {
          applied = description.sdp!;
        }
      },
    );
    const transport = new PCTransport();
    transport.reserveSender(outgoing);
    // Put receive defaults first: treating every trackless sender as a placeholder
    // would otherwise overwrite the microphone's negotiated Opus configuration.
    const parsed = parse(PUBLISHER_SDP);
    const mic = parsed.media.find((m) => `${m.mid}` === '0')!;
    mic.fmtp.find((f) => f.payload === 111)!.config = 'minptime=10;stereo=1;usedtx=1';
    parsed.media = [parsed.media[1], parsed.media[0], ...parsed.media.slice(2)];
    await transport.setRemoteDescription({ type: 'answer', sdp: write(parsed) }, 1);
    const answer = parse(applied).media;
    expect(paramSet(fmtpOf(answer, '0', 111)!)).toContain('stereo=1');
    expect(paramSet(fmtpOf(answer, '0', 111)!)).toContain('usedtx=1');
    expect(fmtpOf(answer, '1', 111)).toBe(fmtpOf(answer, '0', 111));
    transport.releaseSender(outgoing);
    expect(placeholderMidsFromTransceivers([incoming, outgoing])).toEqual(new Set(['0', '1']));
  });
});

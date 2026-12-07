import { Encryption_Type, ParticipantInfo, TrackInfo, TrackType } from '@livekit/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConnectionState, Room } from '../room/Room';
import { EngineEvent, RoomEvent } from '../room/events';
import MockMediaStreamTrack from '../test/MockMediaStreamTrack';
import { ExternalE2EEKeyProvider } from './KeyProvider';

/**
 * The server sends `trackInfo.encryption`. The worker must decrypt a remote track exactly when the
 * SDK reports it as encrypted, also when a participant update changes it after the subscription.
 */

let trackCount = 0;

/** A connected e2ee room with a shared key and the real e2ee worker. The test plays the server. */
async function setup() {
  // happy-dom has no WebRTC: fake insertable streams so that `E2EEManager.setup` does not throw
  (window as any).RTCRtpSender ??= class {};
  (window as any).RTCRtpSender.prototype.createEncodedStreams = () => {};

  // happy-dom has no `Worker`: connect the manager to the worker module imported in `beforeAll`.
  // Both sides share one logger, so `setLogLevel` and `log` are not forwarded.
  const worker = {
    onmessage: null as ((ev: { data: unknown }) => void) | null,
    postMessage: (msg: { kind: string }) => {
      if (msg.kind !== 'setLogLevel') {
        (globalThis.onmessage as any)({ data: msg });
      }
    },
    terminate: () => {},
  };
  globalThis.postMessage = (msg: { kind: string }) => {
    if (msg.kind !== 'log') {
      worker.onmessage?.({ data: msg });
    }
  };

  const keyProvider = new ExternalE2EEKeyProvider();
  const room = new Room({ encryption: { keyProvider, worker: worker as unknown as Worker } });
  room.state = ConnectionState.Connected;
  await keyProvider.setKey('shared key');

  const trackSid = `TR_${++trackCount}`;
  let version = 0;

  const sendTrackInfo = (encryption: Encryption_Type, sid = trackSid) =>
    room.engine.emit(EngineEvent.ParticipantUpdate, [
      new ParticipantInfo({
        sid: 'PA_alice',
        identity: 'alice',
        version: ++version,
        tracks: [
          new TrackInfo({
            sid,
            type: TrackType.AUDIO,
            mimeType: 'audio/opus',
            encryption,
          }),
        ],
      }),
    ]);

  // Stands in for `RTCRtpReceiver`: the test enqueues frames on `readable`, and what the worker
  // writes to `writable` goes to the decoder.
  let network!: ReadableStreamDefaultController<RTCEncodedAudioFrame>;
  const decoder: RTCEncodedAudioFrame[] = [];
  const encodedStreams = () => ({
    readable: new ReadableStream({
      start: (controller) => {
        network = controller;
      },
    }),
    writable: new WritableStream({
      write: (frame) => {
        decoder.push(frame);
      },
    }),
  });
  const receiver = { createEncodedStreams: encodedStreams };

  const sendMedia = (sid = trackSid) => {
    const track = new MockMediaStreamTrack();
    track.id = sid;
    track.kind = 'audio';
    const stream = {
      id: `PA_alice|${sid}`,
      getTracks: () => [track],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    room.engine.emit(EngineEvent.MediaTrackAdded, track as any, stream as any, receiver as any);
  };

  const encryptionErrors: Error[] = [];
  room.on(RoomEvent.EncryptionError, (error) => encryptionErrors.push(error));

  /** Sends an unencrypted frame. Returns whether it reaches the decoder rather than being dropped. */
  const plaintextFramePlays = async () => {
    const played = decoder.length;
    const dropped = encryptionErrors.length;
    const frame = { data: new Uint8Array(32).buffer, timestamp: 0, getMetadata: () => ({}) };
    network.enqueue(frame as unknown as RTCEncodedAudioFrame);
    await vi.waitFor(() =>
      expect(decoder.length + encryptionErrors.length).toBeGreaterThan(played + dropped),
    );
    return decoder.length > played;
  };

  const alice = () => room.getParticipantByIdentity('alice')!;
  const publication = () => alice().trackPublications.get(trackSid)!;

  return {
    room,
    trackSid,
    sendTrackInfo,
    sendMedia,
    encodedStreams,
    plaintextFramePlays,
    alice,
    publication,
  };
}

describe('the encryption state of a remote track', () => {
  const originalPostMessage = globalThis.postMessage;

  beforeAll(async () => {
    // makes the worker set `self.onrtctransform`, which a test calls in place of the browser
    (self as any).RTCTransformEvent = class {};
    // sets `globalThis.onmessage`, like `self.onmessage` in a real worker
    await import('./worker/e2ee.worker');
  });

  afterAll(() => {
    globalThis.postMessage = originalPostMessage;
  });

  it('drops unencrypted frames on an encrypted track', async () => {
    const { sendTrackInfo, sendMedia, plaintextFramePlays, alice, publication } = await setup();

    sendTrackInfo(Encryption_Type.GCM);
    sendMedia();

    expect(await plaintextFramePlays()).toBe(false);
    expect(publication().isEncrypted).toBe(true);
    expect(alice().isEncrypted).toBe(true);
  });

  it('decrypts a subscribed track once an update marks it as encrypted', async () => {
    const { sendTrackInfo, sendMedia, plaintextFramePlays, alice, publication } = await setup();

    sendTrackInfo(Encryption_Type.GCM);
    sendTrackInfo(Encryption_Type.NONE);
    sendMedia();
    // the track is marked unencrypted, so its plaintext plays
    expect(await plaintextFramePlays()).toBe(true);

    sendTrackInfo(Encryption_Type.GCM);
    // the worker applies the update from its async message queue
    await new Promise((resolve) => setTimeout(resolve));

    expect(await plaintextFramePlays()).toBe(false);
    expect(publication().isEncrypted).toBe(true);
    expect(alice().isEncrypted).toBe(true);
  });

  it('keeps a state that reaches the worker before the script transform', async () => {
    const { trackSid, encodedStreams, plaintextFramePlays } = await setup();
    const setEncrypted = (encrypted: boolean) =>
      (globalThis.onmessage as any)({
        data: {
          kind: 'setEncrypted',
          data: { participantIdentity: 'alice', trackId: trackSid, encrypted },
        },
      });

    setEncrypted(false);
    setEncrypted(true);
    // the transform options carry the older state from the time of the subscription
    (self as any).onrtctransform({
      transformer: {
        ...encodedStreams(),
        options: {
          kind: 'decode',
          participantIdentity: 'alice',
          trackId: trackSid,
          hasPacketTrailer: false,
          encrypted: false,
        },
      },
    });

    expect(await plaintextFramePlays()).toBe(false);
  });

  it('applies an update on a reused receiver whose subscription a resume delays', async () => {
    const { room, sendTrackInfo, sendMedia, plaintextFramePlays } = await setup();
    sendTrackInfo(Encryption_Type.NONE);
    sendMedia();
    expect(await plaintextFramePlays()).toBe(true);

    // during a signal resume, a new track arrives on the same receiver. The room stays connected,
    // so the track is added at once, but `TrackSubscribed` is buffered.
    (room as any).isResuming = true;
    const reusedSid = `TR_${++trackCount}`;
    sendTrackInfo(Encryption_Type.NONE, reusedSid);
    sendMedia(reusedSid);
    sendTrackInfo(Encryption_Type.GCM, reusedSid);

    (room as any).isResuming = false;
    room.engine.emit(EngineEvent.SignalResumed);
    await new Promise((resolve) => setTimeout(resolve));

    expect(await plaintextFramePlays()).toBe(false);
  });

  it('emits ParticipantEncryptionStatusChanged when participant.isEncrypted changes', async () => {
    const { room, sendTrackInfo, alice } = await setup();
    const reported: boolean[] = [];
    room.on(RoomEvent.ParticipantEncryptionStatusChanged, (encrypted) => reported.push(encrypted));

    sendTrackInfo(Encryption_Type.GCM);
    await vi.waitFor(() => expect(reported).toEqual([true]));

    sendTrackInfo(Encryption_Type.NONE);
    expect(alice().isEncrypted).toBe(false);
    expect(reported).toEqual([true, false]);

    // an update that changes nothing emits nothing
    sendTrackInfo(Encryption_Type.NONE);
    expect(reported).toEqual([true, false]);
  });
});

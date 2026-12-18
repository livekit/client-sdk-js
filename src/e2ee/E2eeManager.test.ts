import { Encryption_Type, TrackInfo } from '@livekit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogLevel, getWorkerLogLevelListenerCount, setLogLevel, workerLogger } from '../logger';
import { Room } from '../room/Room';
import { ParticipantEvent, RoomEvent } from '../room/events';
import { Track } from '../room/track/Track';
import type { VideoCodec } from '../room/track/options';
import { subscribeToEvents } from '../utils/subscribeToEvents';
import { E2EEManager } from './E2eeManager';
import { BaseKeyProvider, ExternalE2EEKeyProvider } from './KeyProvider';
import { type E2EEManagerCallbacks, EncryptionEvent, KeyProviderEvent } from './events';
import type { KeyProviderOptions, RatchetResult } from './types';
import { createKeyMaterialFromString } from './utils';

/**
 * Install just enough of the DOM to let isE2EESupported() return true so
 * setup() doesn't throw.
 */
function installE2EEShims() {
  const w = window as unknown as Record<string, any>;
  if (typeof w.RTCRtpSender === 'undefined') {
    w.RTCRtpSender = class {};
  }
  w.RTCRtpSender.prototype.createEncodedStreams = () => {};
}

class FakeWorker {
  postMessage = vi.fn();

  onmessage: ((ev: MessageEvent) => void) | null = null;

  onerror: unknown = null;

  levelMessages(): LogLevel[] {
    return this.postMessage.mock.calls
      .map(([m]) => m)
      .filter((m: any) => m?.kind === 'setLogLevel')
      .map((m: any) => m.data.level);
  }
}

function makeManager() {
  installE2EEShims();
  const room = new Room();
  const worker = new FakeWorker();
  const manager = new E2EEManager(
    { keyProvider: new BaseKeyProvider({ sharedKey: true }), worker: worker as unknown as Worker },
    false,
  );
  return { room, worker, manager };
}

describe('E2EEManager log-level listener lifecycle', () => {
  const startingLevel = workerLogger.getLevel();
  const startingCount = getWorkerLogLevelListenerCount();

  afterEach(() => {
    setLogLevel(startingLevel);
  });

  it('forwards level changes to the worker while subscribed', () => {
    const { room, worker, manager } = makeManager();
    manager.setup(room);
    worker.postMessage.mockClear();

    setLogLevel(LogLevel.debug);

    expect(worker.levelMessages()).toEqual([LogLevel.debug]);
    manager.dispose();
  });

  it('dispose() removes the listener and stops forwarding', () => {
    const { room, worker, manager } = makeManager();
    manager.setup(room);
    manager.dispose();
    worker.postMessage.mockClear();

    setLogLevel(LogLevel.warn);

    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(getWorkerLogLevelListenerCount()).toBe(startingCount);
  });

  it('re-setup with a new room does not stack listeners', () => {
    const { worker, manager } = makeManager();
    const roomA = new Room();
    const roomB = new Room();
    manager.setup(roomA);
    const countAfterFirst = getWorkerLogLevelListenerCount();
    manager.setup(roomB);
    expect(getWorkerLogLevelListenerCount()).toBe(countAfterFirst);

    worker.postMessage.mockClear();
    setLogLevel(LogLevel.debug);
    expect(worker.levelMessages()).toEqual([LogLevel.debug]); // exactly one delivery

    manager.dispose();
  });

  it('dispose() is idempotent', () => {
    const { room, manager } = makeManager();
    manager.setup(room);
    manager.dispose();
    manager.dispose();
    expect(getWorkerLogLevelListenerCount()).toBe(startingCount);
  });

  it('dispose() rejects pending encrypt/decrypt futures and clears both maps', async () => {
    const { room, manager } = makeManager();
    manager.setup(room);

    const encrypting = manager.encryptData(new Uint8Array([1, 2, 3]) as any);
    const decrypting = manager.handleEncryptedData(
      new Uint8Array([4, 5, 6]) as any,
      new Uint8Array([7, 8, 9]) as any,
      'peer',
      0,
    );

    const priv = manager as unknown as {
      encryptDataRequests: Map<string, unknown>;
      decryptDataRequests: Map<string, unknown>;
    };
    expect(priv.encryptDataRequests.size).toBe(1);
    expect(priv.decryptDataRequests.size).toBe(1);

    manager.dispose();

    await expect(encrypting).rejects.toThrow(/disposed/);
    await expect(decrypting).rejects.toThrow(/disposed/);
    expect(priv.encryptDataRequests.size).toBe(0);
    expect(priv.decryptDataRequests.size).toBe(0);

    // Second dispose while maps are empty must not throw.
    expect(() => manager.dispose()).not.toThrow();
  });
});

/**
 * GC-path test. Flaky by construction — FinalizationRegistry callbacks are
 * best-effort. Skipped unless vitest is run with `--expose-gc`:
 *
 *   NODE_OPTIONS="--expose-gc" pnpm exec vitest run src/e2ee/E2eeManager.test.ts
 *
 * Deliberately bypasses `manager.setup(room)`. `new Room()` on its own is not
 * collectable in this test environment (device-change listeners, timers), and
 * that leak is not what this test is about — it would only mask what we
 * actually want to verify: that the log-level listener wiring holds nothing
 * strongly.
 */
describe('E2EEManager worker errors', () => {
  it('emits an Error built from the plain object that the worker posts', () => {
    const { room, worker, manager } = makeManager();
    manager.setup(room);
    const onError = vi.fn();
    manager.on(EncryptionEvent.EncryptionError, onError);

    const data = {
      error: { name: 'Error', message: 'InvalidKey: no key', stack: 'stack from the worker' },
      participantIdentity: 'alice',
    };
    worker.onmessage!({ data: { kind: 'error', data } } as MessageEvent);

    const [error, identity] = onError.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('InvalidKey: no key');
    expect(error.stack).toBe('stack from the worker');
    expect(identity).toBe('alice');
    manager.dispose();
  });
});

describe('E2EEManager GC cleanup', () => {
  const startingLevel = workerLogger.getLevel();

  beforeEach(() => {
    installE2EEShims();
  });

  afterEach(() => {
    setLogLevel(startingLevel);
  });

  it.skipIf(!(globalThis as any).gc)(
    'releases the log-level listener when the manager is garbage collected',
    async () => {
      const before = getWorkerLogLevelListenerCount();

      // Construct + subscribe in an IIFE so nothing lives on the test's stack.
      // Direct call to the private subscription — no Room, no leaky graph.
      const managerRef = ((): WeakRef<E2EEManager> => {
        const worker = new FakeWorker();
        const manager = new E2EEManager(
          {
            keyProvider: new BaseKeyProvider({ sharedKey: true }),
            worker: worker as unknown as Worker,
          },
          false,
        );
        (manager as unknown as { subscribeToLogLevelChanges(): void }).subscribeToLogLevelChanges();
        expect(getWorkerLogLevelListenerCount()).toBe(before + 1);
        return new WeakRef(manager);
      })();

      // Full major GC + macrotask yield in a loop, with allocation pressure to
      // force the major sweep FinalizationRegistry needs.
      //
      // Crucial: do NOT call `managerRef.deref()` inside the loop. Per spec,
      // `WeakRef.prototype.deref` keeps the referent alive until the end of the
      // current job — calling it in the check would pin the manager forever.
      // Read the listener count (which does not touch the referent) instead.
      const gc = (globalThis as any).gc as (opts?: { type?: 'major'; execution?: 'sync' }) => void;
      for (let i = 0; i < 50; i++) {
        // eslint-disable-next-line no-void
        void new Array(100_000).fill({ i });
        gc({ type: 'major', execution: 'sync' });
        await new Promise((r) => setImmediate(r));
        if (getWorkerLogLevelListenerCount() === before) break;
      }

      // Diagnostic: separate "manager wasn't collected" from "FR didn't fire".
      expect(managerRef.deref(), 'manager was not collected — strong ref leaked').toBeUndefined();
      expect(getWorkerLogLevelListenerCount()).toBe(before);
    },
  );
});

describe('E2EEManager sender codec seeding', () => {
  function publishVideo(videoCodec: VideoCodec | undefined) {
    const { room, worker, manager } = makeManager();
    room.localParticipant.identity = 'me';
    manager.setup(room);

    const sender = {
      createEncodedStreams: () => ({
        readable: new ReadableStream(),
        writable: new WritableStream(),
      }),
    } as unknown as RTCRtpSender;
    const track = {
      isLocal: true,
      kind: Track.Kind.Video,
      mediaStreamID: 'ms1',
      publishOptions: { videoCodec },
    };

    room.localParticipant.emit(ParticipantEvent.LocalSenderCreated, sender, track as any);
    manager.dispose();

    return worker.postMessage.mock.calls.map(([m]) => m).find((m: any) => m?.kind === 'encode');
  }

  it('seeds the publish codec for h264', () => {
    expect(publishVideo('h264')?.data.codec).toBe('h264');
  });

  it('seeds the publish codec for h265', () => {
    expect(publishVideo('h265')?.data.codec).toBe('h265');
  });

  it('leaves vp8 unseeded so byte detection still decides', () => {
    const encode = publishVideo('vp8');
    expect(encode).toBeDefined();
    expect(encode.data.codec).toBeUndefined();
  });
});

describe('E2EEManager receiver setup', () => {
  function subscribe(
    kind: Track.Kind,
    mimeType: string,
    receiver: Partial<RTCRtpReceiver> = {
      createEncodedStreams: () => ({
        readable: new ReadableStream(),
        writable: new WritableStream(),
      }),
    } as unknown as RTCRtpReceiver,
  ) {
    const { room, worker, manager } = makeManager();
    manager.setup(room);
    const onError = vi.fn();
    manager.on(EncryptionEvent.EncryptionError, onError);

    const track = { kind, receiver, mediaStreamID: 'ms1', stop: vi.fn() };
    const pub = {
      track: track as unknown,
      trackSid: 'TR_alice',
      trackInfo: new TrackInfo({ sid: 'TR_alice', mimeType, encryption: Encryption_Type.GCM }),
      setTrack: vi.fn(),
      setSubscribed: vi.fn(),
    };
    room.emit(RoomEvent.TrackSubscribed, track as any, pub as any, { identity: 'alice' } as any);

    const decode = worker.postMessage.mock.calls
      .map(([m]) => m)
      .find((m: any) => m?.kind === 'decode');
    return { manager, track, pub, onError, decode };
  }

  it.each([
    { kind: Track.Kind.Audio, mimeType: '' },
    { kind: Track.Kind.Video, mimeType: '' },
    { kind: Track.Kind.Video, mimeType: 'vp8' },
  ])(
    'decrypts $kind with mimeType "$mimeType" without a codec hint',
    async ({ kind, mimeType }) => {
      const { manager, pub, onError, decode } = subscribe(kind, mimeType);
      await Promise.resolve();

      expect(decode?.data).toMatchObject({ participantIdentity: 'alice', encrypted: true });
      expect(decode.data.codec).toBeUndefined();
      expect(pub.setTrack).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      manager.dispose();
    },
  );

  it('drops the track and reports an EncryptionError when the receiver cannot be set up', async () => {
    const receiver = {
      createEncodedStreams: () => {
        throw new Error('streams already created');
      },
    } as unknown as RTCRtpReceiver;
    const { manager, track, pub, onError } = subscribe(Track.Kind.Video, 'video/vp8', receiver);
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());

    expect(track.stop).toHaveBeenCalled();
    expect(pub.setTrack).toHaveBeenCalledWith(undefined);
    expect(pub.setSubscribed).toHaveBeenCalledWith(false);
    const [error, identity] = onError.mock.calls[0];
    expect(error.message).toContain('TR_alice');
    expect(identity).toBe('alice');
    manager.dispose();
  });

  it('keeps a replacement track when the failed setup settles after it', async () => {
    const receiver = {
      createEncodedStreams: () => {
        throw new Error('streams already created');
      },
    } as unknown as RTCRtpReceiver;
    const { manager, track, pub, onError } = subscribe(Track.Kind.Video, 'video/vp8', receiver);
    pub.track = { kind: Track.Kind.Video };
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());

    expect(track.stop).not.toHaveBeenCalled();
    expect(pub.setTrack).not.toHaveBeenCalled();
    expect(pub.setSubscribed).not.toHaveBeenCalled();
    manager.dispose();
  });
});

describe('E2EEManager local encryption state', () => {
  it('posts the local state from setLocalParticipantCryptorEnabled', () => {
    // Create a manager with a worker that records its messages
    const { room, worker, manager } = makeManager();
    manager.setup(room);

    // Enable encryption for the local participant
    manager.setLocalParticipantCryptorEnabled(true);

    // The worker got an enable message that is marked as local
    expect(worker.postMessage).toHaveBeenCalledWith({
      kind: 'enable',
      data: { enabled: true, participantIdentity: '', local: true },
    });

    manager.dispose();
  });

  it('posts the local state from the deprecated setParticipantCryptorEnabled', () => {
    // Create a manager with a worker that records its messages
    const { room, worker, manager } = makeManager();
    manager.setup(room);

    // Enable encryption with the deprecated method, which ignores the identity
    manager.setParticipantCryptorEnabled(true, 'someone-else'); /* <-- DIFFERENCE */

    // The worker got an enable message that is marked as local
    expect(worker.postMessage).toHaveBeenCalledWith({
      kind: 'enable',
      data: { enabled: true, participantIdentity: '', local: true },
    });

    manager.dispose();
  });

  it('emits the local status once when the worker confirms the same state twice', async () => {
    // Create a manager with a worker that records its messages
    const { room, worker, manager } = makeManager();
    manager.setup(room);
    const managerEvents = subscribeToEvents<E2EEManagerCallbacks>(manager, [
      EncryptionEvent.ParticipantEncryptionStatusChanged,
    ]);
    const workerReplies = worker.onmessage as (ev: { data: unknown }) => void;

    // The worker confirms that local encryption is enabled
    workerReplies({
      data: { kind: 'enable', data: { enabled: true, participantIdentity: '', local: true } },
    });

    // The manager reports the new status
    const enabled = await managerEvents.waitFor(EncryptionEvent.ParticipantEncryptionStatusChanged);
    expect(enabled).toStrictEqual(true);

    // The worker confirms the same state again, as it does after the room connects
    workerReplies({
      data: { kind: 'enable', data: { enabled: true, participantIdentity: 'me', local: true } },
    });

    // The manager does not report the status a second time
    expect(
      managerEvents.areThereBufferedEvents(EncryptionEvent.ParticipantEncryptionStatusChanged),
    ).toStrictEqual(false);

    manager.dispose();
  });
});

describe('E2EEManager key posting', () => {
  class TestKeyProvider extends BaseKeyProvider {
    async setKey(passphrase: string, keyIndex: number, participantIdentity?: string) {
      this.onSetEncryptionKey(
        await createKeyMaterialFromString(passphrase),
        participantIdentity,
        keyIndex,
      );
    }
  }

  function makeKeyManager(options: Partial<KeyProviderOptions>) {
    installE2EEShims();
    const room = new Room();
    room.localParticipant.identity = 'me';
    const worker = new FakeWorker();
    const keyProvider = new TestKeyProvider(options);
    const manager = new E2EEManager({ keyProvider, worker: worker as unknown as Worker }, false);
    return { room, worker, keyProvider, manager };
  }

  function takePostedKeys(worker: FakeWorker) {
    const postedKeys = worker.postMessage.mock.calls
      .map(([m]) => m)
      .filter((m: any) => m?.kind === 'setKey')
      .map((m: any) => [m.data.keyIndex, m.data.updateCurrentKeyIndex]);
    worker.postMessage.mockClear();
    return postedKeys;
  }

  it.each([{ sharedKey: true }, { sharedKey: false }])(
    'does not re-send keys on an enable acknowledgement (sharedKey: $sharedKey)',
    async (options) => {
      const { room, worker, keyProvider, manager } = makeKeyManager(options);
      manager.setup(room);
      const participantIdentity = options.sharedKey ? undefined : 'me';
      await keyProvider.setKey('first', 0, participantIdentity);
      await keyProvider.setKey('second', 1, participantIdentity);
      takePostedKeys(worker);

      worker.onmessage?.(
        new MessageEvent('message', {
          data: { kind: 'enable', data: { enabled: true, participantIdentity: 'me', local: true } },
        }),
      );

      expect(takePostedKeys(worker)).toEqual([]);
      manager.dispose();
    },
  );

  it('posts the keys set before setup on the first SignalConnected only', async () => {
    const { room, worker, keyProvider, manager } = makeKeyManager({ sharedKey: true });
    await keyProvider.setKey('first', 0);
    await keyProvider.setKey('second', 1);
    manager.setup(room);
    takePostedKeys(worker);

    room.emit(RoomEvent.SignalConnected);
    expect(takePostedKeys(worker)).toEqual([
      [0, false],
      [1, true],
    ]);

    room.emit(RoomEvent.SignalConnected);
    expect(takePostedKeys(worker)).toEqual([]);
    manager.dispose();
  });

  it('does not re-send on SignalConnected the keys set after setup', async () => {
    const { room, worker, keyProvider, manager } = makeKeyManager({ sharedKey: true });
    await keyProvider.setKey('first', 0);
    manager.setup(room);
    await keyProvider.setKey('second', 1);
    expect(takePostedKeys(worker)).toEqual([[1, true]]);

    room.emit(RoomEvent.SignalConnected);
    expect(takePostedKeys(worker)).toEqual([[0, false]]);
    manager.dispose();
  });

  it('posts the raw key material of ExternalE2EEKeyProvider', async () => {
    installE2EEShims();
    const worker = new FakeWorker();
    const keyProvider = new ExternalE2EEKeyProvider();
    const manager = new E2EEManager({ keyProvider, worker: worker as unknown as Worker }, false);
    manager.setup(new Room());

    await keyProvider.setKey('passphrase');

    const postedKeys = worker.postMessage.mock.calls
      .map(([m]) => m)
      .filter((m: any) => m?.kind === 'setKey')
      .map((m: any) => m.data.key);
    expect(postedKeys).toEqual(['passphrase']);
    manager.dispose();
  });

  it('posts a CryptoKey again once the page is visible after a DataCloneError', async () => {
    const { room, worker, keyProvider, manager } = makeKeyManager({ sharedKey: true });
    manager.setup(room);
    takePostedKeys(worker);

    // WebKit cannot clone a CryptoKey while the device is locked
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    worker.postMessage.mockImplementationOnce(() => {
      throw new DOMException('The object can not be cloned.', 'DataCloneError');
    });
    await keyProvider.setKey('first', 0);
    // the failed attempt
    expect(takePostedKeys(worker)).toEqual([[0, true]]);

    document.dispatchEvent(new Event('visibilitychange'));
    expect(takePostedKeys(worker)).toEqual([]);

    visibilityState.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(takePostedKeys(worker)).toEqual([[0, true]]);

    document.dispatchEvent(new Event('visibilitychange'));
    expect(takePostedKeys(worker)).toEqual([]);
    visibilityState.mockRestore();
    manager.dispose();
  });

  it('keeps a failed key the current key of its participant after a key for another one', async () => {
    const { room, worker, keyProvider, manager } = makeKeyManager({ sharedKey: false });
    manager.setup(room);
    takePostedKeys(worker);
    const takePosted = () =>
      worker.postMessage.mock.calls
        .splice(0)
        .map(([m]) => m)
        .filter((m: any) => m?.kind === 'setKey')
        .map((m: any) => [
          m.data.participantIdentity,
          m.data.keyIndex,
          m.data.updateCurrentKeyIndex,
        ]);
    const failNextPost = () =>
      worker.postMessage.mockImplementationOnce(() => {
        throw new DOMException('The object can not be cloned.', 'DataCloneError');
      });

    failNextPost();
    await keyProvider.setKey('local', 1, 'me');
    failNextPost();
    await keyProvider.setKey('remote, replaced by the next key', 2, 'alice');
    await keyProvider.setKey('remote', 3, 'alice');
    takePosted();

    document.dispatchEvent(new Event('visibilitychange'));
    expect(takePosted()).toEqual([
      ['me', 1, true],
      ['alice', 2, false],
    ]);
    manager.dispose();
  });

  it('posts a copy of the ArrayBuffer of ExternalE2EEKeyProvider', async () => {
    installE2EEShims();
    const worker = new FakeWorker();
    const keyProvider = new ExternalE2EEKeyProvider();
    const manager = new E2EEManager({ keyProvider, worker: worker as unknown as Worker }, false);
    manager.setup(new Room());

    const bytes = new Uint8Array([1, 2, 3, 4]);
    await keyProvider.setKey(bytes.buffer);
    // the app clears its buffer
    bytes.fill(0);

    const posted = worker.postMessage.mock.calls
      .map(([m]) => m)
      .filter((m: any) => m?.kind === 'setKey')
      .map((m: any) => m.data.key);
    const retained = keyProvider.getKeys().map((keyInfo) => keyInfo.key);
    for (const keys of [posted, retained]) {
      expect(keys).toHaveLength(1);
      expect(keys[0]).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(new Uint8Array(keys[0] as ArrayBuffer))).toEqual([1, 2, 3, 4]);
    }
    manager.dispose();
  });

  it('does not retry a failed key after a later key took its slot of the key ring', async () => {
    const { room, worker, keyProvider, manager } = makeKeyManager({
      sharedKey: false,
      keyringSize: 1,
    });
    manager.setup(room);
    takePostedKeys(worker);

    worker.postMessage.mockImplementationOnce(() => {
      throw new DOMException('The object can not be cloned.', 'DataCloneError');
    });
    await keyProvider.setKey('first', 0, 'alice');
    // index 1 is the same slot of a key ring of size 1
    await keyProvider.setKey('second', 1, 'alice');
    takePostedKeys(worker);

    document.dispatchEvent(new Event('visibilitychange'));
    room.emit(RoomEvent.SignalConnected);
    expect(takePostedKeys(worker)).toEqual([]);
    manager.dispose();
  });

  it('emits KeyRatcheted in the order of the worker messages', async () => {
    const { room, worker, keyProvider, manager } = makeKeyManager({ sharedKey: false });
    manager.setup(room);
    const ratchetedIndices: Array<number | undefined> = [];
    keyProvider.on(KeyProviderEvent.KeyRatcheted, (_result, _identity, keyIndex) => {
      ratchetedIndices.push(keyIndex);
    });

    // the import for the first message finishes after the import for the second one
    const importKey = crypto.subtle.importKey.bind(crypto.subtle) as (...args: any[]) => any;
    let finishFirstImport!: () => void;
    const firstImportCanFinish = new Promise<void>((resolve) => {
      finishFirstImport = resolve;
    });
    const importSpy = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockImplementationOnce(async (...args: any[]) => {
        await firstImportCanFinish;
        return importKey(...args);
      });

    for (const keyIndex of [1, 2]) {
      worker.onmessage?.(
        new MessageEvent('message', {
          data: {
            kind: 'ratchetKey',
            data: {
              participantIdentity: 'alice',
              keyIndex,
              chainKey: new ArrayBuffer(32),
              algorithm: 'HKDF',
            },
          },
        }),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    finishFirstImport();

    await vi.waitFor(() => expect(ratchetedIndices).toEqual([1, 2]));
    importSpy.mockRestore();
    manager.dispose();
  });

  it('emits an EncryptionError when it cannot import a ratcheted key', async () => {
    const { room, worker, manager } = makeKeyManager({ sharedKey: false });
    manager.setup(room);
    const errors: Array<[string, string | undefined]> = [];
    manager.on(EncryptionEvent.EncryptionError, (error, identity) => {
      errors.push([error.name, identity]);
    });

    worker.onmessage?.(
      new MessageEvent('message', {
        data: {
          kind: 'ratchetKey',
          data: {
            participantIdentity: 'alice',
            keyIndex: 1,
            chainKey: new ArrayBuffer(32),
            algorithm: 'not an algorithm',
          },
        },
      }),
    );

    await vi.waitFor(() => expect(errors).toEqual([['NotSupportedError', 'alice']]));
    manager.dispose();
  });

  it('emits KeyRatcheted with a key imported from the chain key that the worker posts', async () => {
    const { room, worker, keyProvider, manager } = makeKeyManager({ sharedKey: false });
    manager.setup(room);
    const ratcheted = new Promise<[RatchetResult, string | undefined, number | undefined]>(
      (resolve) => keyProvider.on(KeyProviderEvent.KeyRatcheted, (...args) => resolve(args)),
    );

    const chainKey = crypto.getRandomValues(new Uint8Array(32)).buffer;
    worker.onmessage?.(
      new MessageEvent('message', {
        data: {
          kind: 'ratchetKey',
          data: { participantIdentity: 'alice', keyIndex: 1, chainKey, algorithm: 'HKDF' },
        },
      }),
    );

    const [ratchetResult, participantIdentity, keyIndex] = await ratcheted;
    expect(ratchetResult.chainKey).toBe(chainKey);
    expect(ratchetResult.cryptoKey.algorithm.name).toBe('HKDF');
    expect([...ratchetResult.cryptoKey.usages].sort()).toEqual(['deriveBits', 'deriveKey']);
    expect([participantIdentity, keyIndex]).toEqual(['alice', 1]);
    manager.dispose();
  });
});

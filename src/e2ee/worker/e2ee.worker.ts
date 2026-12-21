import { workerLogger } from '../../logger';
import type { VideoCodec } from '../../room/track/options';
import type { NonSharedUint8Array } from '../../type-polyfills/non-shared-typed-arrays';
import { AsyncQueue } from '../../utils/AsyncQueue';
import { KEY_PROVIDER_DEFAULTS } from '../constants';
import { CryptorErrorReason } from '../errors';
import { CryptorEvent, KeyHandlerEvent } from '../events';
import type {
  DecryptDataResponseMessage,
  E2EEWorkerMessage,
  EncryptDataResponseMessage,
  ErrorMessage,
  InitAck,
  KeyProviderOptions,
  RatchetMessage,
  RatchetRequestMessage,
  RatchetResult,
  ScriptTransformOptions,
} from '../types';
import { importKeyMaterial } from '../utils';
import { DataCryptor } from './DataCryptor';
import { ErrorRateLimiter } from './ErrorRateLimiter';
import { FrameCryptor, setLocalEncryptionEnabled } from './FrameCryptor';
import { ParticipantKeyHandler } from './ParticipantKeyHandler';

// senders and receivers have separate cryptors
const cryptorsByOperation: Record<'encode' | 'decode', FrameCryptor[]> = { encode: [], decode: [] };
const participantKeys: Map<string, ParticipantKeyHandler> = new Map();
let sharedKeyHandler: ParticipantKeyHandler | undefined;
let messageQueue = new AsyncQueue();

let isEncryptionEnabled: boolean = false;

let useSharedKey: boolean = false;

let sifTrailer: NonSharedUint8Array | undefined;

let keyProviderOptions: KeyProviderOptions = KEY_PROVIDER_DEFAULTS;

let rtpMap: Map<number, VideoCodec> = new Map();

const dataDecryptErrorLimiter = new ErrorRateLimiter();

workerLogger.setDefaultLevel('info');

// Forward worker log calls to the main thread so they reach any
// setLogExtension consumer installed there. The main-thread workerLogger
// re-emits them, which invokes both the console and the extension.
workerLogger.methodFactory = (methodName) => (msg, context) => {
  const plainContext: Record<string, unknown> = { ...context };
  for (const [key, value] of Object.entries(plainContext)) {
    if (value instanceof Error) {
      plainContext[key] = toPlainError(value);
    }
  }
  postMessage({
    kind: 'log',
    data: { level: methodName, msg, context: context && plainContext },
  });
};

/** Safari before version 17 cannot post an `Error` to the page, so the worker posts this. */
function toPlainError(error: unknown) {
  return error instanceof Error
    ? { name: error.name, message: error.message, stack: error.stack }
    : { name: 'Error', message: String(error) };
}
workerLogger.setLevel(workerLogger.getLevel());

onmessage = (ev) => {
  messageQueue.run(async () => {
    const { kind, data }: E2EEWorkerMessage = ev.data;

    switch (kind) {
      case 'init':
        workerLogger.setLevel(data.loglevel);
        workerLogger.info('e2ee worker initialized');
        keyProviderOptions = data.keyProviderOptions;
        useSharedKey = !!data.keyProviderOptions.sharedKey;
        // acknowledge init successful
        const ackMsg: InitAck = {
          kind: 'initAck',
          data: { enabled: isEncryptionEnabled },
        };
        postMessage(ackMsg);
        break;
      case 'setLogLevel':
        workerLogger.setLevel(data.level);
        break;
      case 'enable':
        if (data.local) {
          setLocalEncryptionEnabled(data.enabled);
        }
        workerLogger.info(
          `updated e2ee enabled status for ${data.participantIdentity} to ${data.enabled}`,
        );
        // acknowledge enable call successful
        postMessage(ev.data);
        break;
      case 'decode':
        let cryptor = getTrackCryptor(kind, data.participantIdentity, data.trackId);
        cryptor.setEncrypted(data.encrypted);
        cryptor.setHasFrameMetadata(data.hasPacketTrailer);
        cryptor.setupTransform(
          kind,
          data.readableStream,
          data.writableStream,
          data.trackId,
          data.codec,
        );
        break;
      case 'encode':
        let pubCryptor = getTrackCryptor(kind, data.participantIdentity, data.trackId);
        pubCryptor.setHasFrameMetadata(data.hasPacketTrailer);
        pubCryptor.setupTransform(
          kind,
          data.readableStream,
          data.writableStream,
          data.trackId,
          data.codec,
          data.packetTrailer, // wire format still uses 'packetTrailer' field name
        );
        break;

      case 'encryptDataRequest':
        const {
          payload: encryptedPayload,
          iv,
          keyIndex,
        } = await DataCryptor.encrypt(
          data.payload,
          getParticipantKeyHandler(data.participantIdentity),
        );
        postMessage({
          kind: 'encryptDataResponse',
          data: {
            payload: encryptedPayload,
            iv,
            keyIndex,
            uuid: data.uuid,
          },
        } satisfies EncryptDataResponseMessage);
        break;

      case 'decryptDataRequest':
        try {
          const { payload: decryptedPayload } = await DataCryptor.decrypt(
            data.payload,
            data.iv,
            getParticipantKeyHandler(data.participantIdentity),
            data.keyIndex,
          );
          postMessage({
            kind: 'decryptDataResponse',
            data: { payload: decryptedPayload, uuid: data.uuid },
          } satisfies DecryptDataResponseMessage);
        } catch (error) {
          // Send error back to main thread with uuid so it can reject the corresponding promise.
          // The error response must always be posted so the awaiting future resolves; only the
          // log is throttled to avoid flooding when a broken key keeps producing failures.
          const errorKey = `${data.participantIdentity}-datadecrypt`;
          const shouldLog = dataDecryptErrorLimiter.shouldEmit(errorKey, () => {
            workerLogger.warn(
              `Suppressing further data decryption errors for ${data.participantIdentity}`,
              { errorKey },
            );
          });
          if (shouldLog) {
            workerLogger.error('DataCryptor decryption failed', {
              error,
              participantIdentity: data.participantIdentity,
              uuid: data.uuid,
            });
          }
          postMessage({
            kind: 'error',
            data: {
              error: toPlainError(error),
              uuid: data.uuid, // Include uuid to match with the pending request
            },
          } satisfies ErrorMessage);
        }
        break;

      case 'setKey':
        try {
          const key = await importKeyMaterial(data.key);
          if (useSharedKey) {
            await setSharedKey(key, data.keyIndex, data.updateCurrentKeyIndex);
          } else if (data.participantIdentity) {
            workerLogger.info(
              `set participant sender key ${data.participantIdentity} index ${data.keyIndex}`,
            );
            await getParticipantKeyHandler(data.participantIdentity).setKey(
              key,
              data.keyIndex,
              data.updateCurrentKeyIndex,
            );
          } else {
            workerLogger.error('no participant Id was provided and shared key usage is disabled');
          }
        } catch (error) {
          // The key stays out of the log
          workerLogger.error('could not set key', {
            error,
            participantIdentity: data.participantIdentity,
            keyIndex: data.keyIndex,
          });
          postMessage({
            kind: 'error',
            data: { error: toPlainError(error), participantIdentity: data.participantIdentity },
          } satisfies ErrorMessage);
        }
        break;
      case 'removeTransform':
        unsetCryptorParticipant(data.trackId, data.participantIdentity);
        break;
      case 'updateCodec':
        const trackCryptor = getTrackCryptor(
          data.operation ?? 'decode',
          data.participantIdentity,
          data.trackId,
          data.previousTrackId,
        );
        if (data.codec) {
          trackCryptor.setVideoCodec(data.codec);
        }
        trackCryptor.setHasFrameMetadata(data.hasPacketTrailer);
        if (data.operation !== 'encode') {
          trackCryptor.setEncrypted(data.encrypted);
        }
        workerLogger.info('updated codec', {
          participantIdentity: data.participantIdentity,
          trackId: data.trackId,
          previousTrackId: data.previousTrackId,
          codec: data.codec,
          hasPacketTrailer: data.hasPacketTrailer,
        });
        // Sent on transceiver reuse, where the main thread cannot hand us a new
        // pipeline. If the previous one died in the meantime we have to rebuild it
        // here or no frame ever gets decrypted again.
        if (data.previousTrackId !== undefined && !trackCryptor.ensureTransform()) {
          workerLogger.error('could not re-establish transform for reused receiver', {
            participantIdentity: data.participantIdentity,
            trackId: data.trackId,
            previousTrackId: data.previousTrackId,
          });
        }
        break;
      case 'setEncrypted':
        getTrackCryptor('decode', data.participantIdentity, data.trackId).setEncrypted(
          data.encrypted,
        );
        break;
      case 'setRTPMap':
        // this is only used for the local participant
        rtpMap = data.map;
        cryptorsByOperation.encode.forEach((cr) => {
          cr.setRtpMap(data.map);
        });
        break;
      case 'ratchetRequest':
        handleRatchetRequest(data);
        break;
      case 'setSifTrailer':
        handleSifTrailer(data.trailer);
        break;
      default:
        break;
    }
  });
};

async function handleRatchetRequest(data: RatchetRequestMessage['data']) {
  if (useSharedKey) {
    const keyHandler = getSharedKeyHandler();
    await keyHandler.ratchetKey(data.keyIndex);
    keyHandler.resetKeyStatus();
  } else if (data.participantIdentity) {
    const keyHandler = getParticipantKeyHandler(data.participantIdentity);
    await keyHandler.ratchetKey(data.keyIndex);
    keyHandler.resetKeyStatus();
  } else {
    workerLogger.error(
      'no participant Id was provided for ratchet request and shared key usage is disabled',
    );
  }
}

function getTrackCryptor(
  operation: 'encode' | 'decode',
  participantIdentity: string,
  trackId: string,
  previousTrackId?: string,
) {
  const participantCryptors = cryptorsByOperation[operation];
  let cryptors = participantCryptors.filter((c) => c.getTrackId() === trackId);

  if (cryptors.length === 0 && previousTrackId !== undefined && previousTrackId !== trackId) {
    // A reused transceiver carries a new trackId, but the cryptor that owns this
    // receiver's encoded streams is still keyed on the old one. Re-point it instead
    // of creating a fresh cryptor that has no pipeline (and leaving the old one
    // piping frames with no participant assigned).
    const previous = participantCryptors.filter((c) => c.getTrackId() === previousTrackId);
    if (previous.length > 0) {
      workerLogger.info('reusing cryptor from previous trackId', {
        participantIdentity,
        trackId,
        previousTrackId,
      });
      previous[0].setTrackId(trackId);
      cryptors = previous;
    }
  }

  if (cryptors.length > 1) {
    const debugInfo = cryptors
      .map((c) => {
        return { participant: c.getParticipantIdentity() };
      })
      .join(',');
    workerLogger.error(
      `Found multiple cryptors for the same trackID ${trackId}. target participant: ${participantIdentity} `,
      { participants: debugInfo },
    );
  }
  let cryptor = cryptors[0];
  if (!cryptor) {
    workerLogger.info('creating new cryptor for', { participantIdentity, trackId });
    if (!keyProviderOptions) {
      throw Error('Missing keyProvider options');
    }
    // Set the trackId now: a message before the transform (`setEncrypted`) must find this cryptor.
    cryptor = new FrameCryptor({
      participantIdentity,
      trackId,
      keys: getParticipantKeyHandler(participantIdentity),
      keyProviderOptions,
      sifTrailer,
    });
    cryptor.setRtpMap(rtpMap);
    setupCryptorErrorEvents(cryptor);
    participantCryptors.push(cryptor);
  } else if (participantIdentity !== cryptor.getParticipantIdentity()) {
    // assign new participant id to track cryptor and pass in correct key handler
    cryptor.setParticipant(participantIdentity, getParticipantKeyHandler(participantIdentity));
  }

  return cryptor;
}

function getParticipantKeyHandler(participantIdentity: string) {
  if (useSharedKey) {
    return getSharedKeyHandler();
  }
  let keys = participantKeys.get(participantIdentity);
  if (!keys) {
    keys = new ParticipantKeyHandler(participantIdentity, keyProviderOptions);
    keys.on(KeyHandlerEvent.KeyRatcheted, emitRatchetedKeys);
    participantKeys.set(participantIdentity, keys);
  }
  return keys;
}

function getSharedKeyHandler() {
  if (!sharedKeyHandler) {
    workerLogger.debug('creating new shared key handler');
    sharedKeyHandler = new ParticipantKeyHandler('shared-key', keyProviderOptions);
  }
  return sharedKeyHandler;
}

function unsetCryptorParticipant(trackId: string, participantIdentity: string) {
  const cryptors = cryptorsByOperation.decode.filter(
    (c) => c.getParticipantIdentity() === participantIdentity && c.getTrackId() === trackId,
  );
  if (cryptors.length > 1) {
    workerLogger.error('Found multiple cryptors for the same participant and trackID combination', {
      trackId,
      participantIdentity,
    });
  }
  const cryptor = cryptors[0];
  if (!cryptor) {
    workerLogger.warn('Could not unset participant on cryptor', { trackId, participantIdentity });
  } else {
    cryptor.unsetParticipant();
  }
}

async function setSharedKey(key: CryptoKey, index?: number, updateCurrentKeyIndex?: boolean) {
  workerLogger.info('set shared key', { index });
  await getSharedKeyHandler().setKey(key, index, updateCurrentKeyIndex);
}

function setupCryptorErrorEvents(cryptor: FrameCryptor) {
  cryptor.on(CryptorEvent.Error, (error) => {
    const msg: ErrorMessage = {
      kind: 'error',
      data: {
        error: {
          name: 'Error',
          message: `${CryptorErrorReason[error.reason]}: ${error.message}`,
          stack: error.stack,
        },
        participantIdentity: error.participantIdentity,
      },
    };
    postMessage(msg);
  });
}

function emitRatchetedKeys(
  ratchetResult: RatchetResult,
  participantIdentity: string,
  keyIndex?: number,
) {
  const msg: RatchetMessage = {
    kind: `ratchetKey`,
    data: {
      participantIdentity,
      keyIndex,
      chainKey: ratchetResult.chainKey,
      algorithm: ratchetResult.cryptoKey.algorithm.name,
    },
  };
  postMessage(msg);
}

function handleSifTrailer(trailer: NonSharedUint8Array) {
  sifTrailer = trailer;
  cryptorsByOperation.decode.forEach((c) => {
    c.setSifTrailer(trailer);
  });
}

// Operations using RTCRtpScriptTransform.
// @ts-ignore
if (self.RTCTransformEvent) {
  // @ts-ignore
  self.onrtctransform = (event: RTCTransformEvent) => {
    // @ts-ignore
    const transformer = event.transformer;
    const options = transformer.options as ScriptTransformOptions;
    const { kind, participantIdentity, trackId, codec, hasPacketTrailer } = options;
    messageQueue.run(async () => {
      const cryptor = getTrackCryptor(kind, participantIdentity, trackId);
      // A `setEncrypted` message can arrive before this event. It is newer than the options,
      // so the options only fill in a state the cryptor does not know yet.
      if (kind === 'decode' && cryptor.isEnabled() === undefined) {
        cryptor.setEncrypted(options.encrypted);
      }
      cryptor.setHasFrameMetadata(hasPacketTrailer);
      workerLogger.debug('onrtctransform setup', { participantIdentity, trackId, codec });
      cryptor.setupTransform(
        kind,
        transformer.readable,
        transformer.writable,
        trackId,
        codec,
        kind === 'encode' ? options.packetTrailer : undefined,
      );
    });
  };
}

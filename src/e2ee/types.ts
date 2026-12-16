import type { FrameMetadataPayload } from '../frameMetadata/frameMetadata';
import type { FrameMetadataPublishOptions } from '../frameMetadata/types';
import type { LogLevel } from '../logger';
import type { VideoCodec } from '../room/track/options';
import type { NonSharedUint8Array } from '../type-polyfills/non-shared-typed-arrays';
import type { BaseE2EEManager } from './E2eeManager';
import type { BaseKeyProvider } from './KeyProvider';

export interface BaseMessage {
  kind: string;
  data?: unknown;
}

export interface InitMessage extends BaseMessage {
  kind: 'init';
  data: {
    keyProviderOptions: KeyProviderOptions;
    loglevel: LogLevel;
  };
}

export interface SetKeyMessage extends BaseMessage {
  kind: 'setKey';
  data: {
    participantIdentity?: string;
    isPublisher: boolean;
    key: KeyMaterial;
    keyIndex?: number;
    updateCurrentKeyIndex: boolean;
  };
}

export interface RTPVideoMapMessage extends BaseMessage {
  kind: 'setRTPMap';
  data: {
    map: Map<number, VideoCodec>;
    participantIdentity: string;
  };
}

export interface SifTrailerMessage extends BaseMessage {
  kind: 'setSifTrailer';
  data: {
    trailer: NonSharedUint8Array;
  };
}

export interface EncodeMessage extends BaseMessage {
  kind: 'decode' | 'encode';
  data: {
    participantIdentity: string;
    readableStream: ReadableStream;
    writableStream: WritableStream;
    trackId: string;
    codec?: VideoCodec;
    /** whether the publication of a received track is marked encrypted, unused on encode */
    encrypted?: boolean;
    /**
     * Whether the published track advertises packet trailer features.
     * When false, the cryptor skips the per-frame trailer extraction path
     * entirely on decode.
     */
    hasPacketTrailer: boolean;
    /**
     * Packet trailer metadata to append on published video frames.
     */
    packetTrailer?: FrameMetadataPublishOptions;
  };
}

export interface RemoveTransformMessage extends BaseMessage {
  kind: 'removeTransform';
  data: {
    participantIdentity: string;
    trackId: string;
  };
}

export interface UpdateCodecMessage extends BaseMessage {
  kind: 'updateCodec';
  data: {
    participantIdentity: string;
    trackId: string;
    /** undefined for audio tracks */
    codec?: VideoCodec;
    /**
     * trackId this receiver's pipeline was previously set up for, set when a
     * transceiver gets reused for a new track. Lets the worker find the cryptor
     * that still owns the (already transferred) encoded streams and re-point it,
     * rather than creating a fresh cryptor with no pipeline at all.
     */
    previousTrackId?: string;
    hasPacketTrailer: boolean;
    /** whether the publication of a received track is marked encrypted, unused on encode */
    encrypted?: boolean;
    /** which cryptor the update is for, a receiver's ('decode') when omitted */
    operation?: 'encode' | 'decode';
  };
}

/**
 * Sets whether a received track is encrypted, after its publication changed. The worker decrypts
 * the track's frames exactly when the SDK reports it as encrypted.
 */
export interface SetEncryptedMessage extends BaseMessage {
  kind: 'setEncrypted';
  data: {
    participantIdentity: string;
    trackId: string;
    encrypted: boolean;
  };
}

export interface RatchetRequestMessage extends BaseMessage {
  kind: 'ratchetRequest';
  data: {
    participantIdentity?: string;
    keyIndex?: number;
  };
}

export interface RatchetMessage extends BaseMessage {
  kind: 'ratchetKey';
  data: {
    participantIdentity: string;
    keyIndex?: number;
    // The worker posts no `CryptoKey`: WebKit cannot clone one while the device is locked
    chainKey: ArrayBuffer;
    /** The algorithm name to import `chainKey` with. */
    algorithm: string;
  };
}

export interface ErrorMessage extends BaseMessage {
  kind: 'error';
  data: {
    // A plain object, because Safari before version 17 cannot post an `Error` to the page
    error: { name: string; message: string; stack?: string };
    participantIdentity?: string;
    uuid?: string; // Optional: used for async operation errors (decrypt/encrypt)
  };
}

export interface EnableMessage extends BaseMessage {
  kind: 'enable';
  data: {
    participantIdentity: string;
    enabled: boolean;
    /**
     * Set when the app enables or disables encryption for the local participant. Only such a
     * message changes whether local media is encrypted.
     */
    local?: boolean;
  };
}

export interface InitAck extends BaseMessage {
  kind: 'initAck';
  data: {
    enabled: boolean;
  };
}

export interface DecryptDataRequestMessage extends BaseMessage {
  kind: 'decryptDataRequest';
  data: {
    uuid: string;
    payload: NonSharedUint8Array;
    iv: NonSharedUint8Array;
    participantIdentity: string;
    keyIndex: number;
  };
}

export interface DecryptDataResponseMessage extends BaseMessage {
  kind: 'decryptDataResponse';
  data: {
    uuid: string;
    payload: NonSharedUint8Array;
  };
}

export interface EncryptDataRequestMessage extends BaseMessage {
  kind: 'encryptDataRequest';
  data: {
    uuid: string;
    payload: NonSharedUint8Array;
    participantIdentity: string;
  };
}

export interface EncryptDataResponseMessage extends BaseMessage {
  kind: 'encryptDataResponse';
  data: {
    uuid: string;
    payload: NonSharedUint8Array;
    iv: NonSharedUint8Array;
    keyIndex: number;
  };
}

export interface PTMetadataFromE2EEMessage extends BaseMessage {
  kind: 'packetTrailerMetadata';
  data: FrameMetadataPayload;
}

export interface LogMessage extends BaseMessage {
  kind: 'log';
  data: {
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error';
    msg: string;
    context?: object;
  };
}

export interface SetLogLevelMessage extends BaseMessage {
  kind: 'setLogLevel';
  data: {
    level: LogLevel;
  };
}

export type E2EEWorkerMessage =
  | InitMessage
  | SetKeyMessage
  | EncodeMessage
  | ErrorMessage
  | EnableMessage
  | RemoveTransformMessage
  | RTPVideoMapMessage
  | UpdateCodecMessage
  | SetEncryptedMessage
  | RatchetRequestMessage
  | RatchetMessage
  | SifTrailerMessage
  | InitAck
  | DecryptDataRequestMessage
  | DecryptDataResponseMessage
  | EncryptDataRequestMessage
  | EncryptDataResponseMessage
  | PTMetadataFromE2EEMessage
  | LogMessage
  | SetLogLevelMessage;

export type KeySet = { material: CryptoKey; encryptionKey: CryptoKey };

export type RatchetResult = {
  // The ratchet chain key, which is used to derive the next key.
  // Can be shared/exported to other participants.
  chainKey: ArrayBuffer;
  cryptoKey: CryptoKey;
};

export type KeyProviderOptions = {
  sharedKey: boolean;
  ratchetSalt: string;
  ratchetWindowSize: number;
  failureTolerance: number;
  keyringSize: number;
  /**
   * Size of the encryption key in bits.
   * Defaults to 128. Note that 128 is currently the only value
   * supported by non-web SDKs.
   */
  keySize: 128 | 256;
};

/**
 * Key material with `deriveBits` and `deriveKey` usages: an imported `CryptoKey`, or the raw
 * material, which the worker imports (a `string` with PBKDF2, an `ArrayBuffer` with HKDF).
 *
 * Prefer the raw material. WebKit reads the Keychain to send a `CryptoKey` to the worker, and that
 * fails while an iPhone or iPad is locked.
 */
export type KeyMaterial = CryptoKey | ArrayBuffer | string;

export type KeyInfo = {
  key: KeyMaterial;
  participantIdentity?: string;
  keyIndex?: number;
};

export type E2EEManagerOptions = {
  keyProvider: BaseKeyProvider;
  /** The worker holds the encryption state of one room. Do not share it between rooms. */
  worker: Worker;
};

export type E2EEOptions =
  | E2EEManagerOptions
  | {
      /** For react-native usage. */
      e2eeManager: BaseE2EEManager;
    };

export type DecodeRatchetOptions = {
  /** attempts  */
  ratchetCount: number;
  /** ratcheted key to try */
  encryptionKey?: CryptoKey;
};

export type ScriptTransformOptions = {
  kind: 'decode' | 'encode';
  participantIdentity: string;
  trackId: string;
  codec?: VideoCodec;
  /** whether the publication of a received track is marked encrypted, unused on encode */
  encrypted?: boolean;
  /**
   * Whether the published track advertises packet trailer features.
   * When false, the cryptor skips the per-frame trailer extraction path
   * entirely on decode.
   */
  hasPacketTrailer: boolean;
  /**
   * Packet trailer metadata to append on published video frames.
   */
  packetTrailer?: FrameMetadataPublishOptions;
};

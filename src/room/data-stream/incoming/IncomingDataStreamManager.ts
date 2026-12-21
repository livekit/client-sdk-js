import {
  type DataPacket,
  DataStream_Chunk,
  DataStream_CompressionType,
  DataStream_Header,
  DataStream_Trailer,
  Encryption_Type,
} from '@livekit/protocol';
import { EventEmitter } from 'events';
import type TypedEmitter from 'typed-emitter';
import log from '../../../logger';
import { type RoomDataStreamOptions } from '../../../options';
import { type NonSharedUint8Array } from '../../../type-polyfills/non-shared-typed-arrays';
import { DataStreamError, DataStreamErrorReason } from '../../errors';
import { type ByteStreamInfo, type TextStreamInfo } from '../../types';
import { bigIntToNumber, isDeflateRawCompressionSupported, numberToBigInt } from '../../utils';
import { deflateRawDecompress, inflateRawTransform } from '../compression';
import {
  DEFAULT_MAX_OPEN_STREAMS_PER_PARTICIPANT,
  DEFAULT_MAX_PAYLOAD_BYTE_LENGTH,
  TRANSCRIPTION_TOPIC,
} from '../constants';
import {
  type ByteStreamHandler,
  ByteStreamReader,
  type TextStreamHandler,
  TextStreamReader,
} from './StreamReader';
import type { IncomingDataStreamManagerCallbacks } from './events';

/**
 * The receive state for one in-flight text stream. A text stream can have several consumers (an
 * application handler for its topic, plus the SDK's own transcription tap), each reading through
 * its own `ReadableStream`. Everything that describes the *stream* - its info, when it started, who
 * sent it - is held once here rather than copied per consumer, so consumers cannot disagree about
 * it and a trailer's attribute merge is visible to all of them by construction.
 */
type TextStreamControllerGroup = {
  info: TextStreamInfo;
  sendingParticipantIdentity: string;
  /** The controller of each underlying {@link ReadableStream} which is currently being fed by this text stream. */
  controllers: Array<ReadableStreamDefaultController<DataStream_Chunk>>;
  /** Bytes received so far, counted on arrival - see {@link IncomingDataStreamManager.handleStreamChunk}. */
  receivedBytes: number;
};

/** The receive state for one in-flight byte stream. */
type ByteStreamControllerEntry = {
  info: ByteStreamInfo;
  sendingParticipantIdentity: string;
  /** The controller of the underlying {@link ReadableStream} fed by this byte stream. */
  controller: ReadableStreamDefaultController<DataStream_Chunk>;
  /** Bytes received so far, counted on arrival - see {@link IncomingDataStreamManager.handleStreamChunk}. */
  receivedBytes: number;
};

export default class IncomingDataStreamManager extends (EventEmitter as new () => TypedEmitter<IncomingDataStreamManagerCallbacks>) {
  private log = log;

  /** Max payload bytes an incoming stream may deliver before it is errored. Counted on arrival for
   * every chunked stream (compressed bytes for compressed ones), and additionally on decompressed
   * output for compressed streams (decompression-bomb guard). */
  private maxPayloadByteLength: number;

  /** Max number of incoming streams a single remote participant may have open at once. */
  private maxOpenStreamsPerParticipant: number;

  constructor({
    maxPayloadByteLength = DEFAULT_MAX_PAYLOAD_BYTE_LENGTH,
    maxOpenStreamsPerParticipant = DEFAULT_MAX_OPEN_STREAMS_PER_PARTICIPANT,
  }: RoomDataStreamOptions = {}) {
    super();
    this.maxPayloadByteLength = maxPayloadByteLength;
    this.maxOpenStreamsPerParticipant = maxOpenStreamsPerParticipant;
  }

  private byteStreamControllers = new Map<string, ByteStreamControllerEntry>();

  private textStreamControllers = new Map<string, TextStreamControllerGroup>();

  private byteStreamHandlers = new Map<string, ByteStreamHandler>();

  private textStreamHandlers = new Map<string, TextStreamHandler>();

  private isConnected = false;

  private bufferedPackets: Array<{ packet: DataPacket; encryptionType: Encryption_Type }> = [];

  setConnected(connected: boolean) {
    this.isConnected = connected;
    if (connected) {
      this.flushBufferedPackets();
    }
  }

  private flushBufferedPackets() {
    const packets = this.bufferedPackets;
    this.bufferedPackets = [];
    for (const { packet, encryptionType } of packets) {
      this.handleDataStreamPacket(packet, encryptionType);
    }
  }

  registerTextStreamHandler(topic: string, callback: TextStreamHandler) {
    if (this.textStreamHandlers.has(topic)) {
      throw new DataStreamError(
        `A text stream handler for topic "${topic}" has already been set.`,
        DataStreamErrorReason.HandlerAlreadyRegistered,
      );
    }
    this.textStreamHandlers.set(topic, callback);
  }

  unregisterTextStreamHandler(topic: string) {
    this.textStreamHandlers.delete(topic);
  }

  registerByteStreamHandler(topic: string, callback: ByteStreamHandler) {
    if (this.byteStreamHandlers.has(topic)) {
      throw new DataStreamError(
        `A byte stream handler for topic "${topic}" has already been set.`,
        DataStreamErrorReason.HandlerAlreadyRegistered,
      );
    }
    this.byteStreamHandlers.set(topic, callback);
  }

  unregisterByteStreamHandler(topic: string) {
    this.byteStreamHandlers.delete(topic);
  }

  clearControllers() {
    // Error any in flight streams so readers do not wait forever for chunks that can no longer arrive.
    const abnormalEndError = new DataStreamError(
      'Room disconnected in the middle of receiving data',
      DataStreamErrorReason.AbnormalEnd,
    );
    for (const { controller } of this.byteStreamControllers.values()) {
      controller.error(abnormalEndError);
    }
    for (const group of this.textStreamControllers.values()) {
      for (const controller of group.controllers) {
        controller.error(abnormalEndError);
      }
    }
    this.byteStreamControllers.clear();
    this.textStreamControllers.clear();
    this.bufferedPackets = [];
  }

  validateParticipantHasNoActiveDataStreams(participantIdentity: string) {
    // Terminate any in flight data stream receives from the given participant
    const textStreamsBeingSentByDisconnectingParticipant = Array.from(
      this.textStreamControllers.entries(),
    ).filter(([, group]) => group.sendingParticipantIdentity === participantIdentity);
    const byteStreamsBeingSentByDisconnectingParticipant = Array.from(
      this.byteStreamControllers.entries(),
    ).filter((entry) => entry[1].sendingParticipantIdentity === participantIdentity);

    if (
      textStreamsBeingSentByDisconnectingParticipant.length > 0 ||
      byteStreamsBeingSentByDisconnectingParticipant.length > 0
    ) {
      const abnormalEndError = new DataStreamError(
        `Participant ${participantIdentity} unexpectedly disconnected in the middle of sending data`,
        DataStreamErrorReason.AbnormalEnd,
      );
      for (const [id, controller] of byteStreamsBeingSentByDisconnectingParticipant) {
        controller.controller.error(abnormalEndError);
        this.byteStreamControllers.delete(id);
      }
      for (const [id, group] of textStreamsBeingSentByDisconnectingParticipant) {
        for (const controller of group.controllers) {
          controller.error(abnormalEndError);
        }
        this.textStreamControllers.delete(id);
      }
    }
  }

  handleDataStreamPacket(packet: DataPacket, encryptionType: Encryption_Type) {
    if (!this.isConnected) {
      this.bufferedPackets.push({ packet, encryptionType });
      return;
    }
    switch (packet.value.case) {
      case 'streamHeader':
        return this.handleStreamHeader(
          packet.value.value,
          packet.participantIdentity,
          encryptionType,
        );
      case 'streamChunk':
        return this.handleStreamChunk(packet.value.value, encryptionType);
      case 'streamTrailer':
        return this.handleStreamTrailer(packet.value.value, encryptionType);
      default:
        throw new Error(`DataPacket of value "${packet.value.case}" is not data stream related!`);
    }
  }

  /** Returns true if the given participant already has the maximum number of streams open. */
  private hasTooManyOpenStreams(participantIdentity: string) {
    let openStreamCount = 0;
    for (const controllers of [this.byteStreamControllers, this.textStreamControllers]) {
      for (const { sendingParticipantIdentity } of controllers.values()) {
        if (sendingParticipantIdentity === participantIdentity) {
          openStreamCount += 1;
        }
      }
    }
    return openStreamCount >= this.maxOpenStreamsPerParticipant;
  }

  private handleStreamHeader(
    streamHeader: DataStream_Header,
    participantIdentity: string,
    encryptionType: Encryption_Type,
  ) {
    if (this.hasTooManyOpenStreams(participantIdentity)) {
      this.log.error(
        `Participant ${participantIdentity} already has ${this.maxOpenStreamsPerParticipant} data streams open, dropping stream ${streamHeader.streamId}`,
      );
      return;
    }

    switch (streamHeader.contentHeader.case) {
      case 'byteHeader': {
        const streamHandlerCallback = this.byteStreamHandlers.get(streamHeader.topic);
        if (!streamHandlerCallback) {
          this.log.debug(
            'ignoring incoming byte stream due to no handler for topic',
            streamHeader.topic,
          );
          return;
        }

        let streamController: ReadableStreamDefaultController<DataStream_Chunk>;

        const info: ByteStreamInfo = {
          id: streamHeader.streamId,
          name: streamHeader.contentHeader.value.name ?? 'unknown',
          mimeType: streamHeader.mimeType,
          size: streamHeader.totalLength ? Number(streamHeader.totalLength) : undefined,
          topic: streamHeader.topic,
          timestamp: bigIntToNumber(streamHeader.timestamp),
          attributes: streamHeader.attributes,
          encryptionType,
        };

        // Determine if the byte payload needs to be decompressed.
        let compressed;
        switch (streamHeader.compression) {
          case DataStream_CompressionType.DEFLATE_RAW:
            if (!isDeflateRawCompressionSupported()) {
              // NOTE: this shouldn't really ever happen, if this warning is logged then the sender
              // isn't properly abiding by the data streams v2 protocol.
              log.warn(
                `Data stream ${streamHeader.streamId} received with deflate-raw compression, but this browser does not support deflate-raw decompression. Dropping...`,
              );
              return;
            }
            compressed = true;
            break;
          case DataStream_CompressionType.NONE:
            compressed = false;
            break;
          default:
            // NOTE: this shouldn't really ever happen, if this warning is logged then the sender
            // isn't properly abiding by the data streams v2 protocol.
            log.warn(
              `Data stream ${streamHeader.streamId} received with unknown compression type ${streamHeader.compression}, dropping...`,
            );
            return;
        }

        // Single-packet stream: the entire payload was packaged into the header's `inlineContent`.
        // Synthesize an already-complete stream and skip waiting for chunk/trailer packets.
        const inlineContent = streamHeader.inlineContent as NonSharedUint8Array;
        if (typeof inlineContent !== 'undefined') {
          // Inline bytes are the raw payload, optionally deflate-raw compressed.
          streamHandlerCallback(
            new ByteStreamReader(
              info,
              createInlineStream(
                streamHeader.streamId,
                compressed
                  ? deflateRawDecompress(inlineContent, this.maxPayloadByteLength)
                  : inlineContent,
              ),
              bigIntToNumber(streamHeader.totalLength),
            ),
            { identity: participantIdentity },
          );
          return;
        }

        const stream = new ReadableStream<DataStream_Chunk>({
          start: (controller) => {
            streamController = controller;

            if (this.byteStreamControllers.has(streamHeader.streamId)) {
              throw new DataStreamError(
                `A data stream read is already in progress for a stream with id ${streamHeader.streamId}.`,
                DataStreamErrorReason.AlreadyOpened,
              );
            }

            this.byteStreamControllers.set(streamHeader.streamId, {
              info,
              controller: streamController,
              sendingParticipantIdentity: participantIdentity,
              receivedBytes: 0,
            });
          },
          cancel: () => {
            // The consumer side of the pipe chain errored (e.g. `ensureOrderedChunks` saw a gap) or
            // was cancelled, which cancels this source stream. Unregister it so later chunks and the
            // trailer for this stream are dropped rather than hitting a closed controller.
            if (
              this.byteStreamControllers.get(streamHeader.streamId)?.controller === streamController
            ) {
              this.byteStreamControllers.delete(streamHeader.streamId);
            }
          },
        });
        streamHandlerCallback(
          new ByteStreamReader(
            info,
            compressed
              ? inflateRawByteChunkStream(stream, streamHeader.streamId, this.maxPayloadByteLength)
              : stream.pipeThrough(ensureOrderedChunks(streamHeader.streamId)),
            // `totalLength` is the pre-compression size, and the reader counts decompressed bytes,
            // so it applies to both paths (mirrors text).
            bigIntToNumber(streamHeader.totalLength),
          ),
          {
            identity: participantIdentity,
          },
        );
        return;
      }
      case 'textHeader': {
        // The transcription tap runs alongside the application handler, each with its own reader,
        // so the SDK can rebuild transcription events without taking the reserved topic away from
        // an application that reads it too. `listenerCount` keeps the "nobody wants this stream,
        // drop it" behavior intact when no one has subscribed.
        const streamHandlerCallbacks: Array<TextStreamHandler> = [];
        if (
          streamHeader.topic === TRANSCRIPTION_TOPIC &&
          this.listenerCount('transcriptionStreamArrived') > 0
        ) {
          streamHandlerCallbacks.push((reader, { identity }) => {
            this.emit('transcriptionStreamArrived', { reader, participantIdentity: identity });
          });
        }
        const applicationCallback = this.textStreamHandlers.get(streamHeader.topic);
        if (applicationCallback) {
          streamHandlerCallbacks.push(applicationCallback);
        }
        if (streamHandlerCallbacks.length === 0) {
          this.log.debug(
            'ignoring incoming text stream due to no handler for topic',
            streamHeader.topic,
          );
          return;
        }

        const info: TextStreamInfo = {
          id: streamHeader.streamId,
          mimeType: streamHeader.mimeType,
          size: streamHeader.totalLength ? Number(streamHeader.totalLength) : undefined,
          topic: streamHeader.topic,
          timestamp: Number(streamHeader.timestamp),
          attributes: streamHeader.attributes,
          encryptionType,
          attachedStreamIds: streamHeader.contentHeader.value.attachedStreamIds,
        };

        // Determine if the byte payload needs to be decompressed.
        let compressed;
        switch (streamHeader.compression) {
          case DataStream_CompressionType.DEFLATE_RAW:
            if (!isDeflateRawCompressionSupported()) {
              // NOTE: this shouldn't really ever happen, if this warning is logged then the sender
              // isn't properly abiding by the data streams v2 protocol.
              log.warn(
                `Data stream ${streamHeader.streamId} received with deflate-raw compression, but this browser does not support deflate-raw decompression. Dropping...`,
              );
              return;
            }
            compressed = true;
            break;
          case DataStream_CompressionType.NONE:
            compressed = false;
            break;
          default:
            // NOTE: this shouldn't really ever happen, if this warning is logged then the sender
            // isn't properly abiding by the data streams v2 protocol.
            log.warn(
              `Data stream ${streamHeader.streamId} received with unknown compression type ${streamHeader.compression}, dropping...`,
            );
            return;
        }

        // Single-packet stream: the entire payload was smuggled into the header's `inlineContent`.
        // Synthesize an already-complete stream and skip waiting for chunk/trailer packets.
        const inlineContent = streamHeader.inlineContent as NonSharedUint8Array;
        if (typeof inlineContent !== 'undefined') {
          // Inline text is the raw UTF-8 payload, optionally deflate-raw compressed. `content` is
          // computed once and shared: when compressed it is a promise, so each inline stream awaits
          // the same decompression rather than repeating it.
          const content = compressed
            ? deflateRawDecompress(inlineContent, this.maxPayloadByteLength)
            : inlineContent;
          for (const streamHandlerCallback of streamHandlerCallbacks) {
            streamHandlerCallback(
              new TextStreamReader(
                info,
                createInlineStream(streamHeader.streamId, content),
                bigIntToNumber(streamHeader.totalLength),
              ),
              { identity: participantIdentity },
            );
          }
          return;
        }

        if (this.textStreamControllers.has(streamHeader.streamId)) {
          throw new DataStreamError(
            `A data stream read is already in progress for a stream with id ${streamHeader.streamId}.`,
            DataStreamErrorReason.AlreadyOpened,
          );
        }

        // A plain-text transcript is display text, streamed while the speech plays. A lost chunk
        // costs it a few words, but failing the stream would freeze the rest of the segment. Other
        // text streams can carry payloads that a hole would corrupt, so they still fail on a gap.
        const skipGaps = streamHeader.topic === TRANSCRIPTION_TOPIC;

        const group: TextStreamControllerGroup = {
          info,
          sendingParticipantIdentity: participantIdentity,
          controllers: [],
          receivedBytes: 0,
        };
        this.textStreamControllers.set(streamHeader.streamId, group);

        for (const streamHandlerCallback of streamHandlerCallbacks) {
          let streamController: ReadableStreamDefaultController<DataStream_Chunk>;
          const stream = new ReadableStream<DataStream_Chunk>({
            start: (controller) => {
              streamController = controller;
              group.controllers.push(controller);
            },
            cancel: () => {
              // This consumer's side of the pipe chain errored (e.g. `ensureOrderedChunks` saw a
              // gap) or was cancelled, which cancels this source stream. Drop its controller so later
              // chunks and the trailer skip it rather than hitting a closed controller, and
              // unregister the stream once no consumers remain.
              const index = group.controllers.indexOf(streamController);
              if (index !== -1) {
                group.controllers.splice(index, 1);
              }
              if (
                group.controllers.length === 0 &&
                this.textStreamControllers.get(streamHeader.streamId) === group
              ) {
                this.textStreamControllers.delete(streamHeader.streamId);
              }
            },
          });
          streamHandlerCallback(
            new TextStreamReader(
              info,
              compressed
                ? inflateRawChunkStream(stream, streamHeader.streamId, this.maxPayloadByteLength)
                : stream.pipeThrough(ensureOrderedChunks(streamHeader.streamId, { skipGaps })),
              // `totalLength` is the pre-compression size, and the reader sees decompressed bytes,
              // so it applies to both paths.
              bigIntToNumber(streamHeader.totalLength),
            ),
            { identity: participantIdentity },
          );
        }
        return;
      }
    }
  }

  /**
   * `maxPayloadByteLength` is enforced here, as each chunk arrives, rather than downstream in the
   * reader's pipe chain: `controller.enqueue` ignores backpressure, so a check behind `pipeThrough`
   * would never run while the reader is paused and the payload would buffer unbounded. This counts
   * wire bytes, so for compressed streams it counts compressed bytes (their decompressed output is
   * capped separately, as a decompression-bomb guard).
   */
  private handleStreamChunk(chunk: DataStream_Chunk, encryptionType: Encryption_Type) {
    const fileBuffer = this.byteStreamControllers.get(chunk.streamId);
    if (fileBuffer) {
      fileBuffer.receivedBytes += chunk.content.length;
      if (fileBuffer.info.encryptionType !== encryptionType) {
        fileBuffer.controller.error(
          new DataStreamError(
            `Encryption type mismatch for stream ${chunk.streamId}. Expected ${encryptionType}, got ${fileBuffer.info.encryptionType}`,
            DataStreamErrorReason.EncryptionTypeMismatch,
          ),
        );
        this.byteStreamControllers.delete(chunk.streamId);
      } else if (fileBuffer.receivedBytes > this.maxPayloadByteLength) {
        fileBuffer.controller.error(
          new DataStreamError(
            `Data stream ${chunk.streamId} exceeds the maximum payload size of ${this.maxPayloadByteLength} bytes`,
            DataStreamErrorReason.PayloadTooLarge,
          ),
        );
        this.byteStreamControllers.delete(chunk.streamId);
      } else {
        fileBuffer.controller.enqueue(chunk);
      }
    }
    const textGroup = this.textStreamControllers.get(chunk.streamId);
    if (textGroup) {
      textGroup.receivedBytes += chunk.content.length;
      if (textGroup.info.encryptionType !== encryptionType) {
        const error = new DataStreamError(
          `Encryption type mismatch for stream ${chunk.streamId}. Expected ${encryptionType}, got ${textGroup.info.encryptionType}`,
          DataStreamErrorReason.EncryptionTypeMismatch,
        );
        for (const controller of textGroup.controllers) {
          controller.error(error);
        }
        this.textStreamControllers.delete(chunk.streamId);
      } else if (textGroup.receivedBytes > this.maxPayloadByteLength) {
        const error = new DataStreamError(
          `Data stream ${chunk.streamId} exceeds the maximum payload size of ${this.maxPayloadByteLength} bytes`,
          DataStreamErrorReason.PayloadTooLarge,
        );
        for (const controller of textGroup.controllers) {
          controller.error(error);
        }
        this.textStreamControllers.delete(chunk.streamId);
      } else {
        for (const controller of textGroup.controllers) {
          controller.enqueue(chunk);
        }
      }
    }
  }

  private handleStreamTrailer(trailer: DataStream_Trailer, encryptionType: Encryption_Type) {
    const textGroup = this.textStreamControllers.get(trailer.streamId);
    if (textGroup) {
      if (textGroup.info.encryptionType !== encryptionType) {
        const error = new DataStreamError(
          `Encryption type mismatch for stream ${trailer.streamId}. Expected ${encryptionType}, got ${textGroup.info.encryptionType}`,
          DataStreamErrorReason.EncryptionTypeMismatch,
        );
        for (const controller of textGroup.controllers) {
          controller.error(error);
        }
      } else {
        // One `info` per stream, so this merge is visible to every consumer's reader.
        textGroup.info.attributes = { ...textGroup.info.attributes, ...trailer.attributes };
        if (trailer.reason) {
          // A non-empty reason marks an abnormal close by the sender (e.g. an aborted send);
          // surface it as an error rather than pretending the stream completed.
          const error = new DataStreamError(
            `Data stream ${trailer.streamId} closed abnormally: ${trailer.reason}`,
            DataStreamErrorReason.AbnormalEnd,
          );
          for (const controller of textGroup.controllers) {
            controller.error(error);
          }
        } else {
          for (const controller of textGroup.controllers) {
            controller.close();
          }
        }
      }
      this.textStreamControllers.delete(trailer.streamId);
    }

    const fileBuffer = this.byteStreamControllers.get(trailer.streamId);
    if (fileBuffer) {
      if (fileBuffer.info.encryptionType !== encryptionType) {
        fileBuffer.controller.error(
          new DataStreamError(
            `Encryption type mismatch for stream ${trailer.streamId}. Expected ${encryptionType}, got ${fileBuffer.info.encryptionType}`,
            DataStreamErrorReason.EncryptionTypeMismatch,
          ),
        );
      } else {
        fileBuffer.info.attributes = { ...fileBuffer.info.attributes, ...trailer.attributes };
        if (trailer.reason) {
          // A non-empty reason marks an abnormal close by the sender (e.g. an aborted send);
          // surface it as an error rather than pretending the stream completed.
          fileBuffer.controller.error(
            new DataStreamError(
              `Data stream ${trailer.streamId} closed abnormally: ${trailer.reason}`,
              DataStreamErrorReason.AbnormalEnd,
            ),
          );
        } else {
          fileBuffer.controller.close();
        }
      }
      this.byteStreamControllers.delete(trailer.streamId);
    }
  }
}

/**
 * Builds a `ReadableStream` that yields the given content as a single chunk and then immediately
 * closes - used to surface an inline (single-packet) data stream as a fully-formed stream. `content`
 * may be a promise (e.g. async gzip decompression); a rejection errors the stream.
 */
function createInlineStream(
  streamId: string,
  content: Uint8Array | Promise<Uint8Array>,
): ReadableStream<DataStream_Chunk> {
  return new ReadableStream<DataStream_Chunk>({
    start: async (controller) => {
      const bytes = await content;
      controller.enqueue(new DataStream_Chunk({ streamId, chunkIndex: BigInt(0), content: bytes }));
      controller.close();
    },
  });
}

/**
 * Validates that chunks are received in order, dropping duplicates and throwing if gaps are found.
 *
 * Reassembly (and, for compressed streams, a stateful decompressor) silently corrupts on duplicated
 * or out-of-order input, so duplicates are dropped (with a warning - in-order delivery is expected
 * on the reliable channel, but reconnect handling may replay) and a gap is a hard error, unless
 * `skipGaps` is set for a plain-text transcript, whose reader can live with missing words. Empty
 * chunks consume their index and are then dropped, so they never reach the reader. Applied to every
 * chunked stream, compressed or not.
 */
function ensureOrderedChunks(
  streamId: string,
  { skipGaps = false }: { skipGaps?: boolean } = {},
): TransformStream<DataStream_Chunk, DataStream_Chunk> {
  let lastChunkIndex = -1;
  // `skipGaps` applies only once the first chunk shows plain text: a gap inside a JSON transcript
  // record would leave a broken record, and a stream that lost its first chunk can't tell.
  let plainText: boolean | undefined;
  return new TransformStream({
    transform: (value, controller) => {
      const index = bigIntToNumber(value.chunkIndex);
      if (index <= lastChunkIndex) {
        log.warn(
          `ignoring duplicate chunk ${index} ${value.version > 0 ? `(version ${value.version})` : ''} for data stream ${streamId} (last processed: ${lastChunkIndex})`,
        );
        return;
      }
      if (index > lastChunkIndex + 1 && skipGaps && plainText) {
        log.warn(
          `skipping missing chunk(s) ${lastChunkIndex + 1}..${index - 1} for data stream ${streamId}`,
        );
      } else if (index > lastChunkIndex + 1) {
        throw new DataStreamError(
          `Missing chunk(s) ${lastChunkIndex + 1}..${index - 1} for data stream ${streamId} - cannot reassemble payload`,
          DataStreamErrorReason.Incomplete,
        );
      }
      lastChunkIndex = index;
      if (value.content.length === 0) {
        return;
      }
      if (skipGaps) {
        plainText ??= isPlainTextTranscript(value.content);
      }
      controller.enqueue(value);
    },
  });
}

/**
 * Whether a transcription stream whose first bytes are `content` carries plain text, or `undefined`
 * while they are blank. An agent running with `json_format` opens the stream with a JSON
 * `TimedString` (`{"`), the same test `TranscriptStreamDecoder` uses to pick JSON mode.
 */
function isPlainTextTranscript(content: Uint8Array): boolean | undefined {
  const text = new TextDecoder().decode(content).trim();
  return text === '' ? undefined : !text.startsWith('{"');
}

/** Unwraps compressed `DataStream_Chunk`s to their compressed bytes (in `chunkIndex` order), */
function chunksToBytes(): TransformStream<DataStream_Chunk, Uint8Array> {
  return new TransformStream({
    transform: (value, controller) => {
      controller.enqueue(value.content);
    },
  });
}

/** Re-wraps decompressed bytes into contiguous `DataStream_Chunk`s, skipping inflate's empty reads. */
function bytesToChunks(streamId: string): TransformStream<Uint8Array, DataStream_Chunk> {
  let outIndex = 0;
  return new TransformStream({
    transform: (value, controller) => {
      // Inflate can emit empty reads; only synthesize a chunk when there is content.
      if (value.byteLength > 0) {
        controller.enqueue(
          new DataStream_Chunk({
            streamId,
            chunkIndex: numberToBigInt(outIndex),
            content: value,
          }),
        );
        outIndex += 1;
      }
    },
  });
}

/**
 * Reframes decompressed byte chunks onto UTF-8 character boundaries via a streaming `TextDecoder`
 * (a write larger than the MTU spans several packets, which may split a codepoint), so each
 * synthesized text chunk decodes independently. The `flush` emits the decoder's trailing bytes.
 */
function bytesToDecodedUtf8(streamId: string): TransformStream<Uint8Array, DataStream_Chunk> {
  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();

  let outIndex = 0;
  const decodeOrThrow = (bytes?: Uint8Array): string => {
    try {
      return bytes ? decoder.decode(bytes, { stream: true }) : decoder.decode();
    } catch (err) {
      throw new DataStreamError(
        `Cannot decode compressed data stream ${streamId} as text: ${err}`,
        DataStreamErrorReason.DecodeFailed,
      );
    }
  };

  return new TransformStream({
    transform: (value, controller) => {
      const text = decodeOrThrow(value);
      // Everything so far may have been a partial codepoint; only emit once we have characters.
      if (text.length > 0) {
        controller.enqueue(
          new DataStream_Chunk({
            streamId,
            chunkIndex: numberToBigInt(outIndex),
            content: encoder.encode(text),
          }),
        );
        outIndex += 1;
      }
    },
    flush: (controller) => {
      const tail = decodeOrThrow();
      if (tail.length > 0) {
        controller.enqueue(
          new DataStream_Chunk({
            streamId,
            chunkIndex: numberToBigInt(outIndex),
            content: encoder.encode(tail),
          }),
        );
        outIndex += 1;
      }
    },
  });
}

/**
 * Transforms a stream of deflate-raw-compressed byte `DataStream_Chunk`s into a stream of
 * decompressed chunks, so `ByteStreamReader` consumes it unchanged. All chunk contents are fed (in
 * `chunkIndex` order) through ONE raw-deflate decompressor for the stream's lifetime; decompressed
 * output is re-wrapped as chunks as soon as it is produced. The sender (sendFile) compresses the
 * whole payload in one shot, but the format also supports a single context-takeover stream
 * sync-flushed at write boundaries, so a future incremental streamBytes could compress with no
 * protocol change. Errors and cancellation propagate through the pipe chain.
 */
function inflateRawByteChunkStream(
  raw: ReadableStream<DataStream_Chunk>,
  streamId: string,
  maxPayloadByteLength: number,
): ReadableStream<DataStream_Chunk> {
  return raw
    .pipeThrough(ensureOrderedChunks(streamId))
    .pipeThrough(chunksToBytes())
    .pipeThrough(inflateRawTransform())
    .pipeThrough(maxDecompressedLengthGuard(streamId, maxPayloadByteLength))
    .pipeThrough(bytesToChunks(streamId));
}

/**
 * Transforms a stream of deflate-raw-compressed text `DataStream_Chunk`s into a stream of
 * decompressed chunks, so `TextStreamReader` consumes it unchanged. Builds on
 * {@link inflateRawByteChunkStream} (single decompressor + ordering guard) and adds a streaming
 * `TextDecoder` that reframes the decompressed bytes on UTF-8 character boundaries so each
 * synthesized chunk decodes independently. Errors and cancellation propagate through the pipe chain.
 */
function inflateRawChunkStream(
  raw: ReadableStream<DataStream_Chunk>,
  streamId: string,
  maxPayloadByteLength: number,
): ReadableStream<DataStream_Chunk> {
  return raw
    .pipeThrough(ensureOrderedChunks(streamId))
    .pipeThrough(chunksToBytes())
    .pipeThrough(inflateRawTransform())
    .pipeThrough(maxDecompressedLengthGuard(streamId, maxPayloadByteLength))
    .pipeThrough(bytesToDecodedUtf8(streamId));
}

/**
 * Caps the total decompressed byte count of a compressed stream (decompression-bomb guard): a
 * tiny compressed payload can inflate to an arbitrarily large output, so the decompressor's
 * output is bounded rather than trusting the wire size. Exceeding the cap errors the stream with
 * `PayloadTooLarge`.
 */
function maxDecompressedLengthGuard(
  streamId: string,
  maxByteLength: number,
): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream({
    transform: (value, controller) => {
      total += value.byteLength;
      if (total > maxByteLength) {
        throw new DataStreamError(
          `Data stream ${streamId} exceeds the maximum payload size of ${maxByteLength} bytes`,
          DataStreamErrorReason.PayloadTooLarge,
        );
      }
      controller.enqueue(value);
    },
  });
}

import {
  DataPacket,
  DataPacket_Kind,
  EncryptedPacket,
  Encryption_Type,
  JoinResponse,
  ConnectionQuality as ProtoConnectionQuality,
  ReconnectResponse,
  UserPacket,
} from '@livekit/protocol';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignalClientEvent, SignalConnectionState, type SignalOptions } from '../api/SignalClient';
import type { DataPacketBuffer } from '../utils/dataPacketBuffer';
import DefaultReconnectPolicy from './DefaultReconnectPolicy';
import PCTransport from './PCTransport';
import { PCTransportState } from './PCTransportManager';
import RTCEngine, { DataChannelKind } from './RTCEngine';
import type { ReconnectContext, ReconnectPolicy } from './ReconnectPolicy';
import { roomOptionDefaults } from './defaults';
import {
  ConnectionError,
  ConnectionErrorReason,
  PublishDataError,
  UnexpectedConnectionState,
} from './errors';
import { EngineEvent } from './events';
import CriticalTimers from './timers';
import { Future } from './utils';

describe('RTCEngine', () => {
  const originalRTCRtpSender = window.RTCRtpSender;
  const originalRTCRtpScriptTransform = (window as unknown as { RTCRtpScriptTransform?: unknown })
    .RTCRtpScriptTransform;
  const originalUserAgent = navigator.userAgent;

  afterEach(() => {
    Object.defineProperty(window, 'RTCRtpSender', {
      configurable: true,
      value: originalRTCRtpSender,
      writable: true,
    });
    Object.defineProperty(window, 'RTCRtpScriptTransform', {
      configurable: true,
      value: originalRTCRtpScriptTransform,
      writable: true,
    });
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: originalUserAgent,
    });
  });

  function stubInsertableStreamsSupport() {
    class MockRTCRtpSender {
      createEncodedStreams() {}
    }

    Object.defineProperty(window, 'RTCRtpSender', {
      configurable: true,
      value: MockRTCRtpSender,
      writable: true,
    });
  }

  function stubScriptTransformSupport() {
    Object.defineProperty(window, 'RTCRtpScriptTransform', {
      configurable: true,
      value: class MockRTCRtpScriptTransform {},
      writable: true,
    });
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    });
  }

  function makeRTCConfiguration(engine: RTCEngine) {
    return (
      engine as unknown as { makeRTCConfiguration: () => RTCConfiguration }
    ).makeRTCConfiguration();
  }

  function setupFrameMetadataSender(engine: RTCEngine, sender: RTCRtpSender, opts = {}) {
    (
      engine as unknown as {
        setupFrameMetadataSender: (sender: RTCRtpSender, opts?: unknown) => void;
      }
    ).setupFrameMetadataSender(sender, opts);
  }

  it('does not enable encoded insertable streams without E2EE or a packet trailer worker', () => {
    stubInsertableStreamsSupport();

    const engine = new RTCEngine(roomOptionDefaults);

    expect(makeRTCConfiguration(engine).encodedInsertableStreams).toBeUndefined();
  });

  it('enables encoded insertable streams when a packet trailer worker is configured', () => {
    stubInsertableStreamsSupport();

    const engine = new RTCEngine(roomOptionDefaults);
    engine.frameMetadataOptions = { worker: {} as Worker };

    expect(makeRTCConfiguration(engine).encodedInsertableStreams).toBe(true);
  });

  it('does not enable encoded insertable streams for packet trailers when script transforms are supported', () => {
    stubInsertableStreamsSupport();
    stubScriptTransformSupport();

    const engine = new RTCEngine(roomOptionDefaults);
    engine.frameMetadataOptions = { worker: {} as Worker };

    expect(makeRTCConfiguration(engine).encodedInsertableStreams).toBeUndefined();
  });

  it('enables encoded insertable streams for E2EE', () => {
    stubInsertableStreamsSupport();

    const engine = new RTCEngine(roomOptionDefaults);
    (
      engine as unknown as {
        signalOpts: {
          autoSubscribe: boolean;
          maxRetries: number;
          e2eeEnabled: boolean;
          websocketTimeout: number;
        };
      }
    ).signalOpts = {
      autoSubscribe: true,
      maxRetries: 1,
      e2eeEnabled: true,
      websocketTimeout: 15_000,
    };

    expect(makeRTCConfiguration(engine).encodedInsertableStreams).toBe(true);
  });

  it('does not create sender encoded streams when packetTrailer has no worker', () => {
    const engine = new RTCEngine({
      ...roomOptionDefaults,
      packetTrailer: {} as never,
    });
    const createEncodedStreams = vi.fn();
    const sender = {
      createEncodedStreams,
    } as unknown as RTCRtpSender;

    setupFrameMetadataSender(engine, sender);

    expect(createEncodedStreams).not.toHaveBeenCalled();
  });

  it('does not create sender passthrough streams for packet trailers when script transforms are supported', () => {
    stubScriptTransformSupport();

    const engine = new RTCEngine(roomOptionDefaults);
    engine.frameMetadataOptions = { worker: {} as Worker };
    const createEncodedStreams = vi.fn();
    const sender = {
      createEncodedStreams,
    } as unknown as RTCRtpSender;

    setupFrameMetadataSender(engine, sender);

    expect(createEncodedStreams).not.toHaveBeenCalled();
  });

  it('posts sender encode streams to the packet trailer worker when write features are enabled', () => {
    stubInsertableStreamsSupport();

    const worker = { postMessage: vi.fn() } as unknown as Worker;
    const engine = new RTCEngine(roomOptionDefaults);
    engine.frameMetadataOptions = { worker };
    const readable = {} as ReadableStream;
    const writable = {} as WritableStream;
    const createEncodedStreams = vi.fn(() => ({ readable, writable }));
    const sender = {
      createEncodedStreams,
    } as unknown as RTCRtpSender;

    setupFrameMetadataSender(engine, sender, { packetTrailer: { timestamp: true, frameId: true } });

    expect(createEncodedStreams).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledWith(
      {
        kind: 'encode',
        data: {
          readableStream: readable,
          writableStream: writable,
          packetTrailer: { timestamp: true, frameId: true },
        },
      },
      [readable, writable],
    );
  });

  it('uses RTCRtpScriptTransform for sender packet trailer writes when supported', () => {
    stubScriptTransformSupport();

    const transform = {};
    const RTCRtpScriptTransform = vi.fn(function () {
      return transform;
    });
    Object.defineProperty(window, 'RTCRtpScriptTransform', {
      configurable: true,
      value: RTCRtpScriptTransform,
      writable: true,
    });
    Object.defineProperty(globalThis, 'RTCRtpScriptTransform', {
      configurable: true,
      value: RTCRtpScriptTransform,
      writable: true,
    });

    const worker = {} as Worker;
    const engine = new RTCEngine(roomOptionDefaults);
    engine.frameMetadataOptions = { worker };
    const createEncodedStreams = vi.fn();
    const sender = {
      createEncodedStreams,
    } as unknown as RTCRtpSender;

    setupFrameMetadataSender(engine, sender, { packetTrailer: { timestamp: true } });

    expect(RTCRtpScriptTransform).toHaveBeenCalledWith(worker, {
      kind: 'encode',
      packetTrailer: { timestamp: true },
    });
    expect((sender as unknown as { transform: unknown }).transform).toBe(transform);
    expect(createEncodedStreams).not.toHaveBeenCalled();
  });

  describe('sendDataPacket', () => {
    const MAX_DATA_PACKET_SIZE = 64 * 1024 - 1; // 65535 bytes (64 KB - 1)
    function stubConnectedEngine(
      engine: RTCEngine,
      maxDataPacketSize: number = MAX_DATA_PACKET_SIZE,
    ) {
      const dc = new FakeDataChannel();
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: false,
        ensurePublisherConnected: vi.fn().mockResolvedValue(undefined),
        pcManager: {
          getMaxPublisherMessageSize: vi.fn(() => maxDataPacketSize),
        },
      });
      attachFakeChannel(engine, 'reliableChannel', dc);
      return dc.send;
    }

    it('rejects packets larger than the max data packet size', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const send = stubConnectedEngine(engine);

      // The serialized packet includes protobuf framing on top of the payload, so a payload at the
      // limit is already guaranteed to exceed it once serialized.
      const packet = new DataPacket({
        kind: DataPacket_Kind.RELIABLE,
        value: {
          case: 'user',
          value: new UserPacket({ payload: new Uint8Array(MAX_DATA_PACKET_SIZE) }),
        },
      });

      await expect(engine.sendDataPacket(packet, DataChannelKind.RELIABLE)).rejects.toBeInstanceOf(
        PublishDataError,
      );
      expect(send).not.toHaveBeenCalled();
    });

    it('does not reject packets if the max data packet size is 0', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const send = stubConnectedEngine(engine, 0);

      const packet = new DataPacket({
        kind: DataPacket_Kind.RELIABLE,
        value: {
          case: 'user',
          value: new UserPacket({ payload: new Uint8Array(100) }),
        },
      });

      // Sending the packet should succeed, there isn't a size limit
      await expect(
        engine.sendDataPacket(packet, DataChannelKind.RELIABLE),
      ).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('sends packets within the max data packet size', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const send = stubConnectedEngine(engine);

      const packet = new DataPacket({
        kind: DataPacket_Kind.RELIABLE,
        value: {
          case: 'user',
          value: new UserPacket({ payload: new Uint8Array(1024) }),
        },
      });

      await expect(
        engine.sendDataPacket(packet, DataChannelKind.RELIABLE),
      ).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  class FakeDataChannel extends EventTarget {
    bufferedAmount = 0;

    bufferedAmountLowThreshold = 64 * 1024;

    readyState: RTCDataChannelState = 'open';

    send = vi.fn();

    close = vi.fn(() => {
      this.readyState = 'closing';
    });
  }

  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  /** The reliable channel's private replay buffer — reached through casts, as tests do for engine privates. */
  const reliableBuffer = (engine: RTCEngine) =>
    (engine as unknown as { reliableChannel: { messageBuffer: DataPacketBuffer } }).reliableChannel
      .messageBuffer;

  type ChannelField = 'reliableChannel' | 'lossyChannel' | 'dataTrackChannel';
  const engineChannel = (engine: RTCEngine, field: ChannelField) =>
    (
      engine as unknown as Record<
        ChannelField,
        { attach(dc: RTCDataChannel): void; invalidateWaiters(reason: string): void }
      >
    )[field];
  /** Attach a fake handle to one of the engine's flow-control wrappers. */
  const attachFakeChannel = (engine: RTCEngine, field: ChannelField, dc: FakeDataChannel) =>
    engineChannel(engine, field).attach(dc as unknown as RTCDataChannel);

  describe('resendReliableMessagesForResume', () => {
    it('does not let a concurrent reliable send interleave into the resume replay', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const dc = new FakeDataChannel();
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: false,
        ensurePublisherConnected: vi.fn().mockResolvedValue(undefined),
        pcManager: {
          getMaxPublisherMessageSize: vi.fn(() => 64 * 1024 - 1),
        },
      });
      attachFakeChannel(engine, 'reliableChannel', dc);

      // Two messages queued for replay, and a full buffer so the replay parks on
      // waitForBufferHeadroom before its first send.
      const replayed1 = new Uint8Array([1]);
      const replayed2 = new Uint8Array([2]);
      const buffer = reliableBuffer(engine);
      buffer.push({ data: replayed1, sequence: 1, sent: true });
      buffer.push({ data: replayed2, sequence: 2, sent: true });
      dc.bufferedAmount = 2 * 1024 * 1024; // above the reliable high-water mark

      const replay = (
        engine as unknown as { resendReliableMessagesForResume: (seq: number) => Promise<void> }
      ).resendReliableMessagesForResume(0);
      await tick();

      // A send racing the replay: its sequence is assigned immediately, but it must not hit the
      // wire before the replayed (lower-sequence) messages, or receivers discard those as dupes.
      const concurrentSend = engine.sendDataPacket(
        new DataPacket({
          kind: DataPacket_Kind.RELIABLE,
          value: { case: 'user', value: new UserPacket({ payload: new Uint8Array([3]) }) },
        }),
        DataChannelKind.RELIABLE,
      );
      await tick();

      // Buffer drains: the replay must finish its whole batch before the concurrent send.
      dc.bufferedAmount = 0;
      dc.dispatchEvent(new Event('bufferedamountlow'));
      await Promise.all([replay, concurrentSend]);

      expect(dc.send).toHaveBeenCalledTimes(3);
      expect(dc.send.mock.calls[0][0]).toBe(replayed1);
      expect(dc.send.mock.calls[1][0]).toBe(replayed2);
      expect(dc.send.mock.calls[2][0]).not.toBe(replayed1);
      expect(dc.send.mock.calls[2][0]).not.toBe(replayed2);
    });
  });

  describe('reliable sends during teardown windows', () => {
    const makePacket = (byte: number) =>
      new DataPacket({
        kind: DataPacket_Kind.RELIABLE,
        value: { case: 'user', value: new UserPacket({ payload: new Uint8Array([byte]) }) },
      });

    function stubEngine(engine: RTCEngine, dc: FakeDataChannel) {
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: false,
        ensurePublisherConnected: vi.fn().mockResolvedValue(undefined),
        pcManager: {
          getMaxPublisherMessageSize: vi.fn(() => 64 * 1024 - 1),
        },
      });
      attachFakeChannel(engine, 'reliableChannel', dc);
      return reliableBuffer(engine);
    }

    it('resolves and queues the packet for replay when the wait is torn down transiently', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const dc = new FakeDataChannel();
      const buffer = stubEngine(engine, dc);

      // Park the send on a full buffer, then invalidate the channel (reconnect/replacement).
      dc.bufferedAmount = 2 * 1024 * 1024;
      const send = engine.sendDataPacket(makePacket(1), DataChannelKind.RELIABLE);
      await tick();
      engineChannel(engine, 'reliableChannel').invalidateWaiters('data channels recreated');

      // The send must not surface the teardown — the packet is queued for the resume replay.
      await expect(send).resolves.toBeUndefined();
      expect(dc.send).not.toHaveBeenCalled();
      expect(buffer.length).toBe(1);
      expect(buffer.getAll()[0].sent).toBe(false);

      // The replay then delivers it.
      dc.bufferedAmount = 0;
      await (
        engine as unknown as { resendReliableMessagesForResume: (seq: number) => Promise<void> }
      ).resendReliableMessagesForResume(0);
      expect(dc.send).toHaveBeenCalledTimes(1);
      expect(buffer.getAll()[0].sent).toBe(true);
    });

    it('still rejects when the engine is closed while waiting', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const dc = new FakeDataChannel();
      stubEngine(engine, dc);

      dc.bufferedAmount = 2 * 1024 * 1024;
      const send = engine.sendDataPacket(makePacket(1), DataChannelKind.RELIABLE);
      await tick();
      Object.assign(engine as unknown as Record<string, unknown>, { _isClosed: true });
      engineChannel(engine, 'reliableChannel').invalidateWaiters('engine closed');

      await expect(send).rejects.toBeInstanceOf(UnexpectedConnectionState);
      expect(dc.send).not.toHaveBeenCalled();
    });

    it('queues without waiting while a reconnect attempt is in progress', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const dc = new FakeDataChannel();
      const buffer = stubEngine(engine, dc);
      Object.assign(engine as unknown as Record<string, unknown>, { attemptingReconnect: true });

      // Even with a full buffer, the send resolves immediately instead of parking.
      dc.bufferedAmount = 2 * 1024 * 1024;
      await expect(
        engine.sendDataPacket(makePacket(1), DataChannelKind.RELIABLE),
      ).resolves.toBeUndefined();
      expect(dc.send).not.toHaveBeenCalled();
      expect(buffer.length).toBe(1);
      expect(buffer.getAll()[0].sent).toBe(false);
    });
  });

  describe('sendDataTrackFrame', () => {
    it('ensures the publisher is connected before sending (direct data-track path)', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const dc = new FakeDataChannel();
      // The channel only becomes available once the publisher connection has been established —
      // mirroring the lazily negotiated publisher case that Room's packetAvailable path hits.
      const ensurePublisherConnected = vi.fn(async () => {
        attachFakeChannel(engine, 'dataTrackChannel', dc);
      });
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: false,
        ensurePublisherConnected,
      });

      await engine.sendDataTrackFrame(new Uint8Array([1]));

      expect(ensurePublisherConnected).toHaveBeenCalledWith(DataChannelKind.DATA_TRACK_LOSSY);
      expect(dc.send).toHaveBeenCalledTimes(1);
    });

    it('keeps each channel’s byterate stat isolated from the other’s traffic', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const dc = new FakeDataChannel();
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: false,
        ensurePublisherConnected: vi.fn().mockResolvedValue(undefined),
      });
      attachFakeChannel(engine, 'lossyChannel', dc);
      attachFakeChannel(engine, 'dataTrackChannel', dc);
      const lossyStat = () =>
        (engine as unknown as { lossyChannel: { statCurrentBytes: number } }).lossyChannel
          .statCurrentBytes;

      // Data-track traffic (sendDataTrackFrame → data-track channel) must not move the LOSSY channel's
      // stat — it would inflate the lossy channel's dynamically tuned drop threshold with traffic
      // that channel never carries.
      await engine.sendDataTrackFrame(new Uint8Array(1000));
      expect(lossyStat()).toBe(0);

      // A plain lossy publishData packet goes through sendDataPacket → lossy channel.
      const lossyPacket = new DataPacket({
        kind: DataPacket_Kind.LOSSY,
        value: { case: 'user', value: new UserPacket({ payload: new Uint8Array(100) }) },
      });
      await engine.sendDataPacket(lossyPacket, DataChannelKind.LOSSY);
      expect(lossyStat()).toBeGreaterThan(0);
    });
  });

  describe('data channel encryption type', () => {
    it('marks outgoing encrypted packets as GCM', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const dc = new FakeDataChannel();
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: false,
        ensurePublisherConnected: vi.fn().mockResolvedValue(undefined),
        e2eeManager: {
          isDataChannelEncryptionEnabled: true,
          encryptData: vi.fn(async (payload: Uint8Array) => ({
            payload,
            iv: new Uint8Array(12),
            keyIndex: 0,
          })),
        },
      });
      attachFakeChannel(engine, 'reliableChannel', dc);

      await engine.sendDataPacket(
        new DataPacket({
          kind: DataPacket_Kind.RELIABLE,
          value: { case: 'user', value: new UserPacket({ payload: new Uint8Array([1, 2, 3]) }) },
        }),
        DataChannelKind.RELIABLE,
      );

      const sent = DataPacket.fromBinary(dc.send.mock.calls[0][0]);
      expect(sent.value.case).toBe('encryptedPacket');
      expect((sent.value.value as EncryptedPacket).encryptionType).toBe(Encryption_Type.GCM);
    });
  });

  describe('waitForBufferHeadroom', () => {
    it('rejects parked waiters and releases the lock when the data channels are invalidated', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const dc = new FakeDataChannel();
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: false,
      });
      attachFakeChannel(engine, 'reliableChannel', dc);

      // Park a waiter: buffer above the reliable high-water mark, holding the headroom lock.
      dc.bufferedAmount = 2 * 1024 * 1024;
      const parked = engine.waitForBufferHeadroom(DataChannelKind.RELIABLE);
      // Swallow the expected rejection so it can't surface as unhandled before we assert on it.
      parked.catch(() => {});
      await tick();

      // The channel object gets abandoned (e.g. createDataChannels on the Safari resume path).
      engineChannel(engine, 'reliableChannel').invalidateWaiters('data channels recreated');

      await expect(parked).rejects.toBeInstanceOf(UnexpectedConnectionState);

      // The lock must be free again: a wait against the fresh, drained channel resolves instead
      // of queueing forever behind the stranded waiter.
      dc.bufferedAmount = 0;
      await expect(engine.waitForBufferHeadroom(DataChannelKind.RELIABLE)).resolves.toBeUndefined();
    });
  });

  describe('createDataChannels', () => {
    it('makes the next sender wait for replacement channels to open', () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const pcManager = {
        createPublisherDataChannel: vi.fn((label: string) =>
          Object.assign(new FakeDataChannel(), { label }),
        ),
      };
      const connected = Promise.resolve();
      Object.assign(engine as unknown as Record<string, unknown>, {
        pcManager,
        publisherConnectionPromise: connected,
      });
      const internals = engine as unknown as {
        createDataChannels: () => void;
        publisherConnectionPromise?: Promise<void>;
        dataChannels: { lossy: { stopThresholdTuning: () => void } };
      };

      // First creation (nothing to replace) keeps the memoized readiness check.
      internals.createDataChannels();
      expect(internals.publisherConnectionPromise).toBe(connected);

      // Recreation (the Safari null-id resume path) swaps in channels that start out connecting.
      internals.createDataChannels();
      expect(internals.publisherConnectionPromise).toBeUndefined();

      internals.dataChannels.lossy.stopThresholdTuning();
    });

    it.each([
      ['publisher-only', 18, true],
      ['publisher-only', 17, false],
      ['publisher-only', undefined, false],
      ['subscriber-primary', 18, false],
    ])(
      'mode %s with server protocol %s creates negotiated channels: %s',
      (mode, protocol, expected) => {
        const engine = new RTCEngine(roomOptionDefaults);
        const pcManager = {
          mode,
          createPublisherDataChannel: vi.fn((label: string) =>
            Object.assign(new FakeDataChannel(), { label }),
          ),
        };
        Object.assign(engine as unknown as Record<string, unknown>, {
          pcManager,
          latestJoinResponse: { serverInfo: protocol === undefined ? undefined : { protocol } },
        });
        const internals = engine as unknown as {
          createDataChannels: () => void;
          dataChannels: {
            publisherChannelsNegotiated: boolean;
            lossy: { stopThresholdTuning: () => void };
          };
        };

        internals.createDataChannels();

        expect(internals.dataChannels.publisherChannelsNegotiated).toBe(expected);
        internals.dataChannels.lossy.stopThresholdTuning();
      },
    );
  });

  describe('handleDataChannelClose', () => {
    function stubCloseEnv(
      engine: RTCEngine,
      { closed, publisherState }: { closed: boolean; publisherState: RTCPeerConnectionState },
    ) {
      const error = vi.fn();
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: closed,
        log: { error },
        pcManager: {
          publisher: { getConnectionState: () => publisherState },
        },
      });
      return error;
    }

    function fireClose(engine: RTCEngine, kind: DataChannelKind) {
      (
        engine as unknown as {
          handleDataChannelClose: (kind: DataChannelKind) => () => void;
        }
      ).handleDataChannelClose(kind)();
    }

    it('logs an error when a publisher channel closes while connected', () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const error = stubCloseEnv(engine, { closed: false, publisherState: 'connected' });

      fireClose(engine, DataChannelKind.RELIABLE);

      expect(error).toHaveBeenCalledOnce();
      expect(error.mock.calls[0][0]).toContain('RELIABLE');
    });

    it('stays quiet when the engine is already closed', () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const error = stubCloseEnv(engine, { closed: true, publisherState: 'connected' });

      fireClose(engine, DataChannelKind.RELIABLE);

      expect(error).not.toHaveBeenCalled();
    });

    it('stays quiet when the publisher PC is no longer connected', () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const error = stubCloseEnv(engine, { closed: false, publisherState: 'closed' });

      fireClose(engine, DataChannelKind.RELIABLE);

      expect(error).not.toHaveBeenCalled();
    });
  });

  describe('local connection quality Lost handling', () => {
    // The engine reacts to the server's own verdict: a sustained local `LOST` while
    // connected and publishing means our media isn't reaching the server, so it forces
    // a full reconnect. (A genuine `LOST` can't be produced from a browser page — any
    // live sender keeps RTCP flowing — so the behavior is unit tested here rather than
    // in the e2e suite.) `connectionQualityLostTimeout` in RTCEngine.ts is 5s.
    const LOST_TIMEOUT_MS = 10_000;
    const LOCAL_SID = 'PA_local';

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** An engine primed to satisfy the reconnect guard: connected, publishing, not closed. */
    function primeEngine(overrides: { activeSenders?: boolean; pcState?: number } = {}) {
      const engine = new RTCEngine(roomOptionDefaults);
      const internals = engine as unknown as {
        _isClosed: boolean;
        participantSid: string;
        // PCState is a private enum; Connected is 1, Reconnecting is 3.
        pcState: number;
        attemptingReconnect: boolean;
        pcManager: unknown;
        handleDisconnect: (connection: string, reason?: number) => void;
        handleLocalConnectionQuality: (update: unknown) => void;
      };
      internals._isClosed = false;
      internals.participantSid = LOCAL_SID;
      internals.pcState = overrides.pcState ?? 1; // PCState.Connected
      internals.attemptingReconnect = false;
      internals.pcManager = {
        publisher: {
          getSenders: () =>
            overrides.activeSenders === false ? [] : [{ track: { readyState: 'live' } }],
        },
      };
      const handleDisconnect = vi.fn();
      internals.handleDisconnect = handleDisconnect;
      return { engine, internals, handleDisconnect };
    }

    function qualityUpdate(sid: string, quality: ProtoConnectionQuality) {
      return { updates: [{ participantSid: sid, quality }] };
    }

    it('forces a full reconnect after a sustained local Lost while publishing', () => {
      const { engine, internals, handleDisconnect } = primeEngine();

      internals.handleLocalConnectionQuality(qualityUpdate(LOCAL_SID, ProtoConnectionQuality.LOST));

      // still pending — the reconnect only fires once the timeout elapses
      expect(engine.fullReconnectOnNext).toBe(false);
      expect(handleDisconnect).not.toHaveBeenCalled();

      vi.advanceTimersByTime(LOST_TIMEOUT_MS);

      expect(engine.fullReconnectOnNext).toBe(true);
      expect(handleDisconnect).toHaveBeenCalledTimes(1);
    });

    it('cancels the pending reconnect when quality recovers before the timeout', () => {
      const { engine, internals, handleDisconnect } = primeEngine();

      internals.handleLocalConnectionQuality(qualityUpdate(LOCAL_SID, ProtoConnectionQuality.LOST));
      vi.advanceTimersByTime(LOST_TIMEOUT_MS / 2);
      internals.handleLocalConnectionQuality(
        qualityUpdate(LOCAL_SID, ProtoConnectionQuality.EXCELLENT),
      );
      vi.advanceTimersByTime(LOST_TIMEOUT_MS);

      expect(engine.fullReconnectOnNext).toBe(false);
      expect(handleDisconnect).not.toHaveBeenCalled();
    });

    it('does not reconnect on Lost when there are no active publisher senders', () => {
      const { engine, internals, handleDisconnect } = primeEngine({ activeSenders: false });

      internals.handleLocalConnectionQuality(qualityUpdate(LOCAL_SID, ProtoConnectionQuality.LOST));
      vi.advanceTimersByTime(LOST_TIMEOUT_MS);

      expect(engine.fullReconnectOnNext).toBe(false);
      expect(handleDisconnect).not.toHaveBeenCalled();
    });

    it('does not reconnect on Lost when the pc is not connected', () => {
      const { engine, internals, handleDisconnect } = primeEngine({ pcState: 3 }); // Reconnecting

      internals.handleLocalConnectionQuality(qualityUpdate(LOCAL_SID, ProtoConnectionQuality.LOST));
      vi.advanceTimersByTime(LOST_TIMEOUT_MS);

      expect(engine.fullReconnectOnNext).toBe(false);
      expect(handleDisconnect).not.toHaveBeenCalled();
    });

    it('ignores Lost quality reported for other participants', () => {
      const { engine, internals, handleDisconnect } = primeEngine();

      internals.handleLocalConnectionQuality(
        qualityUpdate('PA_other', ProtoConnectionQuality.LOST),
      );
      vi.advanceTimersByTime(LOST_TIMEOUT_MS);

      expect(engine.fullReconnectOnNext).toBe(false);
      expect(handleDisconnect).not.toHaveBeenCalled();
    });
  });

  describe('closing during a full reconnect', () => {
    interface ReconnectInternals {
      _isClosed: boolean;
      url: string;
      token: string;
      signalOpts: SignalOptions;
      attemptReconnect: () => Promise<void>;
      configure: () => Promise<void>;
      waitForPCReconnected: () => Promise<void>;
      reconnectAbortController?: AbortController;
    }

    function primeEngine() {
      const engine = new RTCEngine({ ...roomOptionDefaults, singlePeerConnection: false });
      const internals = engine as unknown as ReconnectInternals;
      internals._isClosed = false;
      internals.url = 'wss://test.livekit.io';
      internals.token = 'test-token';
      internals.signalOpts = { autoSubscribe: true, maxRetries: 1, websocketTimeout: 15_000 };
      engine.fullReconnectOnNext = true;
      const configure = vi.spyOn(internals, 'configure').mockResolvedValue();
      vi.spyOn(internals, 'waitForPCReconnected').mockResolvedValue();
      const join = vi
        .spyOn(engine.client, 'join')
        .mockResolvedValue(new JoinResponse({ subscriberPrimary: true }));
      return { engine, internals, configure, join };
    }

    it('does not join after close completes while reconnect cleanup is pending', async () => {
      const { engine, internals, join } = primeEngine();
      const cleanupStarted = new Future<void, Error>();
      const finishCleanup = new Future<void, Error>();
      vi.spyOn(engine, 'cleanupPeerConnections').mockImplementationOnce(async () => {
        cleanupStarted.resolve?.();
        await finishCleanup.promise;
      });

      const reconnect = internals.attemptReconnect();
      await cleanupStarted.promise;
      const controller = internals.reconnectAbortController;
      expect(controller).toBeDefined();
      await engine.close();
      expect(controller?.signal.aborted).toBe(true);
      expect(internals.reconnectAbortController).toBeUndefined();
      finishCleanup.resolve?.();
      await reconnect;

      expect(internals.reconnectAbortController).toBeUndefined();
      expect(join).not.toHaveBeenCalled();
      expect(engine.isClosed).toBe(true);
    });

    it('does not join another region after close completes during region selection', async () => {
      const { engine, internals, join } = primeEngine();
      join.mockRejectedValue(ConnectionError.internal('signal connection failed'));
      const selectingRegion = new Future<void, Error>();
      const nextRegion = new Future<string | null, Error>();
      const getNextUrl = vi.fn(async () => {
        selectingRegion.resolve?.();
        return nextRegion.promise;
      });
      engine.setRegionStrategy({ getNextUrl, resetAttempts: () => {} });

      const reconnect = internals.attemptReconnect();
      await selectingRegion.promise;
      await engine.close();
      nextRegion.resolve?.('wss://another-region.livekit.io');
      // A second selection must terminate even on the unfixed implementation.
      getNextUrl.mockResolvedValue(null);
      await reconnect;

      expect(join).toHaveBeenCalledTimes(1);
      expect(getNextUrl).toHaveBeenCalledTimes(1);
      expect(engine.isClosed).toBe(true);
    });

    it('does not reopen the engine when a signal join resolves after close', async () => {
      const { engine, internals, configure, join } = primeEngine();
      const joining = new Future<void, Error>();
      const joinResponse = new Future<JoinResponse, Error>();
      join.mockImplementationOnce(async () => {
        joining.resolve?.();
        return joinResponse.promise;
      });

      const reconnect = internals.attemptReconnect();
      await joining.promise;
      await engine.close();
      joinResponse.resolve?.(new JoinResponse({ subscriberPrimary: true }));
      await reconnect;

      expect(engine.isClosed).toBe(true);
      expect(configure).not.toHaveBeenCalled();
      expect(join.mock.calls[0][3]?.aborted).toBe(true);
    });

    it('still completes a full reconnect while the engine is active', async () => {
      const { engine, internals, join } = primeEngine();
      vi.spyOn(engine.client, 'sendLeave').mockResolvedValue();
      vi.spyOn(engine.client, 'currentState', 'get').mockReturnValue(
        SignalConnectionState.CONNECTED,
      );
      const restarted = vi.fn();
      engine.on(EngineEvent.Restarted, restarted);

      try {
        await internals.attemptReconnect();

        expect(join).toHaveBeenCalledTimes(1);
        expect(restarted).toHaveBeenCalledTimes(1);
        expect(engine.isClosed).toBe(false);
      } finally {
        await engine.close();
      }
    });

    it('aborts a region attempt when the next attempt begins or the engine closes', async () => {
      const { engine, internals } = primeEngine();
      vi.spyOn(engine.client, 'currentState', 'get').mockReturnValue(
        SignalConnectionState.CONNECTED,
      );
      vi.spyOn(engine.client, 'sendLeave').mockResolvedValue();
      vi.spyOn(internals, 'waitForPCReconnected').mockRejectedValueOnce(new Error('pc failed'));
      engine.setRegionStrategy({
        getNextUrl: vi.fn().mockResolvedValueOnce('wss://another-region.livekit.io'),
        resetAttempts: () => {},
      });
      const attempts: AbortSignal[] = [];
      engine.on(EngineEvent.SignalRestarted, (_joinResponse, attempt) => attempts.push(attempt));

      await internals.attemptReconnect();
      expect(attempts.map((attempt) => attempt.aborted)).toEqual([true, false]);

      engine.fullReconnectOnNext = true;
      await internals.attemptReconnect();
      expect(attempts.map((attempt) => attempt.aborted)).toEqual([true, true, false]);

      await engine.close();
      expect(attempts[2].aborted).toBe(true);
    });
  });

  describe('reconnect requested mid-attempt', () => {
    // A full reconnect requested while a resume is already in flight (e.g. a server
    // RECONNECT leave racing the resume) sets `fullReconnectOnNext` mid-attempt. A
    // successful resume must not swallow it: it survives and is dispatched afterwards.
    interface ReconnectInternals {
      _isClosed: boolean;
      attemptingReconnect: boolean;
      clientConfiguration: unknown;
      pcManager: unknown;
      resumeConnection: (abortSignal: AbortSignal, reason?: number) => Promise<void>;
      restartConnection: (abortSignal: AbortSignal, regionUrl?: string) => Promise<void>;
      clearPendingReconnect: () => void;
      handleDisconnect: (connection: string, reason?: number) => void;
      attemptReconnect: (reason?: number) => Promise<void>;
    }

    function primeEngine() {
      const engine = new RTCEngine(roomOptionDefaults);
      const internals = engine as unknown as ReconnectInternals;
      internals._isClosed = false;
      internals.attemptingReconnect = false;
      // avoid the "resume disabled / pcManager is NEW -> force full reconnect" escalation
      internals.clientConfiguration = undefined;
      internals.pcManager = { currentState: PCTransportState.CONNECTED };
      internals.clearPendingReconnect = vi.fn();
      const handleDisconnect = vi.fn();
      internals.handleDisconnect = handleDisconnect;
      const restartConnection = vi.fn(async () => {});
      internals.restartConnection = restartConnection;
      return { engine, internals, handleDisconnect, restartConnection };
    }

    it('dispatches a full reconnect when a resume succeeds but one was requested mid-attempt', async () => {
      const { engine, internals, handleDisconnect, restartConnection } = primeEngine();
      engine.fullReconnectOnNext = false;
      // the resume succeeds, but a RECONNECT leave arrives while it is in flight
      internals.resumeConnection = vi.fn(async () => {
        engine.fullReconnectOnNext = true;
      });

      await internals.attemptReconnect();

      expect(internals.resumeConnection).toHaveBeenCalledTimes(1);
      expect(restartConnection).not.toHaveBeenCalled();
      // the mid-attempt request survived the successful resume and was dispatched
      expect(engine.fullReconnectOnNext).toBe(true);
      expect(handleDisconnect).toHaveBeenCalledTimes(1);
      expect(handleDisconnect).toHaveBeenCalledWith('reconnect');
    });

    it('does not dispatch a follow-up after an ordinary successful resume', async () => {
      const { engine, internals, handleDisconnect, restartConnection } = primeEngine();
      engine.fullReconnectOnNext = false;
      internals.resumeConnection = vi.fn(async () => {});

      await internals.attemptReconnect();

      expect(internals.resumeConnection).toHaveBeenCalledTimes(1);
      expect(restartConnection).not.toHaveBeenCalled();
      expect(engine.fullReconnectOnNext).toBe(false);
      expect(handleDisconnect).not.toHaveBeenCalled();
    });

    it('clears the flag and does not re-dispatch after a successful full reconnect', async () => {
      const { engine, internals, handleDisconnect, restartConnection } = primeEngine();
      engine.fullReconnectOnNext = true; // enters as a full reconnect
      internals.resumeConnection = vi.fn(async () => {});

      await internals.attemptReconnect();

      expect(restartConnection).toHaveBeenCalledTimes(1);
      expect(internals.resumeConnection).not.toHaveBeenCalled();
      expect(engine.fullReconnectOnNext).toBe(false);
      expect(handleDisconnect).not.toHaveBeenCalled();
    });

    it('dispatches a follow-up when a full reconnect succeeds but one was requested mid-attempt', async () => {
      const { engine, internals, handleDisconnect, restartConnection } = primeEngine();
      engine.fullReconnectOnNext = true; // enters as a full reconnect
      // a new RECONNECT request arrives while restartConnection is running
      restartConnection.mockImplementationOnce(async () => {
        engine.fullReconnectOnNext = true;
      });

      await internals.attemptReconnect();

      expect(restartConnection).toHaveBeenCalledTimes(1);
      // the mid-restart request survived the successful full reconnect and was dispatched
      expect(engine.fullReconnectOnNext).toBe(true);
      expect(handleDisconnect).toHaveBeenCalledTimes(1);
      expect(handleDisconnect).toHaveBeenCalledWith('reconnect');
    });

    it('does not add a dispatch on top of the failure path retry', async () => {
      const { engine, internals, handleDisconnect } = primeEngine();
      engine.fullReconnectOnNext = false;
      // resume fails after a mid-attempt request; the catch path schedules the retry
      internals.resumeConnection = vi.fn(async () => {
        engine.fullReconnectOnNext = true;
        throw new Error('resume failed');
      });

      await internals.attemptReconnect();

      // exactly one dispatch (from the catch), not a second one from the finally
      expect(handleDisconnect).toHaveBeenCalledTimes(1);
    });
  });

  describe('waitForPCInitialConnection across a full reconnect', () => {
    // A full reconnect during the initial join (e.g. the server moving a client off dead UDP)
    // closes the transports the initial wait polls; they never connect, so only abort or timeout end it.
    function primeEngine() {
      const engine = new RTCEngine(roomOptionDefaults);
      const ensurePCTransportConnection = (abortController?: AbortController, timeout?: number) =>
        new Promise<void>((_, reject) => {
          setTimeout(
            () => reject(ConnectionError.internal('could not establish pc connection')),
            timeout,
          );
          abortController?.signal.addEventListener('abort', () =>
            reject(ConnectionError.cancelled('room connection has been cancelled')),
          );
        });
      (engine as unknown as { pcManager: unknown }).pcManager = { ensurePCTransportConnection };
      return engine;
    }

    // Original transports that only connect when the test says so, and enforce no timeout or abort.
    function primeEngineWithConnectableTransports() {
      const engine = new RTCEngine(roomOptionDefaults);
      let connect!: () => void;
      (engine as unknown as { pcManager: unknown }).pcManager = {
        ensurePCTransportConnection: () =>
          new Promise<void>((resolve) => {
            connect = resolve;
          }),
      };
      return { engine, connectOriginalTransports: () => connect() };
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('resolves when the full reconnect succeeds', async () => {
      const engine = primeEngine();
      const wait = engine.waitForPCInitialConnection(15_000, new AbortController());

      engine.emit(EngineEvent.Restarting);
      engine.emit(EngineEvent.Restarted);

      await expect(wait).resolves.toBeUndefined();
    });

    it('rejects when the engine gives up or closes during the full reconnect', async () => {
      const engine = primeEngine();
      const wait = engine.waitForPCInitialConnection(15_000);

      engine.emit(EngineEvent.Restarting);
      engine.emit(EngineEvent.Closing);

      await expect(wait).rejects.toMatchObject({ reason: ConnectionErrorReason.InternalError });
    });

    it('follows the full reconnect when the original transports connect after it began', async () => {
      const { engine, connectOriginalTransports } = primeEngineWithConnectableTransports();
      const wait = engine.waitForPCInitialConnection(15_000);
      const failed = expect(wait).rejects.toMatchObject({
        reason: ConnectionErrorReason.InternalError,
      });

      engine.emit(EngineEvent.Restarting);
      connectOriginalTransports();
      await vi.advanceTimersByTimeAsync(0);
      engine.emit(EngineEvent.Closing);

      await failed;
    });

    it('rejects when the timeout runs out after the original transports connected', async () => {
      const { engine, connectOriginalTransports } = primeEngineWithConnectableTransports();
      const wait = engine.waitForPCInitialConnection(15_000);
      const timedOut = expect(wait).rejects.toMatchObject({
        reason: ConnectionErrorReason.InternalError,
      });

      engine.emit(EngineEvent.Restarting);
      connectOriginalTransports();
      await vi.advanceTimersByTimeAsync(15_000);

      await timedOut;
    });

    it('rejects as cancelled when aborted after the original transports connected', async () => {
      const { engine, connectOriginalTransports } = primeEngineWithConnectableTransports();
      const abortController = new AbortController();
      const wait = engine.waitForPCInitialConnection(15_000, abortController);
      const cancelled = expect(wait).rejects.toMatchObject({
        reason: ConnectionErrorReason.Cancelled,
      });

      engine.emit(EngineEvent.Restarting);
      connectOriginalTransports();
      await vi.advanceTimersByTimeAsync(0);
      abortController.abort();

      await cancelled;
    });

    it('rejects when the timeout runs out during the full reconnect', async () => {
      const engine = primeEngine();
      const wait = engine.waitForPCInitialConnection(15_000);
      const timedOut = expect(wait).rejects.toMatchObject({
        reason: ConnectionErrorReason.InternalError,
      });

      engine.emit(EngineEvent.Restarting);
      await vi.advanceTimersByTimeAsync(15_000);

      await timedOut;
    });

    it('rejects as cancelled when the attempt is aborted during the full reconnect', async () => {
      const engine = primeEngine();
      const abortController = new AbortController();
      const wait = engine.waitForPCInitialConnection(15_000, abortController);

      engine.emit(EngineEvent.Restarting);
      abortController.abort();

      await expect(wait).rejects.toMatchObject({ reason: ConnectionErrorReason.Cancelled });
    });

    it('rejects as cancelled when the attempt was aborted before the full reconnect', async () => {
      const engine = primeEngine();
      const abortController = new AbortController();
      const wait = engine.waitForPCInitialConnection(15_000, abortController);

      abortController.abort();
      engine.emit(EngineEvent.Restarting);
      engine.emit(EngineEvent.Restarted);

      await expect(wait).rejects.toMatchObject({ reason: ConnectionErrorReason.Cancelled });
    });
  });

  describe('pendingReconnect across retries (#2183)', () => {
    interface RetryInternals {
      _isClosed: boolean;
      restartConnection: (abortSignal: AbortSignal, regionUrl?: string) => Promise<void>;
      handleDisconnect: (connection: string, reason?: number) => void;
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps pendingReconnect set while a retry is scheduled after a failed attempt', async () => {
      vi.useFakeTimers();
      const engine = new RTCEngine({
        ...roomOptionDefaults,
        reconnectPolicy: { nextRetryDelayInMs: () => 1_000 },
      });
      const internals = engine as unknown as RetryInternals;
      internals._isClosed = false;
      engine.fullReconnectOnNext = true;
      internals.restartConnection = vi.fn(async () => {
        throw new Error('restart failed');
      });

      internals.handleDisconnect('test');
      await vi.advanceTimersByTimeAsync(1_000);

      expect(internals.restartConnection).toHaveBeenCalledTimes(1);
      // the retry is scheduled but hasn't fired yet
      expect(engine.pendingReconnect).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(internals.restartConnection).toHaveBeenCalledTimes(2);
    });
  });

  describe('verifyTransport stuck-connecting bound', () => {
    interface VerifyInternals {
      pcManager: unknown;
      client: unknown;
      transportConnectingSince?: number;
    }

    function primeEngine(currentState: PCTransportState) {
      const engine = new RTCEngine(roomOptionDefaults);
      const internals = engine as unknown as VerifyInternals;
      internals.pcManager = { currentState };
      internals.client = { ws: { readyState: WebSocket.OPEN } };
      return { engine, internals };
    }

    it('reports the transport stuck when connecting longer than peerConnectionTimeout', () => {
      const { engine, internals } = primeEngine(PCTransportState.CONNECTING);
      internals.transportConnectingSince = Date.now() - (engine.peerConnectionTimeout + 1_000);

      expect(engine.verifyTransport()).toBe(false);
    });

    it('tolerates a transport still within the connecting window', () => {
      const { engine, internals } = primeEngine(PCTransportState.CONNECTING);
      internals.transportConnectingSince = Date.now();

      expect(engine.verifyTransport()).toBe(true);
    });

    it('fails open (and does not record a timestamp) when connecting is untracked', () => {
      // verifyTransport is a pure read now: an unrecorded CONNECTING must not be treated as
      // stuck, and the method must not seed a timestamp that could later leak across teardown.
      const { engine, internals } = primeEngine(PCTransportState.CONNECTING);
      internals.transportConnectingSince = undefined;

      expect(engine.verifyTransport()).toBe(true);
      expect(internals.transportConnectingSince).toBeUndefined();
    });

    it('does not measure a stale connecting timestamp while connected', () => {
      const { engine, internals } = primeEngine(PCTransportState.CONNECTED);
      // a leftover timestamp must not affect the CONNECTED verdict, and stays for the
      // state-change handler to clear rather than being mutated here
      internals.transportConnectingSince = Date.now() - 10 * engine.peerConnectionTimeout;

      expect(engine.verifyTransport()).toBe(true);
    });
  });

  describe('Lost-quality countdown across reconnects', () => {
    // A Lost-quality countdown armed by the previous session must not survive a reconnect
    // and fire against the new session before the server has re-evaluated it.
    const LOST_TIMEOUT_MS = 5_000;

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('cancels a pending Lost countdown when a reconnect attempt begins', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const internals = engine as unknown as {
        _isClosed: boolean;
        participantSid: string;
        pcState: number;
        attemptingReconnect: boolean;
        clientConfiguration: unknown;
        pcManager: unknown;
        lostQualityTimeout?: ReturnType<typeof setTimeout>;
        resumeConnection: (reason?: number) => Promise<void>;
        restartConnection: () => Promise<void>;
        clearPendingReconnect: () => void;
        handleDisconnect: (connection: string, reason?: number) => void;
        handleLocalConnectionQuality: (update: unknown) => void;
        attemptReconnect: (reason?: number) => Promise<void>;
      };
      internals._isClosed = false;
      internals.participantSid = 'PA_local';
      internals.pcState = 1; // PCState.Connected — the guards the countdown checks would pass
      internals.attemptingReconnect = false;
      internals.clientConfiguration = undefined;
      internals.pcManager = {
        currentState: PCTransportState.CONNECTED,
        publisher: { getSenders: () => [{ track: { readyState: 'live' } }] },
      };
      internals.clearPendingReconnect = vi.fn();
      const handleDisconnect = vi.fn();
      internals.handleDisconnect = handleDisconnect;
      internals.resumeConnection = vi.fn(async () => {});
      internals.restartConnection = vi.fn(async () => {});

      // a LOST verdict from the (soon-to-be-previous) session arms the countdown
      internals.handleLocalConnectionQuality({
        updates: [{ participantSid: 'PA_local', quality: ProtoConnectionQuality.LOST }],
      });
      expect(internals.lostQualityTimeout).toBeDefined();

      // a reconnect begins and completes (resume) before the countdown elapses
      engine.fullReconnectOnNext = false;
      await internals.attemptReconnect();

      // the stale countdown was cancelled and cannot fire against the reconnected session
      expect(internals.lostQualityTimeout).toBeUndefined();
      vi.advanceTimersByTime(LOST_TIMEOUT_MS);
      expect(handleDisconnect).not.toHaveBeenCalled();
    });
  });

  describe('configure', () => {
    class StubPC {
      onicecandidate = null;

      onicecandidateerror = null;

      oniceconnectionstatechange = null;

      onsignalingstatechange = null;

      onconnectionstatechange = null;

      ondatachannel = null;

      ontrack = null;

      iceConnectionState = 'new';

      signalingState = 'stable';

      connectionState = 'new';

      getTransceivers() {
        return [];
      }

      getSenders() {
        return [];
      }

      close() {}

      setConfiguration() {}
    }

    let originalRTCPeerConnection: unknown;

    beforeEach(() => {
      originalRTCPeerConnection = (globalThis as unknown as { RTCPeerConnection?: unknown })
        .RTCPeerConnection;
      (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = StubPC;
    });

    afterEach(() => {
      (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection =
        originalRTCPeerConnection;
    });

    function configure(engine: RTCEngine, joinResponse?: JoinResponse) {
      return (
        engine as unknown as {
          configure: (
            joinResponse?: JoinResponse,
            useSinglePeerConnection?: boolean,
          ) => Promise<void>;
        }
      ).configure(joinResponse, true);
    }

    it.each([
      ['with a join response', new JoinResponse()],
      ['without a join response', undefined],
    ])('passes peerConnectionTimeout to the transport manager %s', async (_label, joinResponse) => {
      const engine = new RTCEngine(roomOptionDefaults);
      engine.peerConnectionTimeout = 42_000;

      await configure(engine, joinResponse);

      expect(engine.pcManager?.peerConnectionTimeout).toBe(42_000);
    });

    it('times out pcManager.negotiate() after the configured peerConnectionTimeout', async () => {
      vi.useFakeTimers();
      try {
        const engine = new RTCEngine(roomOptionDefaults);
        engine.peerConnectionTimeout = 40_000;

        await configure(engine, new JoinResponse());
        const pcManager = engine.pcManager!;
        // A publisher that never produces an answer, so only the deadline can settle the call.
        vi.spyOn(pcManager.publisher, 'negotiate').mockImplementation(() => {});

        let settled: Error | undefined;
        pcManager.negotiate(new AbortController()).catch((e: Error) => {
          settled = e;
        });

        await vi.advanceTimersByTimeAsync(39_999);
        expect(settled).toBeUndefined();

        await vi.advanceTimersByTimeAsync(1);
        expect(settled?.message).toBe('negotiation timed out');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('negotiate', () => {
    /**
     * An engine whose `pcManager` parks in `negotiate()` until its abort controller fires, so
     * several negotiations can be held in flight at once. The controllers are captured so tests
     * can check the abort actually reached each in-flight call.
     */
    function stubNegotiableEngine(engine: RTCEngine) {
      const controllers: AbortController[] = [];
      const negotiate = vi.fn((abortController: AbortController) => {
        controllers.push(abortController);
        return new Promise<void>((_resolve, reject) => {
          abortController.signal.addEventListener(
            'abort',
            () => reject(new Error('negotiation aborted')),
            { once: true },
          );
        });
      });
      Object.assign(engine as unknown as Record<string, unknown>, {
        _isClosed: false,
        pcManager: {
          requirePublisher: vi.fn(),
          // a non-empty transceiver list keeps negotiate() off the createDataChannels path
          publisher: { getTransceivers: () => [{}], off: vi.fn(), once: vi.fn() },
          negotiate,
        },
        handleDisconnect: vi.fn(),
      });
      return { negotiate, controllers };
    }

    const pendingAborts = (engine: RTCEngine) =>
      (engine as unknown as { pendingNegotiationAborts: Set<() => void> }).pendingNegotiationAborts;

    it('does not add a Closing/Restarting listener per in-flight negotiate call', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const { negotiate, controllers } = stubNegotiableEngine(engine);

      // A burst of server-initiated renegotiations used to stack a listener pair per call, which
      // trips the emitter's max-listener warning at 11.
      const closingBaseline = engine.listenerCount(EngineEvent.Closing);
      const restartingBaseline = engine.listenerCount(EngineEvent.Restarting);

      const pending = Array.from({ length: 20 }, () => engine.negotiate());
      await tick();

      expect(negotiate).toHaveBeenCalledTimes(20);
      expect(engine.listenerCount(EngineEvent.Closing)).toBe(closingBaseline);
      expect(engine.listenerCount(EngineEvent.Restarting)).toBe(restartingBaseline);

      // The single central listener still has to reach every one of them.
      engine.emit(EngineEvent.Closing);
      await expect(Promise.all(pending)).resolves.toHaveLength(20);
      expect(controllers).toHaveLength(20);
      expect(controllers.every((c) => c.signal.aborted)).toBe(true);
      expect(pendingAborts(engine).size).toBe(0);
    });

    it('aborts in-flight negotiations on restart without disarming later ones', async () => {
      const engine = new RTCEngine(roomOptionDefaults);
      const { controllers } = stubNegotiableEngine(engine);

      const firstBatch = [engine.negotiate(), engine.negotiate()];
      await tick();
      engine.emit(EngineEvent.Restarting);
      await expect(Promise.all(firstBatch)).resolves.toHaveLength(2);
      expect(controllers.every((c) => c.signal.aborted)).toBe(true);

      // Restarting fires on every reconnect attempt, so the fan-out point has to re-arm: a
      // negotiation started after a restart must not be aborted on arrival.
      const afterRestart = engine.negotiate();
      await tick();
      expect(controllers).toHaveLength(3);
      expect(controllers[2].signal.aborted).toBe(false);
      expect(pendingAborts(engine).size).toBe(1);

      engine.emit(EngineEvent.Restarting);
      await expect(afterRestart).resolves.toBeUndefined();
      expect(controllers[2].signal.aborted).toBe(true);
      expect(pendingAborts(engine).size).toBe(0);
    });
  });

  describe('server-requested reconnect delay', () => {
    // A RECONNECT or RESUME leave from the server skips any remaining backoff. It must still go
    // through the reconnect policy, so that clients told to reconnect together spread out.
    interface DisconnectInternals {
      _isClosed: boolean;
      reconnectAttempts: number;
      handleDisconnect: (connection: string, reason?: number) => void;
    }

    function scheduledDelay(
      nextRetryDelayInMs: ReconnectPolicy['nextRetryDelayInMs'],
      attempts = 0,
    ) {
      const engine = new RTCEngine({
        ...roomOptionDefaults,
        reconnectPolicy: { nextRetryDelayInMs },
      });
      const internals = engine as unknown as DisconnectInternals;
      internals._isClosed = false;
      internals.reconnectAttempts = attempts;
      const setTimeoutSpy = vi
        .spyOn(CriticalTimers, 'setTimeout')
        .mockReturnValue(0 as unknown as ReturnType<typeof setTimeout>);
      internals.handleDisconnect('leave-reconnect');
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      return setTimeoutSpy.mock.calls[0][1];
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('uses the first retry delay of the policy instead of reconnecting immediately', () => {
      const nextRetryDelayInMs = vi.fn((context: ReconnectContext) =>
        context.retryCount === 0 ? 321 : 5000,
      );
      expect(scheduledDelay(nextRetryDelayInMs)).toBe(321);
    });

    it('skips the remaining backoff when the request arrives during a later retry', () => {
      const nextRetryDelayInMs = vi.fn((context: ReconnectContext) =>
        context.retryCount === 0 ? 321 : 5000,
      );
      expect(scheduledDelay(nextRetryDelayInMs, 3)).toBe(321);
    });

    it('gives up when the policy stops on the first retry delay', () => {
      const engine = new RTCEngine({
        ...roomOptionDefaults,
        reconnectPolicy: {
          nextRetryDelayInMs: (context: ReconnectContext) =>
            context.retryCount === 0 ? null : 5000,
        },
      });
      const internals = engine as unknown as DisconnectInternals;
      internals._isClosed = false;
      internals.reconnectAttempts = 3;
      const setTimeoutSpy = vi.spyOn(CriticalTimers, 'setTimeout');
      const disconnected = vi.fn();
      engine.on(EngineEvent.Disconnected, disconnected);
      internals.handleDisconnect('leave-reconnect');
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(disconnected).toHaveBeenCalledTimes(1);
    });

    it('spreads out clients that use the default policy', () => {
      const defaultPolicy = new DefaultReconnectPolicy();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      expect(scheduledDelay((context) => defaultPolicy.nextRetryDelayInMs(context))).toBe(250);
    });
  });

  describe('pendingReconnect (#2183)', () => {
    // Room buffers events while a reconnect is pending, so the flag must drop as soon as the
    // scheduled attempt starts and whenever the timer is cancelled.
    interface PendingInternals {
      _isClosed: boolean;
      handleDisconnect: (connection: string, reason?: number) => void;
      attemptReconnect: (reason?: number) => Promise<void>;
      clearReconnectTimeout: () => void;
    }

    function primeEngine() {
      const engine = new RTCEngine({
        ...roomOptionDefaults,
        reconnectPolicy: { nextRetryDelayInMs: () => 100 },
      });
      const internals = engine as unknown as PendingInternals;
      internals._isClosed = false;
      const attempts: Array<Future<void, Error>> = [];
      internals.attemptReconnect = vi.fn(() => {
        const attempt = new Future<void, Error>();
        attempts.push(attempt);
        return attempt.promise;
      });
      return { engine, internals, attempts };
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('is cleared once the scheduled attempt starts', () => {
      const { engine, internals } = primeEngine();
      internals.handleDisconnect('signal');
      expect(engine.pendingReconnect).toBe(true);

      vi.advanceTimersByTime(100);

      expect(internals.attemptReconnect).toHaveBeenCalledTimes(1);
      expect(engine.pendingReconnect).toBe(false);
    });

    it('is cleared when the scheduled attempt is cancelled', () => {
      // e.g. handleBrowserOnLine cancels the timer and reconnects right away
      const { engine, internals } = primeEngine();
      internals.handleDisconnect('signal');

      internals.clearReconnectTimeout();

      expect(engine.pendingReconnect).toBe(false);
    });

    it('keeps a retry scheduled while the previous attempt settles', async () => {
      const { engine, internals, attempts } = primeEngine();
      internals.handleDisconnect('signal');
      vi.advanceTimersByTime(100);

      // the attempt fails and schedules a retry before its promise settles
      internals.handleDisconnect('signal');
      attempts[0].resolve?.();
      await vi.advanceTimersByTimeAsync(0);

      expect(engine.pendingReconnect).toBe(true);
    });
  });

  describe('publisher answer mid mapping', () => {
    function primeEngine() {
      const engine = new RTCEngine(roomOptionDefaults);
      const publisher = { latestOfferId: 0, isStaleAnswer: PCTransport.prototype.isStaleAnswer };
      const setPublisherAnswer = vi.fn().mockResolvedValue(undefined);
      const internals = engine as unknown as {
        pcManager: unknown;
        setupSignalClientCallbacks: () => void;
      };
      internals.pcManager = {
        mode: 'publisher-only',
        publisher,
        setPublisherAnswer,
        getTransceiverForReceiver: (receiver: { mid: string }) => ({ mid: receiver.mid }),
      };
      internals.setupSignalClientCallbacks();
      const trackIdFor = (mid: string) =>
        engine.getTrackIdForReceiver({ mid } as unknown as RTCRtpReceiver);
      return { engine, publisher, setPublisherAnswer, trackIdFor };
    }

    const answer: RTCSessionDescriptionInit = { type: 'answer', sdp: 'v=0' };

    it('installs the mapping of the answer to the latest offer', async () => {
      const { engine, publisher, setPublisherAnswer, trackIdFor } = primeEngine();
      publisher.latestOfferId = 2;

      engine.client.emit(SignalClientEvent.Answer, answer, 2, { '0': 'TR_audio', '1': 'TR_video' });

      expect(setPublisherAnswer).toHaveBeenCalledWith(answer, 2);
      expect(trackIdFor('1')).toBe('TR_video');
    });

    it('keeps the current mapping when an answer to an older offer arrives', async () => {
      const { engine, publisher, trackIdFor } = primeEngine();
      publisher.latestOfferId = 2;
      engine.client.emit(SignalClientEvent.Answer, answer, 2, { '0': 'TR_audio', '1': 'TR_video' });

      engine.client.emit(SignalClientEvent.Answer, answer, 1, { '0': 'TR_audio' });

      expect(trackIdFor('0')).toBe('TR_audio');
      expect(trackIdFor('1')).toBe('TR_video');
    });

    it('does not apply an answer to an older offer at all', async () => {
      const { engine, publisher, setPublisherAnswer } = primeEngine();
      publisher.latestOfferId = 2;
      const refresh = vi.fn();
      engine.on(EngineEvent.RequestSubscribedCodecRefresh, refresh);

      engine.client.emit(SignalClientEvent.Answer, answer, 1, { '0': 'TR_audio' });

      expect(setPublisherAnswer).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    });

    it('keeps the current mapping when the current answer carries an empty one', async () => {
      const { engine, publisher, setPublisherAnswer, trackIdFor } = primeEngine();
      publisher.latestOfferId = 2;
      engine.client.emit(SignalClientEvent.Answer, answer, 2, { '0': 'TR_audio', '1': 'TR_video' });

      publisher.latestOfferId = 3;
      engine.client.emit(SignalClientEvent.Answer, answer, 3, {});

      expect(setPublisherAnswer).toHaveBeenLastCalledWith(answer, 3);
      expect(trackIdFor('1')).toBe('TR_video');
    });
  });
});

describe('RTCEngine.resumeConnection', () => {
  it('does not reconnect the signal client when the engine closed during the ICE snapshot', async () => {
    const engine = new RTCEngine(roomOptionDefaults);
    let releaseStats!: () => void;
    const stats = new Promise<Record<string, never>>((resolve) => {
      releaseStats = () => resolve({});
    });
    const reconnect = vi.fn();
    const internals = engine as unknown as {
      url: string;
      token: string;
      pcManager: unknown;
      client: unknown;
      setupSignalClientCallbacks: () => void;
      resumeConnection: (abortSignal: AbortSignal) => Promise<void>;
    };
    internals.url = 'ws://localhost';
    internals.token = 'token';
    internals.pcManager = { getIceSessions: () => stats };
    internals.client = { reconnect };
    internals.setupSignalClientCallbacks = () => {};
    const abort = new AbortController();

    const resume = internals.resumeConnection(abort.signal);
    // the user leaves while the browser is still collecting the stats
    abort.abort();
    releaseStats();

    await expect(resume).resolves.toBeUndefined();
    expect(reconnect).not.toHaveBeenCalled();
  });

  describe('ICE restart offer carried in the resume request', () => {
    function primeEngine({ canCarryOffer = true, restartOffer = RESTART_OFFER } = {}) {
      const engine = new RTCEngine(roomOptionDefaults);
      const publisher = new EventEmitter() as EventEmitter & { latestAcknowledgedOfferId: number };
      publisher.latestAcknowledgedOfferId = 0;
      const pcManager = {
        publisher,
        getIceSessions: async () => ({}),
        createPublisherIceRestartOffer: vi.fn().mockResolvedValue(restartOffer),
        discardPendingPublisherOffer: vi.fn(),
        triggerIceRestart: vi.fn().mockResolvedValue(undefined),
        updateConfiguration: vi.fn(),
      };
      const reconnect = vi.fn().mockResolvedValue(new ReconnectResponse({}));
      const internals = engine as unknown as {
        url: string;
        token: string;
        pcManager: unknown;
        client: unknown;
        setupSignalClientCallbacks: () => void;
        waitForPCReconnected: () => Promise<void>;
        dataChannelForKind: () => undefined;
        resumeConnection: (abortSignal: AbortSignal) => Promise<void>;
      };
      internals.url = 'ws://localhost';
      internals.token = 'token';
      internals.pcManager = pcManager;
      internals.client = {
        reconnect,
        canSendOfferWithJoinRequest: canCarryOffer,
        currentState: SignalConnectionState.CONNECTED,
        setReconnected: () => {},
      };
      internals.setupSignalClientCallbacks = () => {};
      internals.waitForPCReconnected = async () => {};
      internals.dataChannelForKind = () => undefined;
      return { engine, internals, pcManager, publisher, reconnect };
    }

    const RESTART_OFFER = { offer: { type: 'offer' as const, sdp: 'v=0 restart' }, offerId: 7 };

    it('sends the offer with the resume request instead of a second round trip', async () => {
      const { internals, pcManager, publisher, reconnect } = primeEngine();
      // the server answers the offer it received in the resume request
      publisher.latestAcknowledgedOfferId = 7;

      await internals.resumeConnection(new AbortController().signal);

      expect(reconnect.mock.calls[0][4]).toMatchObject({ sdp: 'v=0 restart' });
      expect(pcManager.triggerIceRestart).not.toHaveBeenCalled();
    });

    /**
     * A server that ignores the offer in the resume request, or an answer lost on the way back,
     * must not leave the restart undelivered until the peer connection timeout expires.
     */
    it('restarts ICE over the signal channel when the carried offer goes unanswered', async () => {
      vi.useFakeTimers();
      try {
        const { internals, pcManager } = primeEngine();

        const resume = internals.resumeConnection(new AbortController().signal);
        await vi.advanceTimersByTimeAsync(3_000);
        await resume;

        expect(pcManager.discardPendingPublisherOffer).toHaveBeenCalled();
        expect(pcManager.triggerIceRestart).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('restarts ICE over the signal channel on a path that cannot carry the offer', async () => {
      const { internals, pcManager, reconnect } = primeEngine({ canCarryOffer: false });

      await internals.resumeConnection(new AbortController().signal);

      expect(pcManager.createPublisherIceRestartOffer).not.toHaveBeenCalled();
      expect(reconnect.mock.calls[0][4]).toBeUndefined();
      expect(pcManager.triggerIceRestart).toHaveBeenCalledTimes(1);
    });

    it('restarts ICE over the signal channel when the publisher cannot build the offer', async () => {
      const { internals, pcManager } = primeEngine({ restartOffer: undefined });

      await internals.resumeConnection(new AbortController().signal);

      expect(pcManager.triggerIceRestart).toHaveBeenCalledTimes(1);
    });

    // left pending, it would defer every later renegotiation while awaiting an impossible answer
    it('discards the offer that went down with a failed resume request', async () => {
      const { internals, pcManager } = primeEngine();
      (internals.client as { reconnect: unknown }).reconnect = vi
        .fn()
        .mockRejectedValue(new Error('signal closed'));

      await expect(internals.resumeConnection(new AbortController().signal)).rejects.toThrow();

      expect(pcManager.discardPendingPublisherOffer).toHaveBeenCalled();
    });
  });
});

describe('RTCEngine.waitForPCReconnected', () => {
  function primeEngine() {
    const engine = new RTCEngine(roomOptionDefaults);
    const pcManager = {
      waitForIceRestart: vi.fn().mockResolvedValue({ publisher: 'new-pair' }),
      ensurePCTransportConnection: vi.fn().mockResolvedValue(undefined),
    };
    const internals = engine as unknown as {
      pcManager: unknown;
      waitForPCReconnected: (sessionsBeforeRestart?: unknown) => Promise<void>;
    };
    internals.pcManager = pcManager;
    return { internals, pcManager };
  }

  it('skips the ICE restart evidence wait on a full reconnect', async () => {
    const { internals, pcManager } = primeEngine();
    await internals.waitForPCReconnected();
    expect(pcManager.waitForIceRestart).not.toHaveBeenCalled();
    expect(pcManager.ensurePCTransportConnection).toHaveBeenCalledTimes(1);
  });

  it('waits for ICE restart evidence on a resume, then for the transports', async () => {
    const { internals, pcManager } = primeEngine();
    const sessions = { publisher: { localUfrag: 'a' }, subscriber: {} };
    await internals.waitForPCReconnected(sessions);
    expect(pcManager.waitForIceRestart).toHaveBeenCalledWith(sessions, 3000);
    expect(pcManager.ensurePCTransportConnection).toHaveBeenCalledTimes(1);
  });
});

describe('RTCEngine receive media sections', () => {
  const vp8 = { mimeType: 'video/VP8', clockRate: 90000 };
  const flexFec = { mimeType: 'video/flexfec-03', clockRate: 90000 };

  beforeEach(() => {
    vi.stubGlobal('RTCRtpReceiver', {
      getCapabilities: () => ({ codecs: [vp8, flexFec], headerExtensions: [] }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Adds the receive sections of a single peer connection, returning the preferences set. */
  function addMediaSections(flexFecEnabled: boolean) {
    const engine = new RTCEngine({ ...roomOptionDefaults, flexFec: flexFecEnabled });
    const preferences: Record<string, string[][]> = { audio: [], video: [] };
    (engine as unknown as { pcManager: unknown }).pcManager = {
      mode: 'publisher-only',
      addPublisherTransceiverOfKind: (kind: 'audio' | 'video') => ({
        setCodecPreferences: (codecs: RTCRtpCodec[]) =>
          preferences[kind].push(codecs.map((c) => c.mimeType)),
      }),
    };
    (
      engine as unknown as { addMediaSections: (audios: number, videos: number) => void }
    ).addMediaSections(1, 2);
    return preferences;
  }

  it('keeps the browser defaults with FlexFEC enabled', () => {
    expect(addMediaSections(true)).toEqual({ audio: [], video: [] });
  });

  it('leaves flexfec out of the video receivers with FlexFEC disabled', () => {
    expect(addMediaSections(false)).toEqual({ audio: [], video: [['video/VP8'], ['video/VP8']] });
  });
});

describe('RTCEngine published video senders', () => {
  const vp8 = { mimeType: 'video/VP8', clockRate: 90000 };
  const flexFec = { mimeType: 'video/flexfec-03', clockRate: 90000 };

  beforeEach(() => {
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: () => ({ codecs: [vp8, flexFec], headerExtensions: [] }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Runs the FlexFEC exclusion for a published video sender, returning the preferences set. */
  function publishVideo(flexFecEnabled: boolean) {
    const engine = new RTCEngine({ ...roomOptionDefaults, flexFec: flexFecEnabled });
    const preferences: string[][] = [];
    const transceiver = {
      setCodecPreferences: (codecs: RTCRtpCodec[]) =>
        preferences.push(codecs.map((c) => c.mimeType)),
    };
    (
      engine as unknown as {
        excludeFlexFecFromPublishedVideo: (transceiver: unknown) => void;
      }
    ).excludeFlexFecFromPublishedVideo(transceiver);
    return preferences;
  }

  it('keeps the platform defaults with FlexFEC enabled', () => {
    expect(publishVideo(true)).toEqual([]);
  });

  it('leaves flexfec out of published video with FlexFEC disabled', () => {
    expect(publishVideo(false)).toEqual([['video/VP8']]);
  });
});

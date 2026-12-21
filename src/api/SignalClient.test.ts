import {
  AddTrackRequest,
  ClientInfo_Capability,
  ClientInfo_SDK,
  DisconnectReason,
  JoinRequest,
  JoinResponse,
  LeaveRequest,
  ReconnectResponse,
  SessionDescription,
  SignalRequest,
  SignalResponse,
  WrappedJoinRequest,
  WrappedJoinRequest_Compression,
} from '@livekit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mutex } from '@livekit/mutex';
import { ConnectionError, ConnectionErrorReason } from '../room/errors';
import CriticalTimers from '../room/timers';
import { Future, setWrapperSdkInfo } from '../room/utils';
import { version } from '../version';
import { SignalClient, SignalClientEvent, SignalConnectionState } from './SignalClient';
import type { WebSocketCloseInfo, WebSocketConnection } from './WebSocketStream';
import { WebSocketStream } from './WebSocketStream';

// Mock the WebSocketStream
vi.mock('./WebSocketStream');

// Mock fetch for validation endpoint
global.fetch = vi.fn();

// Test Helpers
function createJoinResponse() {
  return new JoinResponse({
    room: { name: 'test-room', sid: 'room-sid' },
    participant: { sid: 'participant-sid', identity: 'test-user' },
    pingTimeout: 30,
    pingInterval: 10,
  });
}

function createSignalResponse(
  messageCase: 'join' | 'reconnect' | 'leave' | 'update',
  value: any,
): SignalResponse {
  return new SignalResponse({
    message: { case: messageCase, value },
  });
}

function createMockReadableStream(responses: SignalResponse[]): ReadableStream<ArrayBuffer> {
  return new ReadableStream<ArrayBuffer>({
    async start(controller) {
      for (const response of responses) {
        controller.enqueue(response.toBinary().buffer as ArrayBuffer);
      }
    },
  });
}

function createMockConnection(readable: ReadableStream<ArrayBuffer>): WebSocketConnection {
  return {
    readable,
    writable: new WritableStream(),
    protocol: '',
    extensions: '',
  };
}

interface MockWebSocketStreamOptions {
  connection?: WebSocketConnection;
  opened?: Promise<WebSocketConnection>;
  closed?: Promise<WebSocketCloseInfo>;
  onUrl?: (url: string) => void;
  readyState?: number;
}

function mockWebSocketStream(options: MockWebSocketStreamOptions = {}) {
  const {
    connection,
    opened = connection ? Promise.resolve(connection) : new Promise(() => {}),
    closed = new Promise(() => {}),
    readyState = 1,
    onUrl,
  } = options;

  return vi.mocked(WebSocketStream).mockImplementationOnce(function (url) {
    onUrl?.(url);
    return {
      url: 'wss://test.livekit.io',
      opened,
      closed,
      close: vi.fn(),
      readyState,
    } as any;
  });
}

describe('SignalClient.connect', () => {
  let signalClient: SignalClient;

  const defaultOptions = {
    autoSubscribe: true,
    maxRetries: 0,
    e2eeEnabled: false,
    websocketTimeout: 1000,
    singlePeerConnection: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    signalClient = new SignalClient(false);
  });

  async function decodeJoinRequestFromUrl(url: string): Promise<JoinRequest> {
    const joinRequestParam = new URL(url).searchParams.get('join_request');
    expect(joinRequestParam).toBeTruthy();

    const paddedBase64Url = joinRequestParam!.padEnd(
      joinRequestParam!.length + ((4 - (joinRequestParam!.length % 4)) % 4),
      '=',
    );
    const binaryString = atob(paddedBase64Url.replace(/-/g, '+').replace(/_/g, '/'));
    const wrappedBytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i += 1) {
      wrappedBytes[i] = binaryString.charCodeAt(i);
    }

    const wrappedJoinRequest = WrappedJoinRequest.fromBinary(wrappedBytes);
    if (wrappedJoinRequest.compression === WrappedJoinRequest_Compression.NONE) {
      return JoinRequest.fromBinary(wrappedJoinRequest.joinRequest);
    }

    const stream = new DecompressionStream('gzip');
    const writer = stream.writable.getWriter();
    writer.write(wrappedJoinRequest.joinRequest);
    writer.close();

    const chunks: Uint8Array[] = [];
    const reader = stream.readable.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
    const bytes = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return JoinRequest.fromBinary(bytes);
  }

  describe('Cancelled connection attempts', () => {
    it.each(['before join', 'while waiting for the connection lock'])(
      'does not open a transport when aborted %s',
      async (when) => {
        const abortController = new AbortController();
        const internals = signalClient as unknown as { connectionLock: Mutex };
        const unlock = await internals.connectionLock.lock();
        mockWebSocketStream({
          connection: createMockConnection(
            createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
          ),
        });
        if (when === 'before join') abortController.abort();
        const joining = signalClient.join(
          'wss://test.livekit.io',
          'test-token',
          defaultOptions,
          abortController.signal,
        );
        abortController.abort();
        unlock();

        try {
          await expect(joining).rejects.toMatchObject({ reason: ConnectionErrorReason.Cancelled });
          expect(WebSocketStream).not.toHaveBeenCalled();
        } finally {
          await signalClient.close();
          vi.mocked(WebSocketStream).mockReset();
        }
      },
    );

    it('does not replace a transport when aborted during its teardown', async () => {
      const abortController = new AbortController();
      const internals = signalClient as unknown as {
        connectionLock: Mutex;
        teardownTransport: (reason: string) => Promise<void>;
      };
      const teardownStarted = new Future<void, Error>();
      const finishTeardown = new Future<void, Error>();
      vi.spyOn(internals, 'teardownTransport').mockImplementationOnce(async () => {
        teardownStarted.resolve?.();
        await finishTeardown.promise;
      });
      signalClient.ws = {
        close: () => {},
        closed: Promise.resolve({ closeCode: 1000, reason: '' }),
      } as WebSocketStream;
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
        ),
      });

      const joining = signalClient.join(
        'wss://test.livekit.io',
        'test-token',
        defaultOptions,
        abortController.signal,
      );
      const cancelled = expect(joining).rejects.toMatchObject({
        reason: ConnectionErrorReason.Cancelled,
      });
      await teardownStarted.promise;
      abortController.abort();
      finishTeardown.resolve?.();
      await cancelled;
      // The rejection can settle before the transport replacement resumes.
      const unlock = await internals.connectionLock.lock();
      unlock();

      try {
        expect(WebSocketStream).not.toHaveBeenCalled();
      } finally {
        await signalClient.close();
        vi.mocked(WebSocketStream).mockReset();
      }
    });
    it('does not validate the url when aborted while the websocket is opening', async () => {
      const abortController = new AbortController();
      const internals = signalClient as unknown as { connectionLock: Mutex };
      const opened = new Future<WebSocketConnection, Error>();
      opened.promise.catch(() => {});
      mockWebSocketStream({ opened: opened.promise, readyState: 0 });
      vi.mocked(global.fetch).mockClear();

      const joining = signalClient.join(
        'wss://test.livekit.io',
        'test-token',
        defaultOptions,
        abortController.signal,
      );
      const cancelled = expect(joining).rejects.toMatchObject({
        reason: ConnectionErrorReason.Cancelled,
      });
      await vi.waitFor(() => expect(WebSocketStream).toHaveBeenCalled());
      abortController.abort();
      opened.reject?.(new Error('closed by abort'));
      await cancelled;
      // let the attempt's continuation run to completion
      const unlock = await internals.connectionLock.lock();
      unlock();

      try {
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await signalClient.close();
        vi.mocked(WebSocketStream).mockReset();
      }
    });

    it('does not report a join that arrives after the attempt was aborted', async () => {
      const abortController = new AbortController();
      const internals = signalClient as unknown as { connectionLock: Mutex };
      let enqueue: ((chunk: ArrayBuffer) => void) | undefined;
      const readable = new ReadableStream<ArrayBuffer>({
        start(controller) {
          enqueue = (chunk) => controller.enqueue(chunk);
        },
      });
      const writerReady = new Future<void, Error>();
      const writable = new WritableStream();
      const getWriter = writable.getWriter.bind(writable);
      writable.getWriter = () => {
        const writer = getWriter();
        writerReady.resolve?.();
        return writer;
      };
      mockWebSocketStream({
        connection: { readable, writable, protocol: '', extensions: '' },
      });
      const onJoined = vi.fn();
      signalClient.on(SignalClientEvent.Joined, onJoined);

      const joining = signalClient.join(
        'wss://test.livekit.io',
        'test-token',
        defaultOptions,
        abortController.signal,
      );
      const cancelled = expect(joining).rejects.toMatchObject({
        reason: ConnectionErrorReason.Cancelled,
      });
      await writerReady.promise;
      abortController.abort();
      enqueue?.(
        createSignalResponse('join', createJoinResponse()).toBinary().buffer as ArrayBuffer,
      );
      await cancelled;
      const unlock = await internals.connectionLock.lock();
      unlock();

      try {
        expect(onJoined).not.toHaveBeenCalled();
      } finally {
        await signalClient.close();
        vi.mocked(WebSocketStream).mockReset();
      }
    });
  });

  describe('Happy Path - Initial Join', () => {
    it('should successfully connect and receive join response', async () => {
      const joinResponse = createJoinResponse();
      const signalResponse = createSignalResponse('join', joinResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);

      mockWebSocketStream({ connection: mockConnection });

      const result = await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      expect(result).toEqual(joinResponse);
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    });

    it('releases the connection lock when the url is malformed', async () => {
      await expect(signalClient.join('not a url', 'test-token', defaultOptions)).rejects.toThrow();

      const joinResponse = createJoinResponse();
      const mockReadable = createMockReadableStream([createSignalResponse('join', joinResponse)]);
      mockWebSocketStream({ connection: createMockConnection(mockReadable) });

      const result = await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);
      expect(result).toEqual(joinResponse);
    });

    it('bundles publication metadata with the publisher offer in JOIN', async () => {
      let capturedUrl = '';
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
        ),
        onUrl: (url) => {
          capturedUrl = url;
        },
      });
      const request = new AddTrackRequest({
        cid: 'sdp-track-id',
        name: 'microphone',
        stereo: true,
        disableDtx: true,
      });
      const offer = new SessionDescription({ type: 'offer', sdp: 'test-offer', id: 1 });
      await signalClient.join(
        'wss://test.livekit.io',
        'test-token',
        defaultOptions,
        undefined,
        false,
        offer,
        [request],
      );
      const joined = await decodeJoinRequestFromUrl(capturedUrl);
      expect(joined.addTrackRequests).toEqual([request]);
      expect(joined.publisherOffer).toEqual(offer);
    });

    it('does not advertise packet trailer capability by default', async () => {
      const joinResponse = createJoinResponse();
      const signalResponse = createSignalResponse('join', joinResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);
      let capturedUrl = '';

      mockWebSocketStream({
        connection: mockConnection,
        onUrl: (url) => {
          capturedUrl = url;
        },
      });

      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      const joinRequest = await decodeJoinRequestFromUrl(capturedUrl);
      expect(joinRequest.clientInfo?.capabilities).toEqual([]);
    });

    it('advertises packet trailer capability when provided', async () => {
      const joinResponse = createJoinResponse();
      const signalResponse = createSignalResponse('join', joinResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);
      let capturedUrl = '';

      mockWebSocketStream({
        connection: mockConnection,
        onUrl: (url) => {
          capturedUrl = url;
        },
      });

      await signalClient.join('wss://test.livekit.io', 'test-token', {
        ...defaultOptions,
        clientInfoCapabilities: [ClientInfo_Capability.CAP_PACKET_TRAILER],
      });

      const joinRequest = await decodeJoinRequestFromUrl(capturedUrl);
      expect(joinRequest.clientInfo?.capabilities).toEqual([
        ClientInfo_Capability.CAP_PACKET_TRAILER,
      ]);
    });

    it('does not request full ICE by default', async () => {
      const joinResponse = createJoinResponse();
      const signalResponse = createSignalResponse('join', joinResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);
      let capturedUrl = '';

      mockWebSocketStream({
        connection: mockConnection,
        onUrl: (url) => {
          capturedUrl = url;
        },
      });

      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      const joinRequest = await decodeJoinRequestFromUrl(capturedUrl);
      expect(joinRequest.connectionSettings?.disableIceLite).toBe(false);
    });

    it('requests full ICE in the join request when disableIceLite is set', async () => {
      const joinResponse = createJoinResponse();
      const signalResponse = createSignalResponse('join', joinResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);
      let capturedUrl = '';

      mockWebSocketStream({
        connection: mockConnection,
        onUrl: (url) => {
          capturedUrl = url;
        },
      });

      await signalClient.join('wss://test.livekit.io', 'test-token', {
        ...defaultOptions,
        disableIceLite: true,
      });

      const joinRequest = await decodeJoinRequestFromUrl(capturedUrl);
      expect(joinRequest.connectionSettings?.disableIceLite).toBe(true);
    });

    it('requests full ICE on the v0 path when disableIceLite is set', async () => {
      const joinResponse = createJoinResponse();
      const signalResponse = createSignalResponse('join', joinResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);
      let capturedUrl = '';

      mockWebSocketStream({
        connection: mockConnection,
        onUrl: (url) => {
          capturedUrl = url;
        },
      });

      await signalClient.join(
        'wss://test.livekit.io',
        'test-token',
        { ...defaultOptions, disableIceLite: true },
        undefined,
        true,
      );

      expect(new URL(capturedUrl).searchParams.get('disable_ice_lite')).toBe('1');
    });

    it('leaves subscriberAllowPause unset by default so the server default applies', async () => {
      const joinResponse = createJoinResponse();
      const signalResponse = createSignalResponse('join', joinResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);
      let capturedUrl = '';

      mockWebSocketStream({
        connection: mockConnection,
        onUrl: (url) => {
          capturedUrl = url;
        },
      });

      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      const joinRequest = await decodeJoinRequestFromUrl(capturedUrl);
      expect(joinRequest.connectionSettings?.subscriberAllowPause).toBeUndefined();
    });

    it.each([true, false])(
      'sets subscriberAllowPause=%s in the join request',
      async (subscriberAllowPause) => {
        const joinResponse = createJoinResponse();
        const signalResponse = createSignalResponse('join', joinResponse);
        const mockReadable = createMockReadableStream([signalResponse]);
        const mockConnection = createMockConnection(mockReadable);
        let capturedUrl = '';

        mockWebSocketStream({
          connection: mockConnection,
          onUrl: (url) => {
            capturedUrl = url;
          },
        });

        await signalClient.join('wss://test.livekit.io', 'test-token', {
          ...defaultOptions,
          subscriberAllowPause,
        });

        const joinRequest = await decodeJoinRequestFromUrl(capturedUrl);
        expect(joinRequest.connectionSettings?.subscriberAllowPause).toBe(subscriberAllowPause);
      },
    );

    it.each([
      [undefined, null],
      [true, '1'],
      [false, '0'],
    ])(
      'sets subscriber_allow_pause on the v0 path when subscriberAllowPause=%s',
      async (subscriberAllowPause, expected) => {
        const joinResponse = createJoinResponse();
        const signalResponse = createSignalResponse('join', joinResponse);
        const mockReadable = createMockReadableStream([signalResponse]);
        const mockConnection = createMockConnection(mockReadable);
        let capturedUrl = '';

        mockWebSocketStream({
          connection: mockConnection,
          onUrl: (url) => {
            capturedUrl = url;
          },
        });

        await signalClient.join(
          'wss://test.livekit.io',
          'test-token',
          { ...defaultOptions, subscriberAllowPause },
          undefined,
          true,
        );

        expect(new URL(capturedUrl).searchParams.get('subscriber_allow_pause')).toBe(expected);
      },
    );

    describe('sdk identity', () => {
      afterEach(() => {
        setWrapperSdkInfo(undefined);
        vi.unstubAllGlobals();
      });

      async function joinAndCaptureUrl(useV0Path: boolean): Promise<string> {
        const signalResponse = createSignalResponse('join', createJoinResponse());
        const mockConnection = createMockConnection(createMockReadableStream([signalResponse]));
        let capturedUrl = '';
        mockWebSocketStream({
          connection: mockConnection,
          onUrl: (url) => {
            capturedUrl = url;
          },
        });
        await signalClient.join(
          'wss://test.livekit.io',
          'test-token',
          defaultOptions,
          undefined,
          useV0Path,
        );
        return capturedUrl;
      }

      it.each([
        ['js', undefined],
        ['reactnative', 'react-native'],
        ['unityweb', 'unity-web'],
      ] as const)('sends sdk=%s on the v0 path (%s)', async (expected, scenario) => {
        if (scenario === 'react-native') {
          vi.stubGlobal('navigator', { userAgent: '', product: 'ReactNative' });
        }
        if (scenario === 'unity-web') {
          setWrapperSdkInfo({ sdk: 'UNITY_WEB', version: '2.0.1' });
        }

        const url = await joinAndCaptureUrl(true);

        expect(new URL(url).searchParams.get('sdk')).toBe(expected);
      });

      it('sends the wrapper version on the v0 path', async () => {
        setWrapperSdkInfo({ sdk: 'UNITY_WEB', version: '2.0.1' });

        const url = await joinAndCaptureUrl(true);

        expect(new URL(url).searchParams.get('version')).toBe('2.0.1');
      });

      it('reports the wrapper sdk in the v1 join request', async () => {
        setWrapperSdkInfo({ sdk: 'UNITY_WEB', version: '2.0.1' });

        const joinRequest = await decodeJoinRequestFromUrl(await joinAndCaptureUrl(false));

        expect(joinRequest.clientInfo?.sdk).toBe(ClientInfo_SDK.UNITY_WEB);
        expect(joinRequest.clientInfo?.version).toBe('2.0.1');
        expect(joinRequest.clientInfo?.otherSdks).toBe(`js:${version}`);
      });
    });
  });

  describe('Happy Path - Reconnect', () => {
    it('should successfully reconnect and receive reconnect response', async () => {
      // First, set up initial connection
      const joinResponse = createJoinResponse();
      const joinSignalResponse = createSignalResponse('join', joinResponse);
      const initialMockReadable = createMockReadableStream([joinSignalResponse]);
      const initialMockConnection = createMockConnection(initialMockReadable);

      mockWebSocketStream({ connection: initialMockConnection });

      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      // Now test reconnect
      const reconnectResponse = new ReconnectResponse({
        iceServers: [],
      });
      const reconnectSignalResponse = createSignalResponse('reconnect', reconnectResponse);
      const reconnectMockReadable = createMockReadableStream([reconnectSignalResponse]);
      const reconnectMockConnection = createMockConnection(reconnectMockReadable);

      mockWebSocketStream({ connection: reconnectMockConnection });

      const result = await signalClient.reconnect('wss://test.livekit.io', 'test-token', 'sid-123');

      expect(result).toEqual(reconnectResponse);
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    });

    it('drops stray messages during reconnect and waits for the reconnect response', async () => {
      // First, initial connection
      const joinResponse = createJoinResponse();
      const joinSignalResponse = createSignalResponse('join', joinResponse);
      const initialMockReadable = createMockReadableStream([joinSignalResponse]);
      const initialMockConnection = createMockConnection(initialMockReadable);

      mockWebSocketStream({ connection: initialMockConnection });

      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      // Server sends a stray update first, then the actual reconnect response.
      // The stray should be dropped with a warning; the reconnect response should resolve.
      const updateSignalResponse = createSignalResponse('update', { participants: [] });
      const reconnectResponse = new ReconnectResponse({ iceServers: [] });
      const reconnectSignalResponse = createSignalResponse('reconnect', reconnectResponse);
      const reconnectMockReadable = createMockReadableStream([
        updateSignalResponse,
        reconnectSignalResponse,
      ]);
      const reconnectMockConnection = createMockConnection(reconnectMockReadable);

      mockWebSocketStream({ connection: reconnectMockConnection });

      const result = await signalClient.reconnect('wss://test.livekit.io', 'test-token', 'sid-123');

      expect(result).toEqual(reconnectResponse);
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    });
  });

  describe('Failure Case - Timeout', () => {
    it('should reject with timeout error when websocket connection takes too long', async () => {
      mockWebSocketStream({ readyState: 0 }); // Never resolves

      const shortTimeoutOptions = {
        ...defaultOptions,
        websocketTimeout: 100,
      };

      const error = await signalClient
        .join('wss://test.livekit.io', 'test-token', shortTimeoutOptions)
        .catch((e) => e);

      expect(error).toBeInstanceOf(ConnectionError);
      // a stalled connect is a timeout, not a cancellation: the distinction is what lets Room try
      // the next region and record the attempt against the backoff strategy
      expect(error.reason).toBe(ConnectionErrorReason.Timeout);
      expect(error.message).toContain('room connection has timed out');
    });
  });

  describe('Failure Case - AbortSignal', () => {
    it('should reject when AbortSignal is triggered', async () => {
      const abortController = new AbortController();

      vi.mocked(WebSocketStream).mockImplementation(function () {
        // Simulate abort
        setTimeout(() => abortController.abort(new Error('User aborted connection')), 50);

        return {
          url: 'wss://test.livekit.io',
          opened: new Promise(() => {}), // Never resolves
          closed: new Promise(() => {}),
          close: vi.fn(),
          readyState: 0,
        } as any;
      });

      await expect(
        signalClient.join(
          'wss://test.livekit.io',
          'test-token',
          defaultOptions,
          abortController.signal,
        ),
      ).rejects.toThrow('User aborted connection');
    });

    it('should send leave request before closing when AbortSignal is triggered during connection', async () => {
      const abortController = new AbortController();
      const writtenMessages: Array<ArrayBuffer | string> = [];
      let streamWriterReady: (() => void) | undefined;
      const streamWriterReadyPromise = new Promise<void>((resolve) => {
        streamWriterReady = resolve;
      });

      // Create a mock writable stream that captures writes
      const mockWritable = new WritableStream({
        write(chunk) {
          writtenMessages.push(chunk);
          return Promise.resolve();
        },
      });

      // Override getWriter to signal when streamWriter is assigned
      const originalGetWriter = mockWritable.getWriter.bind(mockWritable);
      mockWritable.getWriter = () => {
        const writer = originalGetWriter();
        streamWriterReady?.();
        return writer;
      };

      const mockReadable = new ReadableStream<ArrayBuffer>({
        async start() {
          // Keep connection open but don't send join response yet
          // This simulates aborting during connection (after WS opens, before join response)
        },
      });

      const mockConnection = {
        readable: mockReadable,
        writable: mockWritable,
        protocol: '',
        extensions: '',
      };

      vi.mocked(WebSocketStream).mockImplementation(function () {
        return {
          url: 'wss://test.livekit.io',
          opened: Promise.resolve(mockConnection),
          closed: new Promise(() => {}),
          close: vi.fn(),
          readyState: 1,
        } as any;
      });

      // Start the connection
      const joinPromise = signalClient.join(
        'wss://test.livekit.io',
        'test-token',
        defaultOptions,
        abortController.signal,
      );

      // Wait for streamWriter to be assigned
      await streamWriterReadyPromise;

      // Now abort the connection (after WS opens, before join response)
      abortController.abort(new Error('User aborted connection'));

      // joinPromise should reject
      await expect(joinPromise).rejects.toThrow('User aborted connection');

      // Verify that a leave request was sent before closing
      const leaveRequestSent = writtenMessages.some((data) => {
        if (typeof data === 'string') {
          return false;
        }
        try {
          const request = SignalRequest.fromBinary(
            data instanceof ArrayBuffer ? new Uint8Array(data) : data,
          );
          return request.message?.case === 'leave';
        } catch {
          return false;
        }
      });

      expect(leaveRequestSent).toBe(true);
    });
  });

  describe('Failure Case - WebSocket Connection Errors', () => {
    it('should reject with NotAllowed error for 4xx HTTP status', async () => {
      const openedPromise = Promise.reject(new Error('Connection failed'));
      openedPromise.catch(() => {}); // prevent unhandled rejection before join attaches its handler
      mockWebSocketStream({
        opened: openedPromise,
        readyState: 3,
      });

      // Mock fetch to return 403
      (global.fetch as any).mockResolvedValueOnce({
        status: 403,
        text: async () => 'Forbidden',
      });

      await expect(
        signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
      ).rejects.toMatchObject({
        message: 'Forbidden',
        reason: ConnectionErrorReason.NotAllowed,
        status: 403,
      });
    });

    it('should reject with ServerUnreachable when fetch fails', async () => {
      const openedPromise = Promise.reject(new Error('Connection failed'));
      openedPromise.catch(() => {}); // prevent unhandled rejection before join attaches its handler
      mockWebSocketStream({
        opened: openedPromise,
        readyState: 3,
      });

      // Mock fetch to throw (network error)
      (global.fetch as any).mockRejectedValueOnce(new Error('Network error'));

      await expect(
        signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
      ).rejects.toMatchObject({
        reason: ConnectionErrorReason.ServerUnreachable,
      });
    });

    it('should handle ConnectionError from WebSocket rejection', async () => {
      const customError = ConnectionError.internal('Custom error', { status: 500 });
      const openedPromise = Promise.reject(customError);
      openedPromise.catch(() => {}); // prevent unhandled rejection before join attaches its handler
      mockWebSocketStream({
        opened: openedPromise,
        readyState: 3,
      });

      // Mock fetch to return 500
      (global.fetch as any).mockResolvedValueOnce({
        status: 500,
        text: async () => 'Internal Server Error',
      });

      await expect(
        signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
      ).rejects.toMatchObject({
        reason: ConnectionErrorReason.InternalError,
      });
    });
  });

  describe('Failure Case - No First Message', () => {
    it('should reject when no first message is received', async () => {
      // Close the stream immediately without sending a message
      const mockReadable = new ReadableStream<ArrayBuffer>({
        async start(controller) {
          controller.close();
        },
      });
      const mockConnection = createMockConnection(mockReadable);

      mockWebSocketStream({ connection: mockConnection });

      await expect(
        signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
      ).rejects.toMatchObject({
        message: 'no message received as first message',
        reason: ConnectionErrorReason.InternalError,
      });
    });
  });

  describe('Failure Case - Leave Request During Connection', () => {
    it('should reject when receiving leave request during initial join', async () => {
      const leaveRequest = new LeaveRequest({
        reason: 1, // Some disconnect reason
      });
      const signalResponse = createSignalResponse('leave', leaveRequest);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);

      mockWebSocketStream({ connection: mockConnection });

      await expect(
        signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
      ).rejects.toMatchObject(
        ConnectionError.leaveRequest(
          'Received leave request while trying to (re)connect',
          DisconnectReason.CLIENT_INITIATED,
        ),
      );
    });
  });

  describe('Failure Case - Wrong Message Type for Non-Reconnect', () => {
    it('should reject when receiving non-join message on initial connection', async () => {
      // Send a reconnect response instead of join (wrong for initial connection)
      const reconnectResponse = new ReconnectResponse({
        iceServers: [],
      });
      const signalResponse = createSignalResponse('reconnect', reconnectResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);

      mockWebSocketStream({ connection: mockConnection });

      await expect(
        signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
      ).rejects.toMatchObject({
        message: 'did not receive join response, got reconnect instead',
        reason: ConnectionErrorReason.InternalError,
      });
    });
  });

  describe('Failure Case - WebSocket Closed During Connection', () => {
    it('should reject when WebSocket closes during connection attempt', async () => {
      let closedResolve: (value: WebSocketCloseInfo) => void;
      const closedPromise = new Promise<WebSocketCloseInfo>((resolve) => {
        closedResolve = resolve;
      });

      vi.mocked(WebSocketStream).mockImplementation(function () {
        // Simulate close during connection
        queueMicrotask(() => {
          closedResolve({ closeCode: 1006, reason: 'Connection lost' });
        });

        return {
          url: 'wss://test.livekit.io',
          opened: new Promise(() => {}), // Never resolves
          closed: closedPromise,
          close: vi.fn(),
          readyState: 2, // CLOSING
        } as any;
      });

      await expect(
        signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
      ).rejects.toMatchObject({
        message: 'Websocket got closed during a (re)connection attempt: Connection lost',
        reason: ConnectionErrorReason.InternalError,
      });
    });
  });

  describe('Resuming a client that never joined', () => {
    it('is refused by the missing options rather than by the lifecycle', async () => {
      // The engine can hold a freshly created client (Room.recreateEngine) whose machine is still
      // `new`. Nothing there is resumable, and the options guard is what says so — it runs before the
      // lifecycle input, so the caller gets a warning and undefined rather than a thrown refusal.
      // If session identity ever became rehydratable, `new` would have to accept `reconnect` and this
      // is the test that should change.
      expect((signalClient as any).lifecycleState).toBe('new');

      await expect(
        signalClient.reconnect('wss://test.livekit.io', 'test-token', 'PA_session'),
      ).resolves.toBeUndefined();

      expect((signalClient as any).lifecycleState).toBe('new');
      expect(WebSocketStream).not.toHaveBeenCalled();
    });
  });

  describe('Transport closed while connected', () => {
    /** Joins with a `closed` promise the test controls, and reports what onClose saw. */
    async function joinWithControllableClose() {
      let closeTransport: (info: WebSocketCloseInfo) => void = () => {};
      const closed = new Promise<WebSocketCloseInfo>((resolve) => {
        closeTransport = resolve;
      });
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
        ),
        closed,
      });

      const closeReasons: Array<string> = [];
      signalClient.on(SignalClientEvent.Close, (reason) => closeReasons.push(reason));
      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);

      return { closeTransport, closeReasons };
    }

    it('reports a clean server close, which used to be treated as nothing happening', async () => {
      const { closeTransport, closeReasons } = await joinWithControllableClose();

      // A server that drops signalling closes cleanly — a migration that never sends its
      // Leave{action=RESUME} does exactly this. Swallowing it leaves Room and RTCEngine believing
      // they are still connected until the connection reconcile forces a full reconnect.
      closeTransport({ closeCode: 1000, reason: 'server dropped signalling' });
      await vi.waitFor(() => expect(closeReasons).toEqual(['server dropped signalling']));

      expect(signalClient.currentState).toBe(SignalConnectionState.DISCONNECTED);
    });

    it('ignores a close from a transport that has already been replaced', async () => {
      const { closeTransport, closeReasons } = await joinWithControllableClose();

      // a newer attempt takes over before the old socket reports its close
      (signalClient as any).sendLifecycleInput({ type: 'reconnect' });
      closeTransport({ closeCode: 1006, reason: 'late close from the old socket' });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(closeReasons).toEqual([]);
      expect(signalClient.currentState).toBe(SignalConnectionState.RECONNECTING);
    });
  });

  describe('Signal stream read errors', () => {
    async function join() {
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
        ),
      });
      const closeReasons: Array<string> = [];
      signalClient.on(SignalClientEvent.Close, (reason) => closeReasons.push(reason));
      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
      return closeReasons;
    }

    function failingReader(error: unknown) {
      return { read: () => Promise.reject(error) } as unknown as ReadableStreamDefaultReader<
        string | ArrayBuffer
      >;
    }

    it('logs an unexpected read failure at error level and reports the close', async () => {
      const closeReasons = await join();
      const errorSpy = vi.spyOn((signalClient as any).log, 'error');

      const error = new ConnectionError(
        'WS closed unexpectedly',
        ConnectionErrorReason.InternalError,
      );
      await signalClient.startReadingLoop(failingReader(error));

      expect(errorSpy).toHaveBeenCalledWith('error reading from signal stream', { error });
      expect(closeReasons).toEqual(['error in reading loop']);
    });

    it('does not log an error when the read fails because the client closed the connection', async () => {
      const closeReasons = await join();
      await signalClient.close();
      const errorSpy = vi.spyOn((signalClient as any).log, 'error');
      const debugSpy = vi.spyOn((signalClient as any).log, 'debug');

      const error = new ConnectionError(
        'WS closed unexpectedly',
        ConnectionErrorReason.InternalError,
      );
      await signalClient.startReadingLoop(failingReader(error));

      expect(errorSpy).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining('ignoring transport close'),
        expect.objectContaining({ reason: 'error in reading loop', error }),
      );
      expect(closeReasons).toEqual([]);
    });
  });

  describe('Messages received while closing', () => {
    it.each([
      [
        'leave',
        new SignalResponse({
          message: {
            case: 'leave',
            value: new LeaveRequest({ reason: DisconnectReason.CLIENT_INITIATED }),
          },
        }),
      ],
      [
        'pongResp',
        new SignalResponse({
          message: { case: 'pongResp', value: { lastPingTimestamp: BigInt(Date.now()) } },
        }),
      ],
    ])('does not restart the ping timeout for a %s', async (_, response) => {
      // the server answers our leave while close() waits for the socket to close
      let controller!: ReadableStreamDefaultController<ArrayBuffer>;
      const readable = new ReadableStream<ArrayBuffer>({
        start(c) {
          controller = c;
          c.enqueue(
            createSignalResponse('join', createJoinResponse()).toBinary().buffer as ArrayBuffer,
          );
        },
      });
      mockWebSocketStream({ connection: createMockConnection(readable) });
      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      vi.useFakeTimers();
      try {
        const warnSpy = vi.spyOn((signalClient as any).log, 'warn');
        const closing = signalClient.close();
        // close() has cleared the ping timers and now waits up to 250 ms for the socket to close
        await vi.advanceTimersByTimeAsync(100);
        controller.enqueue(response.toBinary().buffer as ArrayBuffer);
        await vi.advanceTimersByTimeAsync(150);
        await closing;
        expect(signalClient.currentState).toBe(SignalConnectionState.DISCONNECTED);

        // pingTimeout is 30 s in the join response
        await vi.advanceTimersByTimeAsync(30_000);
        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('ping timeout triggered'));
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Held requests during a resume', () => {
    /**
     * Records the tracks whose mute requests reach the wire, in order. `mute` is session-scoped —
     * it is absent from the pass-through list — so it is the class of request a resume holds.
     * Filtered rather than counted, because keepalive traffic shares the transport.
     */
    function captureMutedTracks() {
      const muted: Array<string> = [];
      const writable = new WritableStream<ArrayBuffer | string>({
        write(chunk) {
          const request = SignalRequest.fromBinary(new Uint8Array(chunk as ArrayBuffer));
          if (request.message?.case === 'mute') {
            muted.push(request.message.value.sid);
          }
        },
      });
      return { muted, writable };
    }

    it('releases held requests before ones issued while the engine is still catching up', async () => {
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
        ),
      });
      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      const { muted, writable } = captureMutedTracks();
      mockWebSocketStream({
        connection: {
          ...createMockConnection(
            createMockReadableStream([
              createSignalResponse('reconnect', new ReconnectResponse({ iceServers: [] })),
            ]),
          ),
          writable,
        },
      });

      const resuming = signalClient.reconnect('wss://test.livekit.io', 'test-token', 'sid-123');
      expect(signalClient.currentState).toBe(SignalConnectionState.RECONNECTING);

      // issued while the resume is in flight, so it waits rather than racing it
      await signalClient.sendMuteTrack('held-during-resume', true);
      expect(muted).toEqual([]);

      await resuming;
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);

      // The transport is back, but the engine has not called setReconnected yet — a resume is only
      // complete once the media path is back too, which in a real session is seconds later. A
      // request issued in that window must not overtake the one that has been waiting.
      await signalClient.sendMuteTrack('issued-while-catching-up', true);
      expect(muted).toEqual([]);

      signalClient.setReconnected();
      await signalClient.sendMuteTrack('issued-after-reconnected', true);

      expect(muted).toEqual([
        'held-during-resume',
        'issued-while-catching-up',
        'issued-after-reconnected',
      ]);
    });
  });

  describe('Leave reason', () => {
    it('sends the reason it is given and CLIENT_INITIATED by default', async () => {
      const reasons: Array<DisconnectReason> = [];
      const writable = new WritableStream<ArrayBuffer | string>({
        write(chunk) {
          const request = SignalRequest.fromBinary(new Uint8Array(chunk as ArrayBuffer));
          if (request.message?.case === 'leave') {
            reasons.push(request.message.value.reason);
          }
        },
      });
      mockWebSocketStream({
        connection: {
          ...createMockConnection(
            createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
          ),
          writable,
        },
      });
      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      await signalClient.sendLeave();
      await signalClient.sendLeave(DisconnectReason.JOIN_FAILURE);

      expect(reasons).toEqual([DisconnectReason.CLIENT_INITIATED, DisconnectReason.JOIN_FAILURE]);
    });
  });

  describe('Failure Case - Closed After Upgrade', () => {
    it('fails fast rather than waiting out the first-message timeout', async () => {
      // The upgrade succeeds and the server then closes without sending a join response. Nothing
      // else will reject here, so the close has to — otherwise the attempt hangs until the
      // first-message timeout and reports a timeout instead of the close that caused it.
      const neverYields = new ReadableStream<ArrayBuffer>({ start() {} });
      mockWebSocketStream({
        connection: createMockConnection(neverYields),
        closed: Promise.resolve({ closeCode: 1011, reason: 'closed before join' }),
      });

      const err = await signalClient
        .join('wss://test.livekit.io', 'test-token', defaultOptions)
        .then(
          () => undefined,
          (e) => e,
        );

      expect(err).toMatchObject({ reason: ConnectionErrorReason.InternalError });
      expect((err as Error).message).toContain('Websocket got closed during');
    });
  });

  describe('Failure Case - Upgrade Rejected', () => {
    it('surfaces the classified error, not the close that races it', async () => {
      // A refused token fails the upgrade and closes the socket at once, but classifying the failure
      // needs a round trip to the validate endpoint. The close must not pre-empt that answer, or a
      // caller checking for a 401 sees a generic "websocket got closed" instead.
      vi.mocked(fetch).mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () => resolve({ status: 401, text: async () => 'permission denied' } as Response),
              20,
            );
          }),
      );

      vi.mocked(WebSocketStream).mockImplementation(function () {
        return {
          url: 'wss://test.livekit.io',
          opened: Promise.reject(new Error('HTTP Authentication failed')),
          closed: Promise.resolve({ closeCode: 1006, reason: '' }),
          close: vi.fn(),
          readyState: 3,
        } as any;
      });

      await expect(
        signalClient.join('wss://test.livekit.io', 'bad-token', defaultOptions),
      ).rejects.toMatchObject({
        reason: ConnectionErrorReason.NotAllowed,
        status: 401,
      });
    });
  });

  describe('Failure Case - Validate Request Hangs', () => {
    // A socket that never opens on its own (a lossy network) and whose `opened` rejects once the
    // client closes it, like a real WebSocketStream aborted during the handshake.
    function mockHangingWebSocket() {
      vi.mocked(WebSocketStream).mockImplementationOnce(function () {
        let rejectOpened!: (e: unknown) => void;
        let resolveClosed!: (info: WebSocketCloseInfo) => void;
        return {
          url: 'wss://test.livekit.io',
          opened: new Promise((_, reject) => (rejectOpened = reject)),
          closed: new Promise((resolve) => (resolveClosed = resolve)),
          close: vi.fn(() => {
            rejectOpened(new Error('aborted during handshake'));
            resolveClosed({ closeCode: 1006, reason: '' });
          }),
          readyState: 0,
        } as any;
      });
    }

    it('does not let a timed-out attempt block the next one', async () => {
      // A validate request on a dead pooled connection only settles once its abort signal fires.
      // Without a deadline it held the connection lock, so the next attempt never started. A
      // timed-out attempt now skips validation entirely, since its caller has already been rejected.
      vi.useFakeTimers();
      try {
        const hangingFetch = (_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
          });
        vi.mocked(fetch).mockImplementationOnce(hangingFetch).mockImplementationOnce(hangingFetch);
        mockHangingWebSocket();
        mockHangingWebSocket();

        // building the join request finishes on real I/O, so wait for each socket before advancing
        const first = expect(
          signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
        ).rejects.toMatchObject({ reason: ConnectionErrorReason.Timeout });
        await vi.waitFor(() => expect(WebSocketStream).toHaveBeenCalledTimes(1));
        await vi.advanceTimersByTimeAsync(defaultOptions.websocketTimeout);
        await first;

        const second = expect(
          signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
        ).rejects.toMatchObject({ reason: ConnectionErrorReason.Timeout });
        // past the validate deadline, which is what releases the lock the first attempt holds
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(WebSocketStream).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(defaultOptions.websocketTimeout);
        await second;

        expect(fetch).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        // drop the unused hanging fetches so they don't leak into later tests
        vi.mocked(fetch).mockReset();
      }
    });
  });

  describe('Failure Case - No global Event (React Native)', () => {
    // Hermes/React Native does not define global Event. The connect abort handler used to
    // evaluate `instanceof Event` unconditionally, which threw ReferenceError and left the
    // timeout unable to reject the join (see #2223). WebSocketStream.opened already rejects on
    // close-before-open (#2179); this covers the remaining Event guard.
    function mockHangingWebSocket() {
      vi.mocked(WebSocketStream).mockImplementationOnce(function () {
        let rejectOpened!: (e: unknown) => void;
        let resolveClosed!: (info: WebSocketCloseInfo) => void;
        return {
          url: 'wss://test.livekit.io',
          opened: new Promise((_, reject) => (rejectOpened = reject)),
          closed: new Promise((resolve) => (resolveClosed = resolve)),
          close: vi.fn(() => {
            rejectOpened(new Error('aborted during handshake'));
            resolveClosed({ closeCode: 1006, reason: '' });
          }),
          readyState: 0,
        } as any;
      });
    }

    it('still times out a hanging join when global Event is undefined', async () => {
      const originalEvent = globalThis.Event;
      vi.useFakeTimers();
      try {
        // @ts-expect-error intentional RN-like environment
        delete globalThis.Event;
        mockHangingWebSocket();

        const join = expect(
          signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
        ).rejects.toMatchObject({ reason: ConnectionErrorReason.Timeout });
        await vi.waitFor(() => expect(WebSocketStream).toHaveBeenCalledTimes(1));
        await vi.advanceTimersByTimeAsync(defaultOptions.websocketTimeout);
        await join;
      } finally {
        globalThis.Event = originalEvent;
        vi.useRealTimers();
      }
    });
  });

  describe.each([
    ['v0', true],
    ['v1', false],
  ])('Last pong time on a resume (%s path)', (_path, useV0Path) => {
    /** Joins with a `closed` promise the test controls. */
    async function join() {
      let closeTransport: (info: WebSocketCloseInfo) => void = () => {};
      const closed = new Promise<WebSocketCloseInfo>((resolve) => {
        closeTransport = resolve;
      });
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
        ),
        closed,
      });
      await signalClient.join(
        'wss://test.livekit.io',
        'test-token',
        defaultOptions,
        undefined,
        useV0Path,
      );
      return closeTransport;
    }

    /** Resumes and returns the last pong time that the request carries. */
    async function resume(): Promise<string | undefined> {
      let capturedUrl = '';
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([
            createSignalResponse('reconnect', new ReconnectResponse({ iceServers: [] })),
          ]),
        ),
        onUrl: (url) => {
          capturedUrl = url;
        },
      });
      await signalClient.reconnect('wss://test.livekit.io', 'test-token', 'PA_session');
      if (useV0Path) {
        return new URL(capturedUrl).searchParams.get('last_pong_timestamp') ?? undefined;
      }
      const { lastPongTimestamp } = await decodeJoinRequestFromUrl(capturedUrl);
      return lastPongTimestamp ? lastPongTimestamp.toString() : undefined;
    }

    function pongResp(timestamp: number) {
      return new SignalResponse({
        message: {
          case: 'pongResp',
          value: { lastPingTimestamp: BigInt(Date.now()), timestamp: BigInt(timestamp) },
        },
      });
    }

    it.each([
      ['pong', new SignalResponse({ message: { case: 'pong', value: BigInt(1234) } })],
      ['pongResp', pongResp(1234)],
    ])('sends the server time of the last %s', async (_, response) => {
      await join();
      (signalClient as any).handleSignalResponse(response);

      expect(await resume()).toBe('1234');
    });

    it('sends nothing when no pong was processed', async () => {
      await join();

      expect(await resume()).toBeUndefined();
    });

    it('keeps the time of the last pong processed before the transport was lost', async () => {
      const closeTransport = await join();
      (signalClient as any).handleSignalResponse(pongResp(1000));

      closeTransport({ closeCode: 1006, reason: 'transport lost' });
      await vi.waitFor(() =>
        expect(signalClient.currentState).toBe(SignalConnectionState.DISCONNECTED),
      );
      // the read loop can still deliver a pong from the transport that was given up on
      (signalClient as any).handleSignalResponse(pongResp(2000));

      expect(await resume()).toBe('1000');
    });

    it('does not carry the time into a new session', async () => {
      await join();
      (signalClient as any).handleSignalResponse(pongResp(1000));
      await signalClient.close();

      await join();

      expect(await resume()).toBeUndefined();
    });
  });

  describe('Establishing over an existing session', () => {
    async function joinSuccessfully() {
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
        ),
      });
      await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    }

    it('refuses a join over a live session rather than opening a transport it would discard', async () => {
      await joinSuccessfully();
      const transportsOpened = vi.mocked(WebSocketStream).mock.calls.length;

      await expect(
        signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions),
      ).rejects.toMatchObject({
        message: expect.stringContaining("from 'connected'"),
        reason: ConnectionErrorReason.InternalError,
      });

      // refusing is not a teardown: the live session is untouched and no transport was opened
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
      expect(vi.mocked(WebSocketStream).mock.calls.length).toBe(transportsOpened);
    });

    it('resumes after a close, which is how the engine recovers from an unexpected one', async () => {
      await joinSuccessfully();
      await signalClient.close();
      expect((signalClient as any).lifecycleState).toBe('closed');

      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([
            createSignalResponse('reconnect', new ReconnectResponse({ iceServers: [] })),
          ]),
        ),
      });

      await expect(
        signalClient.reconnect('wss://test.livekit.io', 'test-token', 'PA_session'),
      ).resolves.toBeDefined();
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    });

    it('waits for an in-flight close to settle instead of racing its teardown', async () => {
      await joinSuccessfully();
      mockWebSocketStream({
        connection: createMockConnection(
          createMockReadableStream([createSignalResponse('join', createJoinResponse())]),
        ),
      });

      // close and join without awaiting the close in between. The public projection folds
      // `disconnecting` into DISCONNECTED, so the precondition is read off the lifecycle itself.
      const closing = signalClient.close();
      expect((signalClient as any).lifecycleState).toBe('disconnecting');
      const joining = signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      await closing;
      await expect(joining).resolves.toBeDefined();
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    });
  });

  describe('Edge Cases and State Management', () => {
    it('should set state to CONNECTING when joining', async () => {
      expect(signalClient.currentState).toBe(SignalConnectionState.DISCONNECTED);

      const joinResponse = createJoinResponse();
      const signalResponse = createSignalResponse('join', joinResponse);
      const mockReadable = createMockReadableStream([signalResponse]);
      const mockConnection = createMockConnection(mockReadable);

      mockWebSocketStream({ connection: mockConnection });

      const joinPromise = signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

      // State should be CONNECTING before connection completes
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTING);

      await joinPromise;

      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    });
  });
});

describe('SignalClient utility functions', () => {
  describe('toProtoSessionDescription', () => {
    it('should convert RTCSessionDescriptionInit to proto SessionDescription', async () => {
      const { toProtoSessionDescription } = await import('./SignalClient');

      const rtcDesc: RTCSessionDescriptionInit = {
        type: 'offer',
        sdp: 'v=0\r\no=- 123 456 IN IP4 127.0.0.1\r\n',
      };

      const protoDesc = toProtoSessionDescription(rtcDesc, 42);

      expect(protoDesc.type).toBe('offer');
      expect(protoDesc.sdp).toBe('v=0\r\no=- 123 456 IN IP4 127.0.0.1\r\n');
      expect(protoDesc.id).toBe(42);
    });

    it('should handle answer type', async () => {
      const { toProtoSessionDescription } = await import('./SignalClient');

      const rtcDesc: RTCSessionDescriptionInit = {
        type: 'answer',
        sdp: 'v=0\r\n',
      };

      const protoDesc = toProtoSessionDescription(rtcDesc);

      expect(protoDesc.type).toBe('answer');
      expect(protoDesc.sdp).toBe('v=0\r\n');
    });
  });
});

describe('SignalClient.handleSignalConnected', () => {
  let signalClient: SignalClient;

  const defaultOptions = {
    autoSubscribe: true,
    maxRetries: 0,
    e2eeEnabled: false,
    websocketTimeout: 1000,
    singlePeerConnection: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    signalClient = new SignalClient(false);
  });

  it('should set state to CONNECTED', () => {
    const mockReadable = new ReadableStream<ArrayBuffer>();
    const mockConnection = createMockConnection(mockReadable);

    // handleSignalConnected only ever runs with an attempt in flight, so establish that first
    (signalClient as any).sendLifecycleInput({ type: 'connect' });

    // Access the method through a type assertion for testing
    const handleMethod = (signalClient as any).handleSignalConnected;
    if (handleMethod) {
      handleMethod.call(signalClient, mockConnection, undefined, (signalClient as any).attemptId);
      expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    }
  });

  it('discards a connection whose attempt was abandoned while awaiting the first message', () => {
    const mockReadable = new ReadableStream<ArrayBuffer>();
    const mockConnection = createMockConnection(mockReadable);
    const setIntervalSpy = vi.spyOn(CriticalTimers, 'setInterval');
    const getReaderSpy = vi.spyOn(mockConnection.readable, 'getReader');

    // a previous session supplied the keepalive config, so arming really would start a timer
    (signalClient as any).pingIntervalDuration = 10;
    (signalClient as any).pingTimeoutDuration = 30;

    // an attempt is in flight, and its transport opens...
    (signalClient as any).sendLifecycleInput({ type: 'connect' });
    const abandonedAttemptId = (signalClient as any).attemptId;

    // ...but the caller gives up before the server's first message arrives
    (signalClient as any).sendLifecycleInput({
      type: 'connectFailed',
      error: new Error('aborted'),
    });
    expect(signalClient.currentState).toBe(SignalConnectionState.DISCONNECTED);

    // the first message lands anyway: it must not arm a heartbeat or a reader for a dead session
    (signalClient as any).handleSignalConnected(mockConnection, undefined, abandonedAttemptId);

    expect(signalClient.currentState).toBe(SignalConnectionState.DISCONNECTED);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(getReaderSpy).not.toHaveBeenCalled();
    expect((signalClient as any).pingInterval).toBeUndefined();
  });

  it('still arms the heartbeat and reader for the attempt that owns the session', () => {
    const mockReadable = new ReadableStream<ArrayBuffer>();
    const mockConnection = createMockConnection(mockReadable);
    const setIntervalSpy = vi.spyOn(CriticalTimers, 'setInterval');
    const getReaderSpy = vi.spyOn(mockConnection.readable, 'getReader');

    (signalClient as any).pingIntervalDuration = 10;
    (signalClient as any).pingTimeoutDuration = 30;

    (signalClient as any).sendLifecycleInput({ type: 'connect' });
    (signalClient as any).handleSignalConnected(
      mockConnection,
      undefined,
      (signalClient as any).attemptId,
    );

    expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
    expect(setIntervalSpy).toHaveBeenCalled();
    expect(getReaderSpy).toHaveBeenCalled();
  });

  it('should start reading loop without first message', async () => {
    const joinResponse = createJoinResponse();
    const signalResponse = createSignalResponse('join', joinResponse);
    const mockReadable = createMockReadableStream([signalResponse]);
    const mockConnection = createMockConnection(mockReadable);

    mockWebSocketStream({ connection: mockConnection });

    await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

    // Verify connection was established successfully
    expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
  });

  it('should start reading loop with first message', async () => {
    const joinResponse = createJoinResponse();
    const signalResponse = createSignalResponse('join', joinResponse);
    const mockReadable = createMockReadableStream([signalResponse]);
    const mockConnection = createMockConnection(mockReadable);

    mockWebSocketStream({ connection: mockConnection });

    await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

    expect(signalClient.currentState).toBe(SignalConnectionState.CONNECTED);
  });
});

describe('SignalClient.validateFirstMessage', () => {
  let signalClient: SignalClient;

  const defaultOptions = {
    autoSubscribe: true,
    maxRetries: 0,
    e2eeEnabled: false,
    websocketTimeout: 1000,
    singlePeerConnection: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    signalClient = new SignalClient(false);
  });

  it('should accept join response for initial connection', () => {
    const joinResponse = createJoinResponse();
    const signalResponse = createSignalResponse('join', joinResponse);

    const validateMethod = (signalClient as any).validateFirstMessage;
    if (validateMethod) {
      const result = validateMethod.call(signalClient, signalResponse, false);
      expect(result.isValid).toBe(true);
      expect(result.response).toEqual(joinResponse);
    }
  });

  it('should accept reconnect response for reconnection', async () => {
    // First establish a connection to set options
    const joinResponse = createJoinResponse();
    const joinSignalResponse = createSignalResponse('join', joinResponse);
    const initialMockReadable = createMockReadableStream([joinSignalResponse]);
    const initialMockConnection = createMockConnection(initialMockReadable);

    mockWebSocketStream({ connection: initialMockConnection });
    await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

    // Move the lifecycle machine to reconnecting to match the validation logic
    (signalClient as any).sendLifecycleInput({ type: 'reconnect' });

    const reconnectResponse = new ReconnectResponse({ iceServers: [] });
    const signalResponse = createSignalResponse('reconnect', reconnectResponse);

    const validateMethod = (signalClient as any).validateFirstMessage;
    if (validateMethod) {
      const result = validateMethod.call(signalClient, signalResponse, true);
      expect(result.isValid).toBe(true);
      expect(result.response).toEqual(reconnectResponse);
    }
  });

  it('should reject non-reconnect message during reconnecting state', async () => {
    // First establish a connection
    const joinResponse = createJoinResponse();
    const joinSignalResponse = createSignalResponse('join', joinResponse);
    const initialMockReadable = createMockReadableStream([joinSignalResponse]);
    const initialMockConnection = createMockConnection(initialMockReadable);

    mockWebSocketStream({ connection: initialMockConnection });
    await signalClient.join('wss://test.livekit.io', 'test-token', defaultOptions);

    // Move the lifecycle machine to reconnecting
    (signalClient as any).sendLifecycleInput({ type: 'reconnect' });

    const updateSignalResponse = createSignalResponse('update', { participants: [] });

    const validateMethod = (signalClient as any).validateFirstMessage;
    if (validateMethod) {
      const result = validateMethod.call(signalClient, updateSignalResponse, true);
      expect(result.isValid).toBe(false);
      expect(result.error).toBeInstanceOf(ConnectionError);
    }
  });

  it('should reject leave request during connection attempt', () => {
    // Move the lifecycle machine to connecting to be in establishing connection state
    (signalClient as any).sendLifecycleInput({ type: 'connect' });

    const leaveRequest = new LeaveRequest({ reason: 1 });
    const signalResponse = createSignalResponse('leave', leaveRequest);

    const validateMethod = (signalClient as any).validateFirstMessage;
    if (validateMethod) {
      const result = validateMethod.call(signalClient, signalResponse, false);
      expect(result.isValid).toBe(false);
      expect(result.error).toBeInstanceOf(ConnectionError);
      expect(result.error?.reason).toBe(ConnectionErrorReason.LeaveRequest);
    }
  });

  it('should reject non-join message for initial connection', () => {
    const reconnectResponse = new ReconnectResponse({ iceServers: [] });
    const signalResponse = createSignalResponse('reconnect', reconnectResponse);

    const validateMethod = (signalClient as any).validateFirstMessage;
    if (validateMethod) {
      const result = validateMethod.call(signalClient, signalResponse, false);
      expect(result.isValid).toBe(false);
      expect(result.error).toBeInstanceOf(ConnectionError);
      expect(result.error?.reason).toBe(ConnectionErrorReason.InternalError);
    }
  });
});

describe('SignalClient.handleConnectionError', () => {
  let signalClient: SignalClient;

  beforeEach(() => {
    vi.clearAllMocks();
    signalClient = new SignalClient(false);
  });

  it('should return NotAllowed error for 4xx HTTP status', async () => {
    (global.fetch as any).mockResolvedValueOnce({
      status: 403,
      text: async () => 'Forbidden',
    });

    const handleMethod = (signalClient as any).handleConnectionError;
    if (handleMethod) {
      const error = new Error('Connection failed');
      const result = await handleMethod.call(signalClient, error, 'wss://test.livekit.io/validate');

      expect(result).toBeInstanceOf(ConnectionError);
      expect(result.reason).toBe(ConnectionErrorReason.NotAllowed);
      expect(result.status).toBe(403);
      expect(result.message).toBe('Forbidden');
    }
  });

  it('should return ConnectionError as-is if it is already a ConnectionError', async () => {
    const connectionError = ConnectionError.internal('Custom error');

    (global.fetch as any).mockResolvedValueOnce({
      status: 500,
      text: async () => 'Internal Server Error',
    });

    const handleMethod = (signalClient as any).handleConnectionError;
    if (handleMethod) {
      const result = await handleMethod.call(
        signalClient,
        connectionError,
        'wss://test.livekit.io/validate',
      );

      expect(result).toBe(connectionError);
      expect(result.reason).toBe(ConnectionErrorReason.InternalError);
    }
  });

  it('should return InternalError for non-4xx HTTP status', async () => {
    (global.fetch as any).mockResolvedValueOnce({
      status: 500,
      text: async () => 'Internal Server Error',
    });

    const handleMethod = (signalClient as any).handleConnectionError;
    if (handleMethod) {
      const error = new Error('Connection failed');
      const result = await handleMethod.call(signalClient, error, 'wss://test.livekit.io/validate');

      expect(result).toBeInstanceOf(ConnectionError);
      expect(result.reason).toBe(ConnectionErrorReason.InternalError);
    }
  });

  it('should return ServerUnreachable when fetch fails', async () => {
    (global.fetch as any).mockRejectedValueOnce(new Error('Network error'));

    const handleMethod = (signalClient as any).handleConnectionError;
    if (handleMethod) {
      const error = new Error('Connection failed');
      const result = await handleMethod.call(signalClient, error, 'wss://test.livekit.io/validate');

      expect(result).toBeInstanceOf(ConnectionError);
      expect(result.reason).toBe(ConnectionErrorReason.ServerUnreachable);
    }
  });

  it('should handle fetch throwing ConnectionError', async () => {
    const fetchError = ConnectionError.serverUnreachable('Fetch failed');
    (global.fetch as any).mockRejectedValueOnce(fetchError);

    const handleMethod = (signalClient as any).handleConnectionError;
    if (handleMethod) {
      const error = new Error('Connection failed');
      const result = await handleMethod.call(signalClient, error, 'wss://test.livekit.io/validate');

      expect(result).toBe(fetchError);
    }
  });
});

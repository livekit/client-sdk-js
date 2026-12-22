import { DisconnectReason, ReconnectReason } from '@livekit/protocol';
import * as semconv from '@livekit/protocol/semconv';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { configureTelemetryHost, disableTelemetry, runtime as telemetry } from '.';
import log, {
  LOG_OWNER,
  LogLevel,
  LoggerNames,
  getLogger,
  setLogCapture,
  setLogLevel,
} from '../logger';
import { ConnectionError } from '../room/errors';
import { setWrapperSdkInfo } from '../room/utils';
import { version } from '../version';
import { observeBrowser } from './device';
import type { LogRecord, SpanRecord, TelemetryRecord } from './otlp';
import { encode, mask, rejectedRecords } from './otlp';
import { FLUSH_INTERVAL_MS, Pipeline } from './pipeline';
import { StatsPoller } from './poller';
import { TelemetryScope, TelemetrySpan, errorType, guarded } from './scope';
import {
  MemoryStorage,
  type TelemetryStorage,
  batchId,
  decodeBatch,
  encodeBatch,
  parseBatchId,
} from './storage';
import { backoffMs, classify, cloudHost, ingestUrl, parseRetryAfter, readToken } from './transport';
import { foldLayers, peerSamples } from './webrtc';

/**
 * The JS-only paths of the pipeline: storage, token parsing, URL rules, the collector-answer table
 * and the self-report, against a mock `fetch`. Spans, events and the browser session are covered
 * end to end in `telemetry.browser.test.ts`.
 */

const b64 = (value: object) =>
  btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwt = (claims: object) => `${b64({ alg: 'HS256' })}.${b64(claims)}.sig`;
const future = Math.floor(Date.now() / 1000) + 600;
const granted = (extra: object = {}) =>
  jwt({ exp: future, observability: { write: true }, ...extra });
const CLOUD = 'wss://proj-abc.livekit.cloud';

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

function mockFetch(
  answers: Array<{ status: number; headers?: Record<string, string>; body?: BodyInit }>,
) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (init.signal?.aborted) throw new Error('aborted');
    const body = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    const answer = answers.shift() ?? { status: 200 };
    return new Response(answer.body ?? '', { status: answer.status, headers: answer.headers });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

function connectedScope(pipeline: Pipeline, token = granted(), url = CLOUD) {
  const scope = new TelemetryScope(pipeline);
  scope.setServer(url, token);
  pipeline.roomActive(scope, true);
  return scope;
}

/**
 * An open connect holds every upload, a forced one too. The hold's 60 s cap lets one batch out
 * each time (SPEC): the clock steps past it `batches` times and fires no timer.
 */
async function pastHold(pipeline: Pipeline, batches = 1) {
  await pipeline.flush(); // the hold's clock starts
  for (let i = 0; i < batches; i += 1) {
    vi.setSystemTime(Date.now() + 60_000);
    await pipeline.flush();
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** No unit test reaches the network: what a leftover timer sends between two tests goes nowhere. */
const offline = () =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('no network in unit tests');
    }),
  );
offline();

/** The strings inside a (gzipped) request body — protobuf keeps them verbatim. */
async function textOf(call: Call) {
  const encoding = call.headers['Content-Encoding'];
  const stream = new Blob([call.body as BlobPart]).stream();
  const plain = encoding ? stream.pipeThrough(new DecompressionStream('gzip')) : stream;
  return new TextDecoder().decode(await new Response(plain).arrayBuffer());
}

/** Every string that the object graph under `root` holds: own properties, and the entries of maps and sets. */
function reachableStrings(root: unknown): string[] {
  const seen = new Set<unknown>();
  const found: string[] = [];
  const todo = [root];
  while (todo.length > 0) {
    const value = todo.pop();
    if (typeof value === 'string') found.push(value);
    if (typeof value !== 'object' || value === null || seen.has(value)) continue;
    seen.add(value);
    if (value instanceof Map) todo.push(...value.keys(), ...value.values());
    if (value instanceof Set) todo.push(...value);
    todo.push(...Object.values(value));
  }
  return found;
}

async function flushed(pipeline: Pipeline) {
  await pipeline.flush();
  // a 413 split or a wake-up is served by the next pass
  await pipeline.flush();
}

/**
 * Waits until no pass runs and none is queued behind it. A request is real asynchronous work that
 * the fake clock does not drive, so a test that awaits one pass can end while the next one starts.
 */
async function settled(pipeline: Pipeline) {
  const passing = () => (pipeline as unknown as { flushing?: Promise<void> }).flushing;
  while (passing()) {
    await passing();
    await Promise.resolve(); // a flush that waited for that pass starts its own now
  }
}

describe('transport rules', () => {
  test('derives the ingest only from a Cloud host over TLS', () => {
    expect(cloudHost('wss://proj.livekit.cloud')).toBe('proj.livekit.cloud');
    expect(cloudHost('https://proj.staging.livekit.cloud/')).toBe('proj.staging.livekit.cloud');
    expect(cloudHost('ws://proj.livekit.cloud')).toBeUndefined();
    expect(cloudHost('wss://proj.livekit.cloud:8443')).toBeUndefined();
    expect(cloudHost('wss://user@proj.livekit.cloud')).toBeUndefined();
    expect(cloudHost('wss://proj.livekit.cloud.evil.com')).toBeUndefined();
    expect(cloudHost('wss://localhost:7880')).toBeUndefined();
    expect(cloudHost('not a url')).toBeUndefined();
  });

  test('reads the grant and exp off the token without verifying it', () => {
    expect(readToken(granted())).toMatchObject({ granted: true, expired: false });
    expect(readToken(jwt({ observability: { clientWrite: true } }))).toMatchObject({
      granted: true,
      expiresAt: undefined,
    });
    expect(readToken(jwt({ exp: future, video: { roomJoin: true } })).granted).toBe(false);
    expect(readToken(jwt({ exp: 1, observability: { write: true } })).expired).toBe(true);
    expect(readToken(jwt({ exp: 'soon', observability: { write: true } })).expired).toBe(true);
    expect(readToken('garbage')).toEqual({ granted: false, expired: true });
  });

  test('classifies every collector answer the SPEC table names', () => {
    expect(classify(200, null, '')).toEqual({ kind: 'accepted', rejected: 0 });
    expect(classify(400, null, '')).toEqual({ kind: 'rejected' });
    expect(classify(0, null, '')).toEqual({ kind: 'rejected' }); // an opaque redirect
    expect(classify(413, null, '')).toEqual({ kind: 'oversized' });
    expect(classify(403, null, 'Project data recording is disabled by owner')).toEqual({
      kind: 'disabled',
    });
    expect(classify(401, null, 'invalid token')).toEqual({ kind: 'unauthorized' });
    expect(classify(404, null, '')).toEqual({ kind: 'gone' });
    expect(classify(429, null, '')).toEqual({ kind: 'pause', forMs: 60_000 });
    expect(classify(429, '7', '')).toEqual({ kind: 'pause', forMs: 7_000 });
    expect(classify(503, '12', '')).toEqual({ kind: 'pause', forMs: 12_000 });
    expect(classify(503, null, '')).toEqual({ kind: 'retry' });
    expect(classify(502, null, '')).toEqual({ kind: 'retry' });
    expect(classify(500, null, '')).toEqual({ kind: 'rejected' });
    expect(classify(500, null, 'type.googleapis.com/google.rpc.RetryInfo')).toEqual({
      kind: 'retry',
    });
  });

  test('bounds Retry-After and the backoff', () => {
    const now = Date.parse('2026-10-01T12:00:00Z');
    expect(parseRetryAfter('30', now)).toBe(30_000);
    expect(parseRetryAfter('-5', now)).toBe(0);
    expect(parseRetryAfter('Thu, 01 Oct 2026 12:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('garbage', now)).toBeUndefined();
    expect(parseRetryAfter(String(10 * 24 * 3600), now)).toBe(24 * 3600 * 1000);
    for (const failures of [1, 3, 20]) {
      const wait = backoffMs(failures);
      expect(wait).toBeGreaterThanOrEqual(0);
      expect(wait).toBeLessThanOrEqual(Math.min(60_000, 1000 * 2 ** (failures - 1)));
    }
  });
});

describe('storage', () => {
  test('ids carry the batch metadata and sort oldest first', () => {
    const id = batchId(
      { timeMs: 1_700_000_000_000, records: 12, kind: 'traces', host: 'p.livekit.cloud' },
      7,
    );
    expect(parseBatchId(id)).toEqual({
      timeMs: 1_700_000_000_000,
      records: 12,
      kind: 'traces',
      host: 'p.livekit.cloud',
      pinned: false,
    });
    expect(parseBatchId(batchId({ timeMs: 1, records: 1, kind: 'logs', host: '' }, 1))?.host).toBe(
      '',
    );
    // A pinned batch says so in its id: a launch that does not hold its token can tell.
    const pinned = batchId({ timeMs: 1, records: 2, kind: 'logs', host: 'p_x', pinned: true }, 1);
    expect(parseBatchId(pinned)).toEqual({
      timeMs: 1,
      records: 2,
      kind: 'logs',
      host: 'p_x',
      pinned: true,
    });
    expect(parseBatchId('garbage')).toBeUndefined();
    // A time that is not a number would never age out: the id is not a batch.
    expect(parseBatchId('garbage_000001_1_l_review.livekit.cloud')).toBeUndefined();
    // Only the 15 decimal digits that `batchId` writes: other spellings of a number are not a time.
    for (const time of [
      '9e15',
      '000000000009e15',
      '0x00000000000ff',
      '00000000001.000',
      '1',
      ' 00000000000001',
    ])
      expect(parseBatchId(`${time}_000001_1_l_p.livekit.cloud`)).toBeUndefined();
    expect(parseBatchId('000000000000000_000001_1_l_p.livekit.cloud')?.timeMs).toBe(0);
    const older = batchId({ timeMs: 1_000, records: 1, kind: 'logs', host: '' }, 2);
    const newer = batchId({ timeMs: 2_000, records: 1, kind: 'logs', host: '' }, 1);
    expect([newer, older].sort()).toEqual([older, newer]);
  });

  test('memory storage evicts the oldest by bytes and by count; a split replaces in one step or not at all', () => {
    const storage = new MemoryStorage(10, 2);
    expect(storage.put('a', new Uint8Array(4))).toEqual([]);
    expect(storage.put('b', new Uint8Array(4))).toEqual([]);
    expect(storage.put('c', new Uint8Array(4))).toEqual(['a']); // bytes: 12 > 10
    expect(storage.put('d', new Uint8Array(1))).toEqual(['b']); // count: 3 > 2
    expect(storage.put('e', new Uint8Array(9))).toEqual(['c']); // a lone batch within the bound stays
    expect(storage.put('f', new Uint8Array(20))).toEqual(['d', 'e', 'f']); // one alone over the bytes goes too
    expect(storage.pending()).toEqual([]);
    const small = new MemoryStorage(10, 2);
    small.put('p', new Uint8Array(6));
    const parts = (a: number, b: number): Array<[string, Uint8Array]> => [
      ['p1', new Uint8Array(a)],
      ['p2', new Uint8Array(b)],
    ];
    expect(small.replace('p', parts(3, 3))).toBe(true);
    expect(small.pending()).toEqual(['p1', 'p2']);
    expect(small.replace('p1', parts(1, 1))).toBe(false); // count 3 > 2: nothing changes
    expect(small.pending()).toEqual(['p1', 'p2']);
  });

  test('a parseable body that is not a batch is corrupt', () => {
    const text = (value: string) => new TextEncoder().encode(value);
    expect(() => decodeBatch(text('{"not":"a batch"}'))).toThrow();
    expect(() => decodeBatch(text('[{"kind":"bogus","attributes":{}}]'))).toThrow();
    expect(() => decodeBatch(text('[1]'))).toThrow();
    expect(decodeBatch(encodeBatch([]))).toEqual([]);
  });
});

describe('OTLP encoding', () => {
  test('writes a request the protobuf wire format can carry, and reads partial success back', () => {
    const records: TelemetryRecord[] = [
      {
        kind: 'log',
        timeMs: 1_700_000_000_123,
        severity: 'warn',
        eventName: 'lk.ping',
        body: 'lk.ping',
        attributes: { 'lk.ping.seq': 1, flag: true, ratio: 0.5, name: 'x', skipped: undefined },
        traceId: '0123456789abcdef0123456789abcdef',
      },
      {
        kind: 'span',
        name: 'lk.connect',
        spanKind: 3,
        traceId: '0123456789abcdef0123456789abcdef',
        spanId: '0123456789abcdef',
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_001_000,
        status: 2,
        attributes: { 'lk.outcome': 'error' },
        events: [{ name: 'ws_open', timeMs: 1_700_000_000_500 }],
      },
    ];
    const bytes = encode(records, { 'service.name': 'livekit-client-js' });
    expect(bytes.byteLength).toBeGreaterThan(100);
    // ResourceLogs(1) → ScopeLogs(2) → LogRecord(2) → event_name(12) is the last string of the first record
    expect(new TextDecoder().decode(bytes)).toContain('lk.ping');
    expect(new TextDecoder().decode(bytes)).toContain('ws_open');
    // ExportLogsServiceResponse { partial_success { rejected_log_records: 300 } }
    expect(rejectedRecords(Uint8Array.from([0x0a, 0x03, 0x08, 0xac, 0x02]))).toBe(300);
    expect(rejectedRecords(new Uint8Array(0))).toBe(0);
    // error_message (field 2) before rejected (field 1), and an unknown field ahead of partial_success
    const reordered = [0x1a, 0x01, 0x78, 0x0a, 0x07, 0x12, 0x02, 0x68, 0x69, 0x08, 0xac, 0x02];
    expect(rejectedRecords(Uint8Array.from(reordered))).toBe(300);
  });
});

describe('OTLP integers', () => {
  // protobuf int64: the 64-bit two's complement as a varint, ten bytes for any negative value
  const varint64 = (n: number) => {
    let v = BigInt.asUintN(64, BigInt(n));
    const out: number[] = [];
    while (v >= 0x80n) {
      out.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    out.push(Number(v));
    return out;
  };
  const hex = (bytes: ArrayLike<number>) =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

  test.each([-1, -2, -(2 ** 31), -(2 ** 40) - 3, -Number.MAX_SAFE_INTEGER, 0, 1, 2 ** 40 + 3])(
    'writes %d as int_value, never as a double',
    (value) => {
      const record: LogRecord = {
        kind: 'log',
        timeMs: 1,
        severity: 'info',
        body: 'b',
        attributes: { [semconv.ATTR_LK_RTC_PACKETS_LOST]: value },
        traceId: '0123456789abcdef0123456789abcdef',
      };
      // AnyValue { int_value (3): varint }, the value of the key-value pair
      const any = [0x18, ...varint64(value)];
      expect(hex(encode([record], {}))).toContain(hex([0x12, any.length, ...any]));
    },
  );
});

describe('device', () => {
  test('a connection without a type leaves the network cost unknown', () => {
    const connection = Object.assign(new EventTarget(), { type: undefined as string | undefined });
    Object.defineProperty(navigator, 'connection', { value: connection, configurable: true });
    const states: Array<{ networkType?: string; networkExpensive?: boolean }> = [];
    try {
      observeBrowser((state) => states.push(state))();
      connection.type = 'wifi';
      observeBrowser((state) => states.push(state))();
      connection.type = 'cellular';
      observeBrowser((state) => states.push(state))();
    } finally {
      delete (navigator as { connection?: unknown }).connection;
    }
    expect(states.map((s) => [s.networkType, s.networkExpensive])).toEqual([
      ['unknown', undefined], // desktop Chrome: no type, so no reading of the cost
      ['wifi', false],
      ['cell', true],
    ]);
  });
});

describe('stats mapping', () => {
  const asReport = (stats: object[]) =>
    new Map(stats.map((s) => [(s as { id: string }).id, s])) as unknown as RTCStatsReport;
  const outbound = new Map([['mst', { sid: 'TR', kind: 'video', direction: 'outbound' } as const]]);
  const inbound = new Map([['mst', { sid: 'TR', kind: 'audio', direction: 'inbound' } as const]]);

  test('layers are read apart and folded as the core does; RTT and gauges keep their precision', () => {
    const layer = (rid: string, bytesSent: number, cpu: number) => ({
      id: `o-${rid}`,
      type: 'outbound-rtp',
      trackIdentifier: 'mst',
      rid,
      bytesSent,
      qualityLimitationDurations: { cpu, bandwidth: 0, other: 0 },
    });
    const two = peerSamples(
      asReport([
        layer('h', 100, 1),
        layer('q', 50, 1),
        { id: 'ri', type: 'remote-inbound-rtp', localId: 'o-h', roundTripTime: 0.0425 },
      ]),
      outbound,
    ).get('TR')!;
    expect(Array.from(two.layers.keys())).toEqual(['h', 'q']);
    const folded = foldLayers(two.layers);
    expect(folded.counters['lk.rtc.bytes']).toBe(150); // summed across layers
    expect(folded.counters['lk.rtc.quality_limitation.cpu_ms']).toBe(1000); // per encoder: the maximum, not 2 s
    expect(folded.gauges['lk.rtc.rtt_ms.avg']).toBeCloseTo(42.5); // remote-inbound found by localId, unrounded
  });

  test('the pair RTT comes from the selected pair, else the nominated succeeded one; jitter is not rounded', () => {
    const stream = {
      id: 'in1',
      type: 'inbound-rtp',
      trackIdentifier: 'mst',
      bytesReceived: 9,
      jitter: 0.0123,
    };
    const pair = {
      id: 'cp1',
      type: 'candidate-pair',
      nominated: true,
      state: 'succeeded',
      currentRoundTripTime: 0.05,
    };
    const nominated = foldLayers(peerSamples(asReport([stream, pair]), inbound).get('TR')!.layers);
    expect(nominated.gauges['lk.rtc.rtt_ms.avg']).toBeCloseTo(50);
    expect(nominated.gauges['lk.rtc.jitter_ms.avg']).toBeCloseTo(12.3);
    const other = {
      id: 'cp2',
      type: 'candidate-pair',
      nominated: true,
      state: 'succeeded',
      currentRoundTripTime: 0.2,
    };
    const transport = { id: 't', type: 'transport', selectedCandidatePairId: 'cp2' };
    const selected = foldLayers(
      peerSamples(asReport([stream, pair, other, transport]), inbound).get('TR')!.layers,
    );
    expect(selected.gauges['lk.rtc.rtt_ms.avg']).toBeCloseTo(200);
  });
});

describe('pipeline', () => {
  let pipeline: Pipeline;

  beforeEach(() => {
    vi.useFakeTimers();
    pipeline = new Pipeline();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    offline();
    vi.useRealTimers();
  });

  test('a forced flush (background, page hide) stays within every hold', async () => {
    const calls = mockFetch([]);
    const scope = connectedScope(pipeline);
    scope.emit('custom.held');
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    pipeline.deviceState({ appState: 'background' }); // forces a flush
    await pipeline.flush(true);
    expect(calls).toHaveLength(0); // offline: a hard hold, also for a forced flush
    online.mockRestore();
    const joining = new TelemetryScope(pipeline);
    joining.connectStarted('wss://proj-b.livekit.cloud', granted({ jti: 'b' }));
    await pipeline.flush(true);
    expect(calls).toHaveLength(0); // an open connect: a soft hold, also for a forced flush
    vi.setSystemTime(Date.now() + 60_000);
    await pipeline.flush(true);
    expect(calls).toHaveLength(1); // the hold's 60 s cap lets one batch out
    expect(await textOf(calls[0])).toContain('custom.held');
  });

  test('a paused upload is asked again when the pause ends, not at the next tick', async () => {
    const calls = mockFetch([{ status: 503, headers: { 'Retry-After': '5' } }, { status: 200 }]);
    // A failed join whose token has 30 s left: the next tick would find it expired.
    const token = jwt({ exp: Math.floor(Date.now() / 1000) + 30, observability: { write: true } });
    const join = new TelemetryScope(pipeline);
    join.connectStarted(CLOUD, token);
    join.emit('custom.join');
    join.connectEnded('error', 'ConnectionError');
    await flushed(pipeline);
    expect(calls).toHaveLength(1); // 503: paused for 5 s
    const passing = () => (pipeline as unknown as { flushing?: Promise<void> }).flushing;
    vi.advanceTimersByTime(4_000);
    await passing(); // a pass that the connect asked for: the pause holds the batch
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(1_001); // the pause ends: a pass of its own, no flush asked for
    await passing();
    // the join's batches (its log, its connect span) go out under its own token, before it expires
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every((call) => call.headers.Authorization === `Bearer ${token}`)).toBe(true);
    expect(pipeline.stats().cached).toBe(0);
  });

  test('a pass that a hold stops keeps the pass at the end of a pause', async () => {
    const calls = mockFetch([{ status: 503, headers: { 'Retry-After': '5' } }]);
    // A failed join whose token has 30 s left: the next tick would find it expired.
    const token = jwt({ exp: Math.floor(Date.now() / 1000) + 30, observability: { write: true } });
    const join = new TelemetryScope(pipeline);
    join.connectStarted(CLOUD, token);
    join.emit('custom.join');
    join.connectEnded('error', 'ConnectionError');
    await flushed(pipeline);
    expect(calls).toHaveLength(1); // 503: paused for 5 s
    // Another Room connects: the pass asked for now meets its hold and stops before the project.
    const other = new TelemetryScope(pipeline);
    other.connectStarted('wss://proj-b.livekit.cloud', granted({ jti: 'b' }));
    vi.advanceTimersByTime(1);
    await settled(pipeline);
    expect(calls).toHaveLength(1);
    other.connectEnded('cancelled'); // the hold ends before the pause does
    // The pass that the release asked for ends before the clock moves: it finds the project
    // paused and asks for the pass at the end of the pause.
    vi.advanceTimersByTime(1);
    await settled(pipeline);
    await vi.advanceTimersByTimeAsync(5_000); // the pause ends, long before the next tick
    await settled(pipeline);
    const own = calls.filter((call) => call.headers.Authorization === `Bearer ${token}`);
    expect(own.length).toBeGreaterThan(1); // the join's batches, under its token, before it expires
  });

  /**
   * A 503 pauses the project for 5 s and `first` starts a soft hold before the pause ends: the pass
   * at the pause end meets it and starts the hold's clock. 60 s later `swap` runs just before the
   * pass that it asks for, and one more pass follows.
   */
  async function heldAfter(
    first: (scope: TelemetryScope) => void,
    swap: (scope: TelemetryScope) => void,
  ) {
    const calls = mockFetch([{ status: 503, headers: { 'Retry-After': '5' } }]);
    const scope = connectedScope(pipeline);
    scope.emit('custom.a');
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    first(scope);
    await vi.advanceTimersByTimeAsync(5_002); // the pause end's pass meets the hold
    expect(calls).toHaveLength(1);
    vi.setSystemTime(Date.now() + 60_001);
    swap(scope);
    vi.advanceTimersByTime(1); // the pass that `swap` asked for, if any
    await settled(pipeline);
    await pipeline.flush();
    return { sent: calls.length - 1, capped: pipeline.stats()['holds.capped'] ?? 0 };
  }

  test('back-to-back reconnects each get a fresh hold before retrying', async () => {
    const result = await heldAfter(
      (scope) => scope.reconnectAttempt('quick'),
      (scope) => {
        scope.reconnectEnded('ok');
        scope.reconnectAttempt('quick');
      },
    );
    expect(result).toEqual({ sent: 0, capped: 0 });
  });

  test.each([
    ['a connect', () => pipeline.hold(pipeline, true), () => pipeline.hold(pipeline, false)],
    [
      'Low Data Mode',
      () => pipeline.deviceState({ networkConstrained: true }),
      () => pipeline.deviceState({ networkConstrained: false }),
    ],
  ])('a soft hold after the end of %s starts its own 60 s', async (_, start, end) => {
    const next = {};
    const result = await heldAfter(start, () => {
      end(); // the last hold ends and asks for a pass
      pipeline.hold(next, true); // a new hold starts before that pass runs
    });
    expect(result).toEqual({ sent: 0, capped: 0 });
    pipeline.hold(next, false);
  });

  test('overlapping soft holds share one 60 s', async () => {
    const result = await heldAfter(
      () => pipeline.hold(pipeline, true),
      () => {
        pipeline.deviceState({ networkConstrained: true }); // Low Data Mode starts while the connect holds
        pipeline.hold(pipeline, false); // the connect ends, Low Data Mode still holds
      },
    );
    expect(result.sent).toBeGreaterThan(0); // the cap counts from the connect's start
    expect(result.capped).toBe(1);
  });

  /**
   * A Room whose token has 30 s left gets a 503 for 5 s. `block` stops uploads before the pause
   * ends and returns its release, called only after the pause end's pass met the block. The batch
   * then goes out under that token at once, with no flush asked for.
   */
  async function pastDeadline(block: (scope: TelemetryScope) => () => void) {
    const calls = mockFetch([{ status: 503, headers: { 'Retry-After': '5' } }]);
    const token = jwt({ exp: Math.floor(Date.now() / 1000) + 30, observability: { write: true } });
    const scope = connectedScope(pipeline, token);
    scope.emit('custom.a');
    await flushed(pipeline);
    expect(calls).toHaveLength(1); // 503: paused for 5 s
    const release = block(scope);
    await vi.advanceTimersByTimeAsync(10_000); // the pause ends while the block stays
    expect(calls).toHaveLength(1);
    release();
    const start = Date.now();
    vi.advanceTimersByTime(1); // the pass that the release asked for, no flush
    await settled(pipeline);
    expect(Date.now() - start).toBe(1); // long before the next tick and the token's expiry
    const after = calls.slice(1); // the batch, and what the block itself recorded
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((call) => call.headers.Authorization === `Bearer ${token}`)).toBe(true);
    expect((await Promise.all(after.map(textOf))).join()).toContain('custom.a');
    expect(vi.getTimerCount()).toBe(0); // nothing blocks and nothing waits: no pass spins
    pipeline.hold(scope, true);
    pipeline.hold(scope, false);
    expect(vi.getTimerCount()).toBe(0); // the pass went through: a later release asks nothing
  }

  test('the end of offline sends a batch whose pause ended while offline', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get');
    const stop = observeBrowser((state) => pipeline.deviceState(state));
    try {
      await pastDeadline(() => {
        online.mockReturnValue(false);
        window.dispatchEvent(new Event('offline'));
        return () => {
          pipeline.hold(online, true);
          pipeline.hold(online, false);
          expect(vi.getTimerCount()).toBe(0); // a hold ends, but offline still blocks: no pass
          online.mockReturnValue(true);
          window.dispatchEvent(new Event('online'));
        };
      });
    } finally {
      online.mockRestore();
      stop();
    }
  });

  test('the end of a reconnect sends a batch whose pause ended during it', async () => {
    await pastDeadline((scope) => {
      scope.reconnectAttempt('quick', ReconnectReason.RR_SIGNAL_DISCONNECTED);
      return () => scope.reconnectEnded('ok');
    });
  });

  test('the opt-out releases the holds of a stopped pass and leaves no pass behind', async () => {
    const calls = mockFetch([]);
    const scope = connectedScope(pipeline);
    scope.reconnectAttempt('quick', ReconnectReason.RR_SIGNAL_DISCONNECTED);
    scope.emit('custom.a');
    await pipeline.flush(); // the reconnect stops the pass
    pipeline.disable(); // its purge ends the reconnect span, the last hold
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(0);
  });

  test('the opt-out during a held pass leaves no pass behind for a pause', async () => {
    const calls = mockFetch([{ status: 503, headers: { 'Retry-After': '5' } }]);
    connectedScope(pipeline).emit('custom.a');
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    pipeline.hold({}, true);
    vi.advanceTimersByTime(1); // the pass that the token asked for meets the hold
    pipeline.disable(); // before that pass asks the paused project again
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0); // no pass is left behind for the pause
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
  });

  test('the opt-out cancels the pass that waits for a pause to end', async () => {
    const calls = mockFetch([{ status: 503, headers: { 'Retry-After': '5' } }]);
    connectedScope(pipeline).emit('custom.a');
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    pipeline.disable();
    expect(vi.getTimerCount()).toBe(0); // no wake-up is left behind
    vi.advanceTimersByTime(5_001);
    expect(calls).toHaveLength(1);
  });

  test('events and plain log lines have a flood guard each: a burst of one never silences the other', () => {
    const scope = connectedScope(pipeline);
    const dropped = () => pipeline.stats()['dropped.rate_limited'] ?? 0;
    for (let i = 0; i < 301; i += 1) scope.emit('custom.burst');
    expect(dropped()).toBe(1);
    scope.log('error', 'negotiation failed', 'livekit-room');
    expect(dropped()).toBe(1); // the warning goes through the event burst
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1); // the next window
    for (let i = 0; i < 301; i += 1) scope.log('warn', 'loop', 'livekit-room');
    expect(dropped()).toBe(2);
    scope.emit('custom.after-loop');
    expect(dropped()).toBe(2); // and an event goes through the warning loop
  });

  test('a cached batch whose id has no valid time is discarded, never kept forever', async () => {
    // A project with no token: a batch of a valid id would wait here until it expires.
    const corrupt = 'garbage_000001_1_l_proj-none.livekit.cloud';
    pipeline.storage.put(corrupt, encodeBatch([]));
    await pipeline.flush();
    expect(pipeline.storage.pending()).not.toContain(corrupt);
  });

  test('sends a Room’s records to its project with its token, and nothing without the grant', async () => {
    const calls = mockFetch([{ status: 200 }, { status: 200 }]);
    const scope = connectedScope(pipeline);
    scope.emit('custom.one');
    scope.start('lk.publish').end('ok');
    const ungranted = connectedScope(pipeline, jwt({ exp: future }), 'wss://other.livekit.cloud');
    ungranted.emit('custom.never');
    await flushed(pipeline);
    // Both routes name the client as the signal connection does (`sdk` and `version`).
    expect(calls.map((c) => c.url).sort()).toEqual([
      `https://proj-abc.livekit.cloud/observability/client/logs/otlp/v0?sdk=js&version=${version}`,
      `https://proj-abc.livekit.cloud/observability/client/traces/otlp/v0?sdk=js&version=${version}`,
    ]);
    // A host SDK that names itself to the server is named the same way to the ingest.
    setWrapperSdkInfo({ sdk: 'REACT_NATIVE', version: '9.8.7' });
    try {
      for (const kind of ['logs', 'traces'] as const) {
        expect(new URL(ingestUrl('proj-abc.livekit.cloud', kind)).search).toBe(
          '?sdk=reactnative&version=9.8.7',
        );
      }
    } finally {
      setWrapperSdkInfo(undefined);
    }
    expect(calls[0].headers.Authorization).toBe(`Bearer ${granted()}`);
    expect(calls[0].headers.Priority).toBe('u=7');
    expect(pipeline.stats()).toMatchObject({ 'uploads.sent': 2, cached: 0, queued: 0 });
  });

  test('a Room collects under a grant of its own only: another Room’s grant on the project never opts it in, its own later grant does', async () => {
    const calls = mockFetch([]);
    const first = connectedScope(pipeline);
    const other = connectedScope(pipeline, jwt({ exp: future })); // same project, no grant
    other.emit('custom.borrowed');
    other.start('lk.publish').end('ok');
    first.emit('custom.own');
    await flushed(pipeline);
    expect(other.collects).toBe(false);
    expect(calls).toHaveLength(1);
    expect(await textOf(calls[0])).toContain('custom.own');
    expect(await textOf(calls[0])).not.toContain('custom.borrowed');
    expect(pipeline.stats()['policy.no_ingest']).toBe(1); // the event; the span was never opened
    // A refresh that drops the grant withdraws nothing; a grant of the Room's own opts it in.
    first.refreshToken(jwt({ exp: future }));
    expect(first.collects).toBe(true);
    other.refreshToken(granted({ jti: 'own' }));
    other.emit('custom.granted');
    await flushed(pipeline);
    expect(await textOf(calls[1])).toContain('custom.granted');
    // The next connect starts over: an earlier connection's grant does not carry.
    other.connectStarted(CLOUD, jwt({ exp: future }));
    expect(other.collects).toBe(false);
  });

  test('an app attribute never sets a key the SDK owns', async () => {
    const calls = mockFetch([]);
    const scope = connectedScope(pipeline);
    for (const key of [
      'otel.event.name',
      'lk.room_id',
      'code.function.name',
      'session.id',
      'error.type',
      'network.connection.type',
    ]) {
      scope.emitCustom('spoof', { [key]: 'lk.room.disconnected' });
      scope.setAttribute(key, 'lk.room.disconnected');
    }
    scope.emitCustom('fine', { 'app.call_id': 'c1' });
    await flushed(pipeline);
    expect(pipeline.stats()['dropped.invalid']).toBe(12);
    const text = await textOf(calls[0]);
    expect(text).toContain('custom.fine');
    expect(text).not.toContain('spoof');
    expect(text).not.toContain('lk.room.disconnected');
  });

  test('every lk.* name and enum value on the wire is one the protocol registry defines', async () => {
    const registry = new Set<unknown>(
      Object.values(semconv).flatMap((value) =>
        typeof value === 'string' ? [value] : Object.values(value),
      ),
    );
    const records: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => records.push(...batch);
    mockFetch([{ status: 503 }]); // one failed upload, so the self-report has something to say
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    for (const step of ['ws_open', 'signal', 'pc_created', 'join_recv', 'pc_connected']) {
      scope.connectStep(step);
    }
    scope.setRoom({ sid: 'RM_1', name: 'room', participantSid: 'PA_1', participantIdentity: 'me' });
    scope.connectStep('room_connected');
    scope.connectEnded('ok');
    scope.reconnectAttempt('quick', ReconnectReason.RR_SIGNAL_DISCONNECTED);
    scope.reconnectAttempt('full', ReconnectReason.RR_SIGNAL_DISCONNECTED);
    scope.reconnectEnded('ok');
    scope.start('lk.publish').fail(new Error('no'));
    scope.subscribed({ sid: 'TR_in', kind: 'video', source: 'SOURCE_CAMERA', remoteIdentity: 'x' });
    scope.log('warn', 'a line', 'livekit-room');
    for (const name of ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'Other']) {
      scope.captureFailed(new DOMException('x', name), 'screen_share');
    }
    const tracks = new Map<
      string,
      { sid: string; kind: 'video'; direction: 'inbound' | 'outbound' }
    >([
      ['in', { sid: 'TR_in', kind: 'video', direction: 'inbound' }],
      ['out', { sid: 'TR_out', kind: 'video', direction: 'outbound' }],
    ]);
    const report = new Map<string, object>([
      ['codec', { id: 'codec', type: 'codec', mimeType: 'video/VP8' }],
      [
        'i',
        {
          id: 'i',
          type: 'inbound-rtp',
          trackIdentifier: 'in',
          codecId: 'codec',
          bytesReceived: 9,
          packetsReceived: 1,
          packetsLost: 0,
          freezeCount: 0,
          totalFreezesDuration: 0,
          pauseCount: 0,
          totalPausesDuration: 0,
          concealedSamples: 0,
          concealmentEvents: 0,
          silentConcealedSamples: 0,
          interruptionCount: 0,
          totalInterruptionDuration: 0,
          jitterBufferDelay: 0,
          jitterBufferEmittedCount: 0,
          jitter: 0.01,
          framesPerSecond: 30,
          audioLevel: 0.5,
        },
      ],
      [
        'o',
        {
          id: 'o',
          type: 'outbound-rtp',
          trackIdentifier: 'out',
          bytesSent: 9,
          packetsSent: 1,
          framesPerSecond: 30,
          qualityLimitationDurations: { cpu: 0, bandwidth: 0, other: 0 },
        },
      ],
      ['ri', { id: 'ri', type: 'remote-inbound-rtp', localId: 'o', roundTripTime: 0.04 }],
    ]) as unknown as RTCStatsReport;
    scope.recordPeerStats(report, tracks);
    pipeline.deviceState({
      appState: 'background',
      thermal: 'serious',
      lowPower: true,
      memory: 'warning',
      networkType: 'cell',
      networkExpensive: true,
      networkConstrained: false,
    });
    for (const key of ['cache.read_errors', 'cache.list_errors', 'cache.delete_errors']) {
      pipeline.count(key);
    }
    for (const key of ['holds.capped', 'uploads.timeouts', 'uploads.unauthorized']) {
      pipeline.count(key);
    }
    for (const key of ['cache_error', 'cache_full', 'corrupt', 'expired', 'invalid', 'oversized']) {
      pipeline.count(`dropped.${key}`);
    }
    for (const key of ['queue_full', 'rate_limited', 'rejected', 'unattributed']) {
      pipeline.count(`dropped.${key}`);
    }
    await pipeline.flush();
    scope.disconnected(undefined, true);
    scope.connectStarted(CLOUD, granted());
    scope.disconnected(DisconnectReason.CLIENT_INITIATED);
    await pipeline.flush();

    const names = new Set<string>();
    const values = new Map<string, unknown>();
    // Each enum attribute against its own enum: a value of another enum does not pass.
    const enums: Record<string, object> = {
      [semconv.ATTR_LK_TRACK_SOURCE]: semconv.LkTrackSource,
      [semconv.ATTR_LK_DISCONNECT_REASON]: semconv.LkDisconnectReason,
      [semconv.ATTR_LK_RECONNECT_REASON]: semconv.LkReconnectReason,
      [semconv.ATTR_LK_RECONNECT_MODE]: semconv.LkReconnectMode,
      [semconv.ATTR_LK_OUTCOME]: semconv.LkOutcome,
      [semconv.ATTR_LK_TRACK_KIND]: semconv.LkTrackKind,
      [semconv.ATTR_LK_TRACK_DIRECTION]: semconv.LkTrackDirection,
      [semconv.ATTR_LK_LOG_SOURCE]: semconv.LkLogSource,
      [semconv.ATTR_LK_DEVICE_APP_STATE]: semconv.LkDeviceAppState,
      [semconv.ATTR_LK_DEVICE_THERMAL_STATE]: semconv.LkDeviceThermalState,
      [semconv.ATTR_LK_DEVICE_MEMORY_PRESSURE]: semconv.LkDeviceMemoryPressure,
      [semconv.ATTR_LK_DEVICE_CAPTURE_DEVICE]: semconv.LkDeviceCaptureDevice,
      [semconv.ATTR_LK_DEVICE_CAPTURE_REASON]: semconv.LkDeviceCaptureReason,
    };
    const seen = new Set<string>();
    for (const record of records) {
      names.add(record.kind === 'span' ? record.name : (record.eventName ?? 'lk.ping'));
      if (record.kind === 'span') {
        // `attempt <n> <mode>` is a pattern, not a registry name (SPEC)
        for (const event of record.events)
          if (!event.name.startsWith('attempt ')) names.add(event.name);
      }
      for (const [key, value] of Object.entries(record.attributes)) {
        if (value === undefined) continue;
        if (key.startsWith('lk.')) names.add(key);
        if (key in enums) {
          seen.add(key);
          if (!Object.values(enums[key]).includes(value))
            values.set(`${key}=${String(value)}`, value);
        }
      }
    }
    expect(Array.from(names).filter((name) => !registry.has(name))).toEqual([]);
    expect(Array.from(values.keys())).toEqual([]); // every value is one of its own enum
    expect(Object.keys(enums).filter((key) => !seen.has(key))).toEqual([]); // and each was on the wire
    // the renamed keys, pinned: a consumer filters on these
    for (const key of ['lk.room_id', 'lk.participant_id', 'lk.track_id', 'lk.track_source']) {
      expect(names.has(key), key).toBe(true);
    }
    expect(names.has('lk.pii.room_name') && names.has('lk.pii.participant_identity')).toBe(true);
    const reasons = records.map((r) => r.attributes['lk.disconnect_reason']);
    expect(reasons).toEqual(expect.arrayContaining(['RECONNECT_FAILED', 'CLIENT_INITIATED']));
    expect(names.size).toBeGreaterThan(70);
  });

  test('a non-Cloud server collects nothing; the collector override sends everything there', async () => {
    const calls = mockFetch([]);
    connectedScope(pipeline, granted(), 'ws://localhost:7880').emit('custom.local');
    await flushed(pipeline);
    expect(calls).toHaveLength(0);
    pipeline.endpoint = 'http://127.0.0.1:4318/';
    connectedScope(pipeline, 'no-token', 'ws://localhost:7880').emit('custom.local');
    await flushed(pipeline);
    expect(calls[0].url).toBe('http://127.0.0.1:4318/v1/logs');
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  test('a refreshed token replaces the one in use; an expired or refused one holds the batch', async () => {
    const calls = mockFetch([{ status: 401, body: 'invalid token' }, { status: 200 }]);
    const scope = connectedScope(pipeline);
    scope.emit('custom.one');
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    expect(pipeline.stats()).toMatchObject({ 'uploads.unauthorized': 1, cached: 1 });
    await flushed(pipeline);
    expect(calls).toHaveLength(1); // the refused token is never sent again
    scope.refreshToken(jwt({ exp: 1, observability: { write: true } }));
    await flushed(pipeline);
    expect(calls).toHaveLength(1); // an expired one is not sent either
    const fresh = granted({ jti: 'fresh' });
    scope.refreshToken(fresh);
    await flushed(pipeline);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.Authorization).toBe(`Bearer ${fresh}`);
  });

  test('each answer in the table has its consequence', async () => {
    const calls = mockFetch([
      { status: 429, headers: { 'Retry-After': '30' } },
      { status: 503 },
      { status: 400 },
      // ExportLogsServiceResponse { partial_success { rejected_log_records: 1 } }
      { status: 200, body: Uint8Array.from([0x0a, 0x02, 0x08, 0x01]) },
    ]);
    const scope = connectedScope(pipeline);
    scope.emit('custom.a');
    await flushed(pipeline); // 429: kept, paused 30 s
    expect(pipeline.stats()).toMatchObject({ 'uploads.failed': 1, cached: 1 });
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(30_001);
    await flushed(pipeline); // 503 without a delay: kept, local backoff
    expect(calls).toHaveLength(2);
    expect(pipeline.stats()).toMatchObject({ 'uploads.failed': 2, cached: 1 });
    vi.advanceTimersByTime(1_001); // the backoff ends within 1 s, and its own wake-up sends
    await flushed(pipeline); // 400: dropped and counted
    expect(pipeline.stats()).toMatchObject({ 'dropped.rejected': 1, cached: 0 });
    scope.emit('custom.b');
    scope.emit('custom.c');
    await flushed(pipeline); // 2xx with partial success: removed, the rejected record counted
    expect(pipeline.stats()).toMatchObject({ 'uploads.sent': 1, 'dropped.rejected': 2, cached: 0 });
  });

  test('404 silences the project until its next token; the owner’s opt-out silences it for good', async () => {
    const calls = mockFetch([
      { status: 404 },
      { status: 200 },
      { status: 403, body: 'project data recording is disabled by owner' },
    ]);
    const scope = connectedScope(pipeline);
    scope.emit('custom.a');
    scope.emit('custom.b');
    await flushed(pipeline);
    expect(pipeline.stats().cached).toBe(0); // purged with the project
    scope.emit('custom.c');
    await flushed(pipeline);
    expect(calls).toHaveLength(1); // silent
    scope.refreshToken(granted({ jti: 'next' }));
    await flushed(pipeline);
    expect(calls).toHaveLength(2); // the next token revives it
    scope.emit('custom.d');
    await flushed(pipeline);
    scope.refreshToken(granted({ jti: 'another' }));
    scope.emit('custom.e');
    await flushed(pipeline);
    expect(calls).toHaveLength(3);
    expect(pipeline.stats().cached).toBe(0);
  });

  test('413 splits the batch down to the record, and a lone oversized record is dropped', async () => {
    const calls = mockFetch([{ status: 413 }, { status: 200 }, { status: 413 }]);
    const scope = connectedScope(pipeline);
    for (const name of ['a', 'b', 'c']) scope.emit(`custom.${name}`);
    await flushed(pipeline);
    // [a b c] → 413 → [a b] accepted, [c] → 413 → a lone record is oversized
    expect(calls).toHaveLength(3);
    expect(pipeline.stats()).toMatchObject({
      'uploads.sent': 1,
      'dropped.oversized': 1,
      cached: 0,
    });
  });

  /** A one-slot store that throws on its n-th write: the disk is full and then refuses. */
  function flakyStore(throwOnPut: number, slots = 1) {
    const storage = new MemoryStorage(1 << 20, slots);
    let puts = 0;
    const put = storage.put.bind(storage);
    storage.put = (id, body) => {
      puts += 1;
      if (puts === throwOnPut) throw new Error('disk full');
      return put(id, body);
    };
    return storage;
  }

  test('a 413 split takes the parent’s place in one step, or leaves the parent whole: nothing evicted in between', async () => {
    const calls = mockFetch([{ status: 413 }, { status: 413 }, { status: 200 }, { status: 200 }]);
    // one slot: the halves cannot fit, the parent stays whole and waits for the backoff
    pipeline.storage = new MemoryStorage(1 << 20, 1);
    const scope = connectedScope(pipeline);
    for (const name of ['a', 'b']) scope.emit(`custom.${name}`);
    await pipeline.flush();
    expect(calls).toHaveLength(1);
    expect(pipeline.storage.pending()).toHaveLength(1);
    expect(parseBatchId(pipeline.storage.pending()[0])?.records).toBe(2);
    expect(Object.keys(pipeline.stats()).filter((k) => k.startsWith('dropped.'))).toEqual([]);
    expect(pipeline.stats()['uploads.failed']).toBe(1);
    // two slots: both halves replace the parent and ship
    const two = new Pipeline();
    two.storage = new MemoryStorage(1 << 20, 2);
    const other = connectedScope(two);
    for (const name of ['c', 'd']) other.emit(`custom.${name}`);
    await flushed(two);
    expect(two.stats()).toMatchObject({ 'uploads.sent': 2, cached: 0 });
    expect(Object.keys(two.stats()).filter((k) => k.startsWith('dropped.'))).toEqual([]);
  });

  test('a host store without `replace` never splits: a batch the collector finds too large is dropped and counted, never retried', async () => {
    const bare = (slots: number): TelemetryStorage => {
      const memory = new MemoryStorage(1 << 20, slots);
      return {
        put: (id, body) => memory.put(id, body),
        pending: () => memory.pending(),
        read: (id) => memory.read(id),
        remove: (id) => memory.remove(id),
        clear: () => memory.clear(),
      };
    };
    const calls = mockFetch([{ status: 413 }]);
    const one = new Pipeline();
    one.storage = bare(2);
    const scope = connectedScope(one);
    for (const name of ['a', 'b']) scope.emit(`custom.${name}`);
    await flushed(one);
    vi.advanceTimersByTime(10 * 60_000);
    await flushed(one);
    expect(calls).toHaveLength(1); // the same body is not sent for the same answer
    expect(one.storage.pending()).toHaveLength(0);
    expect(one.stats()['dropped.oversized']).toBe(2);
  });

  test('a store that has no room for the halves keeps the parent whole and waits for the backoff', async () => {
    mockFetch([{ status: 413 }]);
    const one = new Pipeline();
    one.storage = new MemoryStorage(1 << 20, 1); // one slot: two halves never fit
    const scope = connectedScope(one);
    for (const name of ['a', 'b']) scope.emit(`custom.${name}`);
    await one.flush();
    expect(one.storage.pending()).toHaveLength(1);
    expect(parseBatchId(one.storage.pending()[0])?.records).toBe(2);
    expect(Object.keys(one.stats()).filter((k) => k.startsWith('dropped.'))).toEqual([]);
    expect(one.stats()['uploads.failed']).toBe(1);
  });

  test('an opt-out whose store cannot clear deletes batch by batch and says locally what stayed', async () => {
    mockFetch([{ status: 503 }]);
    const store = new MemoryStorage(1 << 20, 10);
    store.clear = () => {
      throw new Error('locked');
    };
    pipeline.storage = store;
    connectedScope(pipeline).emit('custom.cached');
    await pipeline.flush(); // 503: the batch stays in the store
    expect(store.pending()).toHaveLength(1);
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    pipeline.disable();
    expect(store.pending()).toHaveLength(0);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('opt-out'), { left: 0 });
    warned.mockRestore();
  });

  test('a batch the store will not delete is never sent again', async () => {
    const calls = mockFetch([{ status: 200 }, { status: 200 }]);
    const store = new MemoryStorage(1 << 20, 10);
    let refuse = true;
    const remove = store.remove.bind(store);
    store.remove = (id) => {
      if (refuse) throw new Error('locked');
      remove(id);
    };
    pipeline.storage = store;
    const scope = connectedScope(pipeline);
    scope.emit('custom.once');
    await pipeline.flush(); // taken by the collector, deletion refused
    expect(calls).toHaveLength(1);
    expect(pipeline.stats()).toMatchObject({
      'uploads.sent': 1,
      'cache.delete_errors': 1,
      cached: 1,
    });
    await pipeline.flush(); // still there, never re-sent
    expect(calls).toHaveLength(1);
    refuse = false;
    await pipeline.flush();
    expect(calls).toHaveLength(1);
    expect(pipeline.stats().cached).toBe(0);
  });

  test('a batch the store cannot read right now is kept for the next pass, never deleted', async () => {
    const calls = mockFetch([{ status: 200 }]);
    const store = new MemoryStorage(1 << 20, 10);
    let locked = true;
    const read = store.read.bind(store);
    store.read = (id) => {
      if (locked) throw new Error('file locked');
      return read(id);
    };
    pipeline.storage = store;
    const scope = connectedScope(pipeline);
    scope.emit('custom.kept');
    await pipeline.flush();
    expect(calls).toHaveLength(0);
    expect(pipeline.stats()).toMatchObject({ 'cache.read_errors': 1, cached: 1 });
    locked = false;
    await pipeline.flush();
    expect(calls).toHaveLength(1);
    expect(pipeline.stats()).toMatchObject({ 'uploads.sent': 1, cached: 0 });
    expect(Object.keys(pipeline.stats()).filter((k) => k.startsWith('dropped.'))).toEqual([]);
  });

  test('a split with no fallback left keeps the parent whole, every record exactly once', async () => {
    mockFetch([{ status: 413 }]);
    const storage = flakyStore(3);
    pipeline.storage = storage;
    (pipeline as unknown as { cache: TelemetryStorage }).cache = storage; // the raw store, no fallback
    const scope = connectedScope(pipeline);
    for (const name of ['a', 'b']) scope.emit(`custom.${name}`);
    await pipeline.flush(); // one pass: the 413, the first half evicts the parent, the second half fails
    expect(storage.pending()).toHaveLength(1);
    expect(parseBatchId(storage.pending()[0])?.records).toBe(2); // the parent, re-stored
    expect(Object.keys(pipeline.stats()).filter((k) => k.startsWith('dropped.'))).toEqual([]);
  });

  test('a store the disk refuses is kept in memory, counted as a write error, and still uploaded', async () => {
    const calls = mockFetch([{ status: 200 }]);
    const refusing = new MemoryStorage(1 << 20, 10);
    refusing.put = () => {
      throw new Error('disk gone');
    };
    pipeline.storage = refusing;
    const scope = connectedScope(pipeline);
    scope.emit('custom.kept');
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    expect(pipeline.stats()).toMatchObject({
      'uploads.sent': 1,
      'cache.write_errors': 1,
      cached: 0,
    });
    expect(Object.keys(pipeline.stats()).filter((k) => k.startsWith('dropped.'))).toEqual([]);
  });

  test('under the collector override nothing waits for a join answer: a span from before connect goes out', async () => {
    const calls = mockFetch([]);
    pipeline.endpoint = 'http://collector.test';
    const scope = new TelemetryScope(pipeline);
    const early = scope.start('lk.publish'); // the app publishes before it connects
    scope.connectStarted(CLOUD, granted());
    early.end('ok'); // the server did not answer the join yet
    await pastHold(pipeline);
    expect((await Promise.all(calls.map(textOf))).join()).toContain('lk.publish');
    pipeline.endpoint = undefined;
  });

  test('the collector override and Cloud never mix: no bearer, no cached Cloud batch, and nothing of the override goes to Cloud', async () => {
    const calls = mockFetch([{ status: 503, headers: { 'Retry-After': '60' } }]);
    const scope = connectedScope(pipeline);
    scope.emit('custom.cloud');
    await pipeline.flush(); // 503: the batch stays cached, the project's token is known
    expect(calls[0].headers.Authorization).toBeDefined();
    pipeline.endpoint = 'http://collector.test';
    connectedScope(pipeline).emit('custom.local');
    await flushed(pipeline);
    const toCollector = calls.slice(1);
    expect(toCollector).toHaveLength(1);
    expect(toCollector[0].url).toMatch(/^http:\/\/collector\.test\/v1\//);
    expect(toCollector[0].headers.Authorization).toBeUndefined();
    expect(await textOf(toCollector[0])).toContain('custom.local');
    expect(await textOf(toCollector[0])).not.toContain('custom.cloud'); // the Cloud batch waits
    expect(pipeline.stats().cached).toBe(1);
    // and back: what was captured for the override is never sent to a Cloud project
    connectedScope(pipeline).emit('custom.local-2'); // captured for the override, not sent yet
    pipeline.endpoint = undefined;
    vi.advanceTimersByTime(61_000); // past the project's pause
    await flushed(pipeline);
    const toCloud = calls.slice(2);
    expect(toCloud.every((call) => call.url.startsWith('https://proj-abc.livekit.cloud/'))).toBe(
      true,
    );
    expect((await Promise.all(toCloud.map(textOf))).join()).not.toContain('custom.local');
  });

  test('a refused token is never sent again before it expires, one without exp never in the process, all gone at opt-out', async () => {
    const calls = mockFetch(Array.from({ length: 60 }, () => ({ status: 401 })));
    const scope = connectedScope(pipeline);
    scope.inCall = false; // no per-interval budget: every pass sends until the token is refused
    const refresh = (token: string) => pipeline.setServer(CLOUD, token, scope);
    const peek = () => (pipeline as unknown as { projects: Map<string, unknown> }).projects;
    const tokens = Array.from({ length: 40 }, (_, i) => granted({ jti: String(i) }));
    for (const token of tokens) {
      refresh(token);
      scope.emit('custom.x');
      await pipeline.flush();
    }
    const { refusedTokens: refused } = pipeline as unknown as {
      refusedTokens: Map<string, number>;
    };
    expect(refused.size).toBe(40); // nothing forgotten to make room
    const sent = calls.length;
    refresh(tokens[0]);
    scope.emit('custom.again');
    await pipeline.flush();
    expect(calls).toHaveLength(sent); // the first refused token never goes out again
    const forever = jwt({ observability: { write: true }, jti: 'forever' }); // no exp
    refresh(forever);
    scope.emit('custom.f');
    await pipeline.flush();
    expect(calls).toHaveLength(sent + 1);
    vi.setSystemTime(Date.now() + 365 * 24 * 3600 * 1000);
    refresh(forever);
    scope.emit('custom.g');
    await pipeline.flush();
    expect(calls).toHaveLength(sent + 1); // still refused a year later
    expect(refused.size).toBe(1); // the expired ones are reaped, the one without exp stays
    pipeline.disable();
    expect(peek().size).toBe(0);
    expect(refused.size).toBe(0);
  });

  test('a hold or a 5xx keeps caching; the self-report carries deltas and the opt-out purges', async () => {
    const calls = mockFetch([{ status: 502 }, { status: 200 }, { status: 200 }]);
    const scope = connectedScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    scope.connectStep('join_recv'); // the server took the token: the join's records are cached
    scope.emit('custom.held');
    await flushed(pipeline);
    expect(calls).toHaveLength(0); // held while `lk.connect` is open …
    expect(pipeline.stats().cached).toBe(1); // … but cached, write-ahead
    scope.connectEnded('ok');
    await flushed(pipeline);
    expect(calls).toHaveLength(1); // 502: failed, kept
    vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
    await flushed(pipeline);
    expect(calls).toHaveLength(3); // the backoff is over: the logs batch and the span batch go out
    let report: TelemetryRecord | undefined;
    pipeline.onBatch = (records) => {
      report ??= records.find((r) => r.kind === 'log' && r.eventName === 'lk.telemetry.report');
    };
    await pipeline.flush(true); // the session summary: a batch of its own only at a forced flush
    expect(calls).toHaveLength(4);
    expect(report?.attributes).toMatchObject({
      'lk.telemetry.uploads.failed': 1,
      'lk.telemetry.uploads.sent': 2,
      'lk.telemetry.cache.batches': 0,
    });
    scope.emit('custom.after');
    pipeline.disable();
    await flushed(pipeline);
    expect(pipeline.disabled).toBe(true);
    expect(pipeline.stats()).toMatchObject({ cached: 0, queued: 0 });
    expect(calls).toHaveLength(4);
  });

  test('a stalled request is abandoned after the export timeout and the batch kept', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_, reject) => {
            if (init.signal?.aborted) reject(new Error('aborted'));
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    const scope = connectedScope(pipeline);
    scope.emit('custom.slow');
    const flush = pipeline.flush();
    await vi.advanceTimersByTimeAsync(10_001);
    await flush;
    expect(pipeline.stats()).toMatchObject({
      'uploads.timeouts': 1,
      'uploads.failed': 1,
      cached: 1,
    });
  });

  test('custom events and attributes are validated, never truncated', async () => {
    const records: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => records.push(...batch);
    const scope = connectedScope(pipeline);
    scope.setAttribute('app.call_id', 'c-1');
    scope.setAttribute('lk.room_id', 'spoof');
    scope.setAttribute('session.id', 'spoof');
    scope.setAttribute('long', 'x'.repeat(1025));
    scope.emitCustom('checkout', { step: 'pay' });
    scope.emitCustom('', {});
    scope.emitCustom('bad', { 'lk.secret': 'x' });
    scope.setAttribute('app.call_id', null);
    scope.emitCustom('after');
    await pipeline.flush();
    const events = records.map((r) => (r as { eventName?: string }).eventName ?? '');
    expect(events.filter((name) => name.startsWith('custom.'))).toEqual([
      'custom.checkout',
      'custom.after',
    ]);
    expect(events).toContain('lk.telemetry.report'); // rides in the same batch, never its own
    expect(records[0].attributes['app.call_id']).toBe('c-1');
    expect(records[0].attributes['lk.room_id']).toBeUndefined();
    expect(records[1].attributes['app.call_id']).toBeUndefined();
    expect(pipeline.stats()['dropped.invalid']).toBe(5);
  });

  test('a failing scope never throws into the caller', () => {
    const scope = guarded(new TelemetryScope(pipeline));
    vi.spyOn(pipeline, 'record').mockImplementation(() => {
      throw new Error('telemetry is broken');
    });
    expect(() => {
      scope.connectStarted(CLOUD, granted());
      scope.emit('custom.x');
      scope.start('lk.publish').end('ok');
      scope.subscribeStarted({ sid: 'TR_1', kind: 'audio' });
      scope.disconnected();
    }).not.toThrow();
  });

  test('a room’s warnings reach the capture whatever the console level; a logger without a room context never does', () => {
    const captured: unknown[][] = [];
    setLogCapture((level, msg, context, name, owner) =>
      captured.push([level, msg, context, name, owner]),
    );
    const bare = getLogger('livekit-telemetry-test'); // what the public `getLogger()` hands out
    bare.setLevel('silent');
    const owned = getLogger('livekit-telemetry-test', () => ({
      room: 'r',
      [LOG_OWNER]: 'owner-1',
    }));
    owned.warn(`token ${granted()} leaked`);
    owned.error('boom', { a: 1 });
    owned.info('quiet');
    owned.debug('telemetry: dropped a failing call');
    bare.warn('pkg warning', { a: 1 });
    bare.error('pkg error');
    setLogCapture(undefined);
    owned.warn('after');
    expect(captured).toEqual([
      [
        LogLevel.warn,
        `token ${granted()} leaked`,
        { room: 'r' },
        'livekit-telemetry-test',
        'owner-1',
      ], // raw here; masked by the pipeline
      [LogLevel.error, 'boom', { room: 'r', a: 1 }, 'livekit-telemetry-test', 'owner-1'],
    ]);
  });

  test('tokens are masked in log bodies; a failed span exports its error type and no message', async () => {
    expect(mask(`Authorization: Bearer ${granted()} and bearer abc.def-ghi`)).toBe(
      'Authorization: Bearer <jwt> and bearer <token>',
    );
    expect(mask('failed: wss://user:pass@host/rtc?room=a&access_token=abc123&api_key=k1 (x)')).toBe(
      'failed: wss://<redacted>@host/rtc?room=a&access_token=<redacted>&api_key=<redacted> (x)',
    );
    const records: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => records.push(...batch);
    const wire = mockFetch([]);
    const scope = connectedScope(pipeline);
    scope.start('lk.publish').fail(new TypeError(`refused for alice: ${granted()}`));
    const named = Object.assign(new Error('x'), { name: `Bearer ${granted()} ${'é'.repeat(200)}` });
    scope.start('lk.publish').fail(named);
    await pipeline.flush();
    expect(records[0].attributes['error.type']).toBe('TypeError');
    expect(JSON.stringify(records[0])).not.toContain('alice'); // an exception's text stays local
    // The `name` of an ordinary error is text that anyone can put there: never exported.
    expect(records[1].attributes['error.type']).toBe('Error');
    expect(errorType('a thrown string about alice')).toBe('unknown');
    expect(errorType({ name: 'alice' })).toBe('unknown');
    // A known category is exported, whatever class carries it.
    expect(errorType(ConnectionError.cancelled('x'))).toBe('ConnectionError');
    expect(errorType(new DOMException('x', 'NotAllowedError'))).toBe('NotAllowedError');
    expect(errorType(new RangeError('x'))).toBe('RangeError');
    // A name with the shape of an identifier is still a caller's text, on every class: an
    // ordinary error, a subclass, an SDK error and a `DOMException` that someone built.
    class AliceSmithError extends Error {
      name = 'alice_smith';
    }
    const forged = [
      Object.assign(new Error('x'), { name: 'alice_smith' }),
      Object.assign(new RangeError('x'), { name: 'alice_smith' }),
      new AliceSmithError('x'),
      Object.assign(ConnectionError.cancelled('x'), { name: 'alice_smith' }),
      new DOMException('x', 'alice_smith'),
      new DOMException('x', 'text about alice'),
    ];
    // A name that answers differently each time it is read: the checked value is the sent value.
    const changing = (...answers: string[]) =>
      Object.defineProperty(new Error('x'), 'name', { get: () => answers.shift() ?? 'alice_last' });
    expect(errorType(changing('TypeError', 'alice_smith'))).toBe('TypeError');
    forged.push(changing('alice_smith', 'TypeError'), changing('Error', 'alice_smith'), changing());
    for (const error of forged) expect(errorType(error)).toBe('Error');
    forged.push(changing('TypeError', 'alice_smith'), changing('TypeError', 'TypeError', 'alice'));
    // A name that throws when it is read never reaches the caller of the span.
    const throwing = Object.defineProperty(new Error('x'), 'name', {
      get() {
        throw new Error('alice');
      },
    });
    expect(() => scope.start('lk.publish').fail(throwing)).not.toThrow();
    // … and on the wire: the request bytes of the failed spans never hold the name.
    for (const error of forged) scope.start('lk.publish').fail(error);
    await pipeline.flush(true);
    const sent = (await Promise.all(wire.map(textOf))).join();
    expect(sent).toContain('lk.publish');
    expect(sent).not.toContain('alice');
    // Every name that an SDK error class gives itself is a known category.
    const names = Array.from(
      readFileSync('src/room/errors.ts', 'utf8').matchAll(/\bname = '(\w+)'/g),
      (match) => match[1],
    );
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      expect(errorType(Object.assign(new Error('x'), { name }))).toBe(name);
    }
    // the SDK logger path, through the installed pipeline
    const installed = telemetry.pipeline;
    const seen: TelemetryRecord[] = [];
    installed.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const room = telemetry.scope(); // installs the pipeline (and the log capture)
    installed.endpoint = 'http://127.0.0.1:1';
    room.setServer('ws://localhost:7880', 'no-token');
    room.setRoom({ sid: 'RM', name: 'masked' });
    const ownLogger = getLogger('livekit-room', () => ({
      room: 'masked',
      [LOG_OWNER]: room.traceId,
    }));
    ownLogger.warn(`token ${granted()} leaked`);
    await installed.flush();
    const line = seen.find((r) => r.kind === 'log' && r.body?.startsWith('token '));
    expect(line?.body).toBe('token <jwt> leaked');
    expect(line?.attributes['lk.pii.room_name']).toBe('masked');
    // A message that is not text exports its type name only. A long message is cut to 1024 bytes.
    ownLogger.error(new RangeError('about bob'));
    ownLogger.warn(`long ${'ü'.repeat(2000)}`);
    // A logger that is not the SDK's (the public `getLogger()` makes those too) stays local.
    getLogger('my-app').error('from the app');
    await installed.flush();
    const bodies = seen.filter((r): r is LogRecord => r.kind === 'log').map((r) => r.body ?? '');
    expect(bodies).toContain('RangeError');
    expect(bodies.join()).not.toContain('bob');
    expect(bodies.join()).not.toContain('from the app');
    const long = bodies.find((body) => body.startsWith('long '))!;
    expect(new TextEncoder().encode(long).length).toBe(1023); // 5 + 509 two-byte characters
    room.disconnected();
    await installed.flush(); // nothing of this Room is left in flight for the next test
  });

  test('a Room reused for another project ships nothing of the first project there', async () => {
    vi.useRealTimers();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: Call[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const body = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
        calls.push({ url, headers: init.headers as Record<string, string>, body });
        if (calls.length === 1) await held;
        return new Response('', { status: 200 });
      }),
    );
    const tokenA = granted({ jti: 'a' });
    const tokenB = granted({ jti: 'b' });
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted('wss://proj-a.livekit.cloud', tokenA);
    scope.connectEnded('ok');
    scope.emit('custom.first');
    const inFlight = pipeline.flush(); // request 1 to proj-a, held on the wire
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    scope.emit('custom.captured_under_a');
    scope.disconnected(DisconnectReason.CLIENT_INITIATED); // its flush waits behind the request
    scope.connectStarted('wss://proj-b.livekit.cloud', tokenB);
    scope.connectEnded('ok');
    release();
    await inFlight;
    await flushed(pipeline);
    await flushed(pipeline);
    const toA = calls.filter((c) => c.url.startsWith('https://proj-a.livekit.cloud/'));
    const toB = calls.filter((c) => c.url.startsWith('https://proj-b.livekit.cloud/'));
    expect(toA.length).toBeGreaterThanOrEqual(2);
    expect(toB.length).toBeGreaterThanOrEqual(1);
    expect(toA.every((c) => c.headers.Authorization === `Bearer ${tokenA}`)).toBe(true);
    expect(toB.every((c) => c.headers.Authorization === `Bearer ${tokenB}`)).toBe(true);
    const textA = (await Promise.all(toA.map(textOf))).join('\n');
    const textB = (await Promise.all(toB.map(textOf))).join('\n');
    for (const name of ['custom.first', 'custom.captured_under_a', 'lk.room.disconnected']) {
      expect(textA, name).toContain(name);
      expect(textB, name).not.toContain(name);
    }
    expect(pipeline.stats().cached).toBe(0);
  });

  test('no getStats follows the opt-out, even mid-poll', async () => {
    vi.useRealTimers();
    const reads: string[] = [];
    const peer = (name: string) => ({
      getStats: () => {
        reads.push(name);
        return new Promise<RTCStatsReport>((resolve) =>
          setTimeout(() => resolve(new Map() as unknown as RTCStatsReport), 300),
        );
      },
    });
    const scope = connectedScope(pipeline);
    vi.spyOn(scope, 'statsPollIntervalMs').mockReturnValue(5);
    const poller = new StatsPoller(scope, pipeline, {
      peers: () => [peer('publisher'), peer('subscriber')],
      tracks: () => new Map(),
    });
    poller.start();
    await vi.waitFor(() => expect(reads).toEqual(['publisher']));
    pipeline.disable(); // lands while the first read is on the wire
    await sleep(500);
    expect(reads).toEqual(['publisher']);
  });

  test('a runtime without WeakRef files a warning under its Room all the same', async () => {
    vi.stubGlobal('WeakRef', undefined); // Hermes builds without it exist
    const installed = telemetry.pipeline;
    const seen: TelemetryRecord[] = [];
    installed.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const room = telemetry.scope(); // installs the pipeline and the log capture
    installed.endpoint = 'http://127.0.0.1:1';
    room.setServer('ws://localhost:7880', 'no-token');
    getLogger('livekit-room', () => ({ room: 'r', [LOG_OWNER]: room.traceId })).warn('no WeakRef');
    await installed.flush();
    const line = seen.find((r) => r.kind === 'log' && r.body === 'no WeakRef');
    expect(line?.attributes['session.id']).toBe(room.traceId);
    room.disconnected();
    await installed.flush();
    installed.onBatch = undefined;
    installed.endpoint = undefined;
  });

  test('a warning is exported only for the Room whose logger carried it; a line without an owner stays local, whatever its logger’s name', async () => {
    telemetry.pipeline.endpoint = undefined;
    const seen: TelemetryRecord[] = [];
    telemetry.pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const cloud = telemetry.scope();
    cloud.setServer(CLOUD, granted());
    const selfHosted = telemetry.scope();
    selfHosted.setServer('ws://localhost:7880', 'no-token');
    // the Room's own logger, before the join: an empty identity, and the scope riding the context
    const ownedBy = (scope: TelemetryScope) =>
      getLogger('livekit-room', () => ({
        room: '',
        roomID: undefined,
        [LOG_OWNER]: scope.traceId,
      }));
    const plain = getLogger('livekit-room');
    plain.setLevel('silent');
    const before = telemetry.pipeline.stats()['dropped.unattributed'] ?? 0;
    const policy = telemetry.pipeline.stats()['policy.no_ingest'] ?? 0;
    // the console and log extensions see the context as before: the owner is not in it
    const contexts: object[] = [];
    const probe = getLogger('livekit-ctx-probe');
    probe.methodFactory =
      () =>
      (...args: unknown[]) => {
        if (args[1]) contexts.push(args[1] as object);
      };
    probe.setLevel('warn');
    getLogger('livekit-ctx-probe', () => ({
      room: '',
      roomID: undefined,
      [LOG_OWNER]: cloud.traceId,
    })).warn('visible context unchanged');
    expect(Reflect.ownKeys(contexts[0])).toEqual(['room', 'roomID']);
    ownedBy(cloud).warn('for the cloud room');
    ownedBy(selfHosted).warn('from the self-hosted room'); // its Room's, which has no ingest
    plain.warn('room-shaped, nobody’s', { room: '', roomID: undefined });
    selfHosted.disconnected();
    ownedBy(selfHosted).warn('from a Room that left'); // no connection to file it under
    // One Room is in a call now, on one project. A line without an owner is still not its line:
    // an app can take the SDK's named loggers from the public `getLogger()` …
    getLogger(LoggerNames.Room).warn('app text for alice');
    getLogger(LoggerNames.Default).error('app text for bob');
    // … and a room without telemetry writes through them with a Room context and no owner.
    getLogger(LoggerNames.Room, () => ({
      room: 'other-room',
      roomID: 'RM_other',
      [LOG_OWNER]: undefined,
    })).warn('from a room without telemetry');
    await telemetry.pipeline.flush();
    const bodies = seen.filter((r): r is LogRecord => r.kind === 'log' && !r.eventName);
    expect(bodies.find((r) => r.body === 'for the cloud room')?.attributes['session.id']).toBe(
      cloud.traceId,
    );
    expect(bodies.find((r) => r.body === 'from the self-hosted room')).toBeUndefined();
    expect(telemetry.pipeline.stats()['policy.no_ingest']).toBeGreaterThan(policy);
    expect(bodies.find((r) => r.body === 'from a Room that left')).toBeUndefined();
    expect(telemetry.pipeline.stats()['dropped.unattributed']).toBe(before + 1);
    // the only exported lines are the two that carried the Cloud Room
    expect(bodies.map((r) => r.body)).toEqual(['visible context unchanged', 'for the cloud room']);
    expect(JSON.stringify(seen)).not.toMatch(/alice|bob|other-room|room-shaped/);
    telemetry.pipeline.onBatch = undefined;
  });

  test('what an app’s log extension logs while a Room’s warning is written is not that Room’s line', async () => {
    telemetry.pipeline.endpoint = undefined;
    const seen: TelemetryRecord[] = [];
    telemetry.pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const cloud = telemetry.scope();
    cloud.setServer(CLOUD, granted());
    const base = getLogger('livekit-reentrant');
    const appLogger = getLogger(LoggerNames.Room); // the public `getLogger()`, an SDK logger name
    appLogger.setLevel('silent');
    const original = base.methodFactory;
    // What `setLogExtension` does for the SDK's loggers: the app's callback runs inside the line.
    base.methodFactory = () => (msg: unknown) => {
      if (msg !== 'the room’s own warning') return;
      appLogger.warn('app text for carol');
      appLogger.error('app text for dave', { room: 'r' });
      log.warn('app text for erin');
    };
    base.setLevel('warn');
    getLogger('livekit-reentrant', () => ({ room: 'r', [LOG_OWNER]: cloud.traceId })).warn(
      'the room’s own warning',
    );
    base.methodFactory = original;
    base.setLevel('warn');
    await telemetry.pipeline.flush();
    const bodies = seen.filter((r): r is LogRecord => r.kind === 'log' && !r.eventName);
    expect(bodies.map((r) => r.body)).toEqual(['the room’s own warning']);
    expect(JSON.stringify(seen)).not.toMatch(/carol|dave|erin/);
    telemetry.pipeline.onBatch = undefined;
  });

  test('a Room’s capture failure never reaches another Room’s project', async () => {
    const calls = mockFetch([]);
    const denied = new DOMException('denied', 'NotAllowedError');
    const cloud = connectedScope(pipeline);
    const grantless = connectedScope(
      pipeline,
      jwt({ exp: future }),
      'wss://proj-other.livekit.cloud',
    );
    const selfHosted = connectedScope(pipeline, 'no-token', 'ws://localhost:7880');
    grantless.captureFailed(denied, 'microphone');
    selfHosted.captureFailed(denied, 'camera');
    cloud.captureFailed(new DOMException('gone', 'NotFoundError'), 'screen_share');
    await flushed(pipeline);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.url.startsWith('https://proj-abc.livekit.cloud/'))).toBe(
      true,
    );
    const text = (await Promise.all(calls.map(textOf))).join();
    expect(text).toContain('screen_share');
    for (const leaked of ['microphone', 'camera']) {
      expect(text, leaked).not.toContain(leaked);
    }
    expect(pipeline.stats()['policy.no_ingest']).toBe(2);
  });

  test('an expired or refused token opts no Room in beside a valid bearer; the longer-lived bearer stays', async () => {
    const calls = mockFetch([{ status: 401 }]);
    const refusedToken = granted({ jti: 'refused' });
    const first = connectedScope(pipeline, refusedToken);
    first.emit('custom.a');
    await flushed(pipeline); // 401: the collector refused this token
    const longLived = jwt({ exp: future + 3600, observability: { write: true } });
    first.refreshToken(longLived);
    // A fresh Room on the same project, whose first token says "granted" but cannot be used:
    const expired = connectedScope(pipeline, jwt({ exp: 1, observability: { write: true } }));
    const refused = connectedScope(pipeline, refusedToken);
    expect([expired.collects, refused.collects]).toEqual([false, false]);
    expired.emit('custom.expired');
    refused.emit('custom.refused');
    // A second Room with a shorter-lived token joins and leaves: the first Room keeps its bearer.
    const short = connectedScope(pipeline, granted({ jti: 'short' }));
    short.disconnected();
    await flushed(pipeline);
    const sent = calls.slice(1);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((call) => call.headers.Authorization === `Bearer ${longLived}`)).toBe(true);
    const text = (await Promise.all(sent.map(textOf))).join();
    expect(text).toContain('custom.a');
    expect(text).not.toContain('custom.expired');
    expect(text).not.toContain('custom.refused');
  });

  test('a 404 silence lifts only for a different usable token, never for the token the engine re-emits', async () => {
    const calls = mockFetch([{ status: 404 }]);
    const token = granted({ jti: 'at-404' });
    const scope = connectedScope(pipeline, token);
    scope.emit('custom.a');
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    scope.refreshToken(token); // what every reconnect does
    scope.refreshToken(jwt({ exp: future })); // a refresh without the grant
    scope.refreshToken(jwt({ exp: 1, observability: { write: true } })); // granted, but expired
    scope.emit('custom.kept'); // cached while silent: a second 404 would purge it
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    const next = granted({ jti: 'next' });
    scope.refreshToken(next);
    await flushed(pipeline);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.Authorization).toBe(`Bearer ${next}`);
    expect(await textOf(calls[1])).toContain('custom.kept');
  });

  test('a disconnect retires the connection: a late refresh, an event between calls and the next project get nothing of it', async () => {
    const calls = mockFetch([]);
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    scope.setRoom({ sid: 'RM_A', participantIdentity: 'alice' });
    scope.setAttribute('enduser.id', 'user-a');
    scope.connectEnded('ok');
    const late = scope.start('lk.publish'); // still open at the disconnect: it keeps A's identity
    scope.disconnected(DisconnectReason.CLIENT_INITIATED);
    scope.refreshToken(granted({ jti: 'late' })); // the old connection's refresh arrives late
    expect(scope.host).toBeUndefined();
    expect(pipeline.scopes.has(scope)).toBe(false);
    expect(scope.attributes()).toEqual({ 'session.id': scope.traceId });
    scope.emitCustom('between-calls'); // like one before the first connect: the next connection's
    late.end('ok');
    scope.connectStarted('wss://proj-b.livekit.cloud', jwt({ exp: future })); // B has no grant
    scope.setRoom({ sid: 'RM_B', participantIdentity: 'bob' });
    scope.connectEnded('ok');
    scope.emitCustom('in-b');
    scope.disconnected();
    await flushed(pipeline);
    expect(calls.every((call) => call.url.startsWith('https://proj-abc.livekit.cloud/'))).toBe(
      true,
    );
    const toA = (await Promise.all(calls.map(textOf))).join();
    for (const kept of ['RM_A', 'alice', 'user-a', 'lk.room.disconnected', 'lk.publish']) {
      expect(toA, kept).toContain(kept);
    }
    for (const leaked of ['between-calls', 'RM_B', 'bob', 'in-b']) {
      expect(toA, leaked).not.toContain(leaked);
    }
    // A granted third connection starts from nothing: no identity and no attribute of A.
    scope.connectStarted('wss://proj-c.livekit.cloud', granted());
    scope.connectEnded('ok');
    scope.emitCustom('in-c');
    await pipeline.flush(true); // in a call the upload allowance is bounded: force the rest out
    const toC = calls.filter((call) => call.url.startsWith('https://proj-c.livekit.cloud/'));
    const textC = (await Promise.all(toC.map(textOf))).join();
    expect(textC).toContain('in-c');
    for (const leaked of ['alice', 'user-a', 'RM_A']) expect(textC, leaked).not.toContain(leaked);
  });

  test('a Room without ingest holds no upload and arms no timer; the opt-out leaves no timer and no state', async () => {
    const calls = mockFetch([]);
    const cloud = connectedScope(pipeline);
    const timers = vi.getTimerCount();
    const grantless = new TelemetryScope(pipeline);
    grantless.connectStarted(CLOUD, jwt({ exp: future })); // its connect never ends in this test
    grantless.subscribeStarted({ sid: 'TR_1', kind: 'video' });
    grantless.trackPublished('TR_2');
    expect(vi.getTimerCount()).toBe(timers);
    expect(grantless.statsPollIntervalMs()).toBe(pipeline.statsWindowMs / 2);
    cloud.emit('custom.not-held');
    await flushed(pipeline);
    expect(calls).toHaveLength(1); // the grantless connect holds nobody's upload

    // The opt-out, with a pending subscribe, an armed poller and a `getStats()` in flight.
    let answer!: (report: RTCStatsReport) => void;
    const reading = new Promise<RTCStatsReport>((resolve) => {
      answer = resolve;
    });
    const poller = new StatsPoller(cloud, pipeline, {
      peers: () => [{ getStats: () => reading }],
      tracks: () => new Map(),
    });
    cloud.subscribeStarted({ sid: 'TR_3', kind: 'audio' });
    poller.start();
    await vi.advanceTimersByTimeAsync(1000); // the poll is reading now
    const idle = new TelemetryScope(pipeline); // never connected: the purge does not visit it
    idle.setAttribute('app.call_id', 'c-1');
    pipeline.disable();
    expect(vi.getTimerCount()).toBe(0); // with the read still in flight: its timeout went too
    answer(new Map() as unknown as RTCStatsReport);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    idle.setAttribute('app.other', 'x'); // its first call after the opt-out drops what it kept
    expect(idle.attributes()).toEqual({ 'session.id': idle.traceId });
  });

  test('only media of the current subscription completes a subscribe: no stale read, no earlier receiver', async () => {
    const records: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => records.push(...batch);
    mockFetch([]);
    const scope = connectedScope(pipeline);
    const track = { sid: 'TR_1', kind: 'video' as const };
    const tracks = new Map([['media', { ...track, direction: 'inbound' as const }]]);
    const report = (...streams: Array<[ssrc: number, bytes: number]>) =>
      new Map(
        streams.map(([ssrc, bytesReceived]) => [
          `in${ssrc}`,
          { id: `in${ssrc}`, type: 'inbound-rtp', trackIdentifier: 'media', ssrc, bytesReceived },
        ]),
      ) as unknown as RTCStatsReport;
    const steps = () =>
      records
        .filter((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.subscribe')
        .map((span) => span.events.map((event) => event.name));
    scope.subscribed(track);
    scope.recordPeerStats(report([1, 900]), tracks); // the first subscription's media
    scope.trackEnded('TR_1'); // unsubscribed
    vi.advanceTimersByTime(50);
    scope.subscribeStarted(track); // the app asks again
    scope.recordPeerStats(report([1, 900]), tracks); // no track is attached yet: the old receiver's bytes
    // A `getStats()` call starts now, still on the old receiver, and answers late.
    const spanning = scope.readStarted();
    vi.advanceTimersByTime(10);
    scope.subscribed(track); // the new receiver is attached while that read is in flight
    vi.advanceTimersByTime(10);
    // The read answers. The old receiver got more bytes meanwhile, and the new one has none.
    scope.recordPeerStats(report([1, 990], [2, 0]), tracks, spanning);
    await pipeline.flush();
    expect(steps()).toEqual([['subscribed', 'first_media']]); // a read from before the attachment completes nothing
    const windows = (scope as unknown as { windows: Map<string, unknown> }).windows;
    const layers = (scope as unknown as { layers: Map<string, Map<string, unknown>> }).layers;
    expect(layers.has('TR_1:inbound')).toBe(false); // and it left no history and no window
    expect(windows.size).toBe(0);
    // A read that began after the attachment: the old receiver is still in the report with its
    // total, and the new one has no media yet.
    scope.recordPeerStats(report([1, 990], [2, 0]), tracks);
    await pipeline.flush();
    expect(steps()).toEqual([['subscribed', 'first_media']]); // the stale positive completed nothing
    expect(layers.has('TR_1:inbound')).toBe(false); // neither receiver grew: still no history
    vi.advanceTimersByTime(30);
    scope.recordPeerStats(report([1, 990], [2, 400]), tracks); // the new receiver's first media
    await pipeline.flush();
    expect(Array.from(layers.get('TR_1:inbound')!.keys())).toEqual(['2']); // no history of the old receiver
    expect(windows.size).toBe(1);
    expect(steps()).toEqual([
      ['subscribed', 'first_media'],
      ['subscribed', 'first_media'],
    ]);
    const second = records.filter(
      (r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.subscribe',
    )[1];
    expect(second.events[1].timeMs - second.startMs).toBe(50);
  });

  test.each([
    ['with no media track id', undefined],
    ['with the same media track id again', 'media'],
  ])(
    'after an earlier attachment %s, only growth past the first reading of the new attachment is first media',
    async (_, media) => {
      const records: TelemetryRecord[] = [];
      pipeline.onBatch = (batch) => records.push(...batch);
      mockFetch([]);
      const scope = connectedScope(pipeline);
      const track = { sid: 'TR_1', kind: 'video' as const };
      const tracks = new Map([['media', { ...track, direction: 'inbound' as const }]]);
      const state = scope as unknown as {
        windows: Map<string, unknown>;
        layers: Map<string, Map<string, unknown>>;
        seen: Set<string>;
      };
      /** One stats read. Answers how many subscribes got their first media so far. */
      const read = async (...streams: Array<[ssrc: number, bytes: number]>) => {
        const report = new Map(
          streams.map(([ssrc, bytesReceived]) => [
            `in${ssrc}`,
            { id: `in${ssrc}`, type: 'inbound-rtp', trackIdentifier: 'media', ssrc, bytesReceived },
          ]),
        ) as unknown as RTCStatsReport;
        scope.recordPeerStats(report, tracks);
        await pipeline.flush();
        const spans = records.filter(
          (r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.subscribe',
        );
        expect(spans.every((span) => span.events.at(-1)?.name === 'first_media')).toBe(true);
        return spans.length;
      };
      const history = () => Array.from(state.layers.get('TR_1:inbound')?.keys() ?? []);
      scope.subscribed(track, media);
      expect(await read([1, 900])).toBe(1); // a track's first attachment: its first bytes count at once

      // 1. The old receiver got more bytes after the last read, then the track was attached again
      // with no read in between. Its final total is the baseline, not media.
      scope.trackEnded('TR_1');
      scope.subscribed(track, media);
      expect(state.windows.size).toBe(0);
      expect(await read([1, 1500])).toBe(1);
      expect(await read([1, 1500])).toBe(1);
      expect(history()).toEqual([]); // no history
      expect(state.windows.size).toBe(0); // and no stats window
      expect(await read([1, 1500], [2, 0])).toBe(1); // the new receiver appears, without media
      expect(await read([1, 1500], [2, 400])).toBe(2); // its first media
      expect(history()).toEqual(['2']); // only its own layer

      // 2. The next receiver has the same layer key and a new counter. The old total of 400 does
      // not hide its media.
      scope.trackEnded('TR_1');
      scope.subscribed(track, media);
      expect(await read([2, 50])).toBe(2);
      expect(await read([2, 120])).toBe(3);

      // 3. Two attachments under one intent. The removal of the first lands with the intent still
      // open, and its receiver got bytes after the read. The second attachment starts again.
      scope.subscribeStarted(track);
      scope.trackEnded('TR_1', true);
      scope.subscribed(track, media);
      expect(await read([2, 300])).toBe(3);
      scope.trackEnded('TR_1', true);
      scope.subscribed(track, media);
      expect(await read([2, 700])).toBe(3); // above the baseline of the first attachment, still not media
      expect(await read([2, 700], [3, 10])).toBe(3);
      expect(await read([2, 700], [3, 90])).toBe(4);

      // 4. A read that began before the attachment says nothing about it, baseline included.
      scope.trackEnded('TR_1');
      const before = scope.readStarted();
      scope.subscribed(track, media);
      scope.recordPeerStats(
        new Map([
          [
            'in3',
            { id: 'in3', type: 'inbound-rtp', trackIdentifier: 'media', ssrc: 3, bytesReceived: 5 },
          ],
        ]) as unknown as RTCStatsReport,
        tracks,
        before,
      );
      expect(await read([3, 200])).toBe(4); // the baseline is this reading, not the stale 5
      expect(await read([3, 260])).toBe(5);

      // 5. The report lists the old receiver once more, then the new receiver has the same layer
      // key with a new counter. The baseline follows the counter down, so the old total hides no media.
      scope.trackEnded('TR_1');
      scope.subscribed(track, media);
      expect(await read([3, 900])).toBe(5);
      expect(await read([3, 20])).toBe(5);
      expect(await read([3, 80])).toBe(6);

      // 6. A new connection has new receivers: nothing of the old ones is remembered.
      expect(Array.from(state.seen)).toEqual(['TR_1', `TR_1${media ?? '?'}`]);
      scope.disconnected();
      expect(state.seen.size).toBe(0);
      scope.setServer(CLOUD, granted());
      scope.subscribed(track, media);
      expect(await read([3, 80])).toBe(7);
      // 7. The same for a connect that starts with no disconnect before it.
      scope.connectStarted(CLOUD, granted());
      expect(state.seen.size).toBe(0);
      scope.disconnected();
      await pipeline.flush(); // the upload that the disconnect started ends inside this test
    },
  );

  test('a new media track of a publication counts its first bytes at once; a reused or unknown one takes a baseline', async () => {
    const records: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => records.push(...batch);
    mockFetch([]);
    const scope = connectedScope(pipeline);
    const track = { sid: 'TR_1', kind: 'video' as const };
    type Stream = [media: string | undefined, ssrc: number, bytes: number];
    const report = (streams: Stream[]) =>
      new Map(
        streams.map(([trackIdentifier, ssrc, bytesReceived]) => [
          `in${ssrc}`,
          { id: `in${ssrc}`, type: 'inbound-rtp', trackIdentifier, ssrc, bytesReceived },
        ]),
      ) as unknown as RTCStatsReport;
    /** The Room's tracks at the start of a read: the publication under its current media track id. */
    const tracksOf = (media?: string) =>
      new Map([[media as string, { ...track, direction: 'inbound' as const }]]);
    const ended = () =>
      records.filter((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.subscribe');
    /** One stats read. Answers how many subscribes got their first media so far. */
    const read = async (media: string | undefined, ...streams: Stream[]) => {
      scope.recordPeerStats(report(streams), tracksOf(media));
      await pipeline.flush();
      expect(ended().every((span) => span.attributes['lk.outcome'] === 'ok')).toBe(true);
      return ended().length;
    };
    scope.subscribed(track, 'A');
    expect(await read('A', ['A', 1, 900])).toBe(1);

    // 1. Same publication, a new media track. It got bytes before its first read and is silent
    // after that. The old receiver is still in the report, with more bytes than at its last read.
    scope.trackEnded('TR_1');
    scope.subscribed(track, 'B');
    expect(await read('B', ['A', 1, 5000], ['B', 2, 400])).toBe(2); // at once, with no second reading
    expect(await read('B', ['A', 1, 5000], ['B', 2, 400])).toBe(2);
    vi.advanceTimersByTime(31_000); // past the subscribe timeout: nothing is left to time out
    await pipeline.flush();
    expect(ended()).toHaveLength(2);

    // 2. A read that began before the attachment still says nothing, new media track or not. It
    // matched the publication under the media track of its own time.
    scope.trackEnded('TR_1');
    const before = scope.readStarted();
    scope.subscribed(track, 'C');
    scope.recordPeerStats(report([['B', 2, 400]]), tracksOf('B'), before);
    await pipeline.flush();
    expect(ended()).toHaveLength(2);
    expect(await read('C', ['B', 2, 400], ['C', 3, 0])).toBe(2); // the new receiver, without media
    expect(await read('C', ['B', 2, 400], ['C', 3, 70])).toBe(3);

    // 3. A media track id that this publication had before: its earlier receiver can be in the
    // report under the same id. The first reading is the baseline.
    scope.trackEnded('TR_1');
    scope.subscribed(track, 'B');
    expect(await read('B', ['B', 2, 700])).toBe(3);
    expect(await read('B', ['B', 2, 700])).toBe(3);
    expect(await read('B', ['B', 2, 800])).toBe(4);

    // 4. An attachment whose media track id is not known at that time, after attachments with
    // one: a baseline. The read finds the track under the id that the Room has by then.
    scope.trackEnded('TR_1');
    scope.subscribed(track);
    expect(await read('E', ['E', 4, 10])).toBe(4);
    expect(await read('E', ['E', 4, 20])).toBe(5);

    // 5. A new id after an attachment with no id: the unknown one can be the same track. A baseline.
    scope.trackEnded('TR_1');
    scope.subscribed(track, 'D');
    expect(await read('D', ['D', 5, 300])).toBe(5);
    expect(await read('D', ['D', 5, 301])).toBe(6);

    // 6. Another publication with a media track id that TR_1 had: its own first attachment.
    const other = { sid: 'TR_2', kind: 'video' as const };
    scope.subscribed(other, 'B');
    scope.recordPeerStats(
      report([['B', 6, 40]]),
      new Map([['B', { ...other, direction: 'inbound' as const }]]),
    );
    await pipeline.flush();
    expect(ended()).toHaveLength(7);
    scope.disconnected();
    await pipeline.flush(); // the upload that the disconnect started ends inside this test
  });

  /** Inbound streams of one report: the media track id that the entry names, the ssrc, the bytes. */
  const inboundReport = (
    ...streams: Array<[media: string | undefined, ssrc: number, bytes: number]>
  ) =>
    new Map(
      streams.map(([trackIdentifier, ssrc, bytesReceived]) => [
        `in${ssrc}`,
        { id: `in${ssrc}`, type: 'inbound-rtp', trackIdentifier, ssrc, bytesReceived },
      ]),
    ) as unknown as RTCStatsReport;
  const subscribes = (records: TelemetryRecord[]) =>
    records
      .filter((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.subscribe')
      .map((span) => [span.attributes['lk.track_id'], span.attributes['lk.outcome']]);

  test('a track that is attached again while the publisher answers is read under its new media track', async () => {
    const records: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => records.push(...batch);
    mockFetch([]);
    const scope = connectedScope(pipeline);
    vi.spyOn(scope, 'statsPollIntervalMs').mockReturnValue(5);
    const one = { sid: 'TR_1', kind: 'video' as const };
    const two = { sid: 'TR_2', kind: 'video' as const };
    /** The Room's subscribed tracks right now, by media track id. */
    const room = new Map<string, TrackRef>();
    const attach = (track: typeof one, media: string) => {
      room.set(media, { ...track, direction: 'inbound' });
      scope.subscribed(track, media);
    };
    const answers: Array<(report: RTCStatsReport) => void> = [];
    const peer = {
      getStats: () => new Promise<RTCStatsReport>((resolve) => answers.push(resolve)),
    };
    const poller = new StatsPoller(scope, pipeline, {
      peers: () => [peer, peer], // the publisher, then the subscriber
      tracks: () => new Map(room),
    });
    attach(one, 'A');
    scope.recordPeerStats(inboundReport(['A', 1, 900]), new Map(room)); // its first media
    poller.start();
    await vi.advanceTimersByTimeAsync(5);
    expect(answers).toHaveLength(1); // the publisher read is out
    // While the publisher answers, TR_1 ends and is attached again with a new media track, and a
    // second publication is attached for the first time.
    scope.trackEnded('TR_1');
    room.delete('A');
    attach(one, 'B');
    attach(two, 'C');
    answers[0](inboundReport());
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(2); // the subscriber read, begun after both attachments
    // The earlier receiver of TR_1 is still in the report, with more bytes. The new one has none.
    answers[1](inboundReport(['A', 1, 5000], ['B', 2, 0], ['C', 3, 250]));
    await vi.advanceTimersByTimeAsync(0);
    poller.stop();
    await pipeline.flush();
    // TR_2 has its media. The second attachment of TR_1 still waits for its own.
    expect(subscribes(records)).toEqual([
      ['TR_1', 'ok'],
      ['TR_2', 'ok'],
    ]);
    scope.disconnected();
    await pipeline.flush();
  });

  test('a stats entry that names no media track belongs to no publication, also with id-less tracks in the Room', async () => {
    const records: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => records.push(...batch);
    mockFetch([]);
    const scope = connectedScope(pipeline);
    const [one, two, three] = ['TR_1', 'TR_2', 'TR_3'].map((sid) => ({
      sid,
      kind: 'video' as const,
      direction: 'inbound' as const,
    }));
    scope.subscribed(one);
    scope.subscribed(two);
    scope.subscribed(three, 'X');
    // The map as the extension builds it: both id-less tracks under one key, the later one on top.
    const none = undefined as unknown as string;
    const tracks = new Map<string, TrackRef>([
      [none, one],
      [none, two],
      ['X', three],
    ]);
    // Only the receiver of TR_1 gets bytes among the entries with no id.
    for (const bytes of [10, 500])
      scope.recordPeerStats(
        inboundReport([undefined, 1, bytes], [undefined, 2, 0], ['X', 3, 40]),
        tracks,
      );
    await pipeline.flush();
    expect(subscribes(records)).toEqual([['TR_3', 'ok']]); // TR_2 does not end on the bytes of TR_1
    expect(
      records.some((r) => r.kind === 'log' && /TR_[12]/.test(String(r.attributes['lk.track_id']))),
    ).toBe(false); // and no sample is filed under a guess
    scope.disconnected();
    await pipeline.flush();
  });

  test('a capture that began under an earlier connection is not the next connection’s failure', async () => {
    const calls = mockFetch([]);
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    scope.connectEnded('ok');
    const startedAt = performance.now(); // the permission prompt opens under the first connection
    vi.advanceTimersByTime(10);
    scope.disconnected();
    await flushed(pipeline);
    vi.advanceTimersByTime(10);
    scope.connectStarted('wss://proj-b.livekit.cloud', granted({ jti: 'b' }));
    scope.connectEnded('ok');
    const sent = calls.length;
    const denied = new DOMException('denied', 'NotAllowedError');
    scope.captureFailed(denied, semconv.LkDeviceCaptureDevice.CAMERA, startedAt); // the prompt of the first connection answers now
    await flushed(pipeline);
    expect(calls).toHaveLength(sent + 1); // only the second connect span
    expect(await textOf(calls[sent])).not.toContain('lk.device.capture.failed');
    expect(pipeline.stats()['dropped.unattributed']).toBe(1);
    vi.advanceTimersByTime(10);
    scope.captureFailed(denied, semconv.LkDeviceCaptureDevice.CAMERA, performance.now() - 5); // a capture of this connection
    await flushed(pipeline);
    expect(await textOf(calls[sent + 1])).toContain('lk.device.capture.failed');
    expect(calls[sent + 1].url).toContain('proj-b.livekit.cloud');
  });

  test('a join that the server never accepted goes out under its own token only, never a sibling’s', async () => {
    const calls = mockFetch([{ status: 200 }, { status: 200 }, { status: 401 }]);
    const valid = granted({ jti: 'valid' });
    const sibling = connectedScope(pipeline, valid); // a Room in a call, with the project's bearer
    sibling.emit('custom.sibling');
    await flushed(pipeline);
    expect(calls[0].headers.Authorization).toBe(`Bearer ${valid}`);
    // A token whose claims name the grant, and that lives longer than the bearer. Nobody verified it.
    const forged = jwt({ exp: future + 3600, observability: { write: true }, jti: 'forged' });
    const refusedJoin = new TelemetryScope(pipeline);
    refusedJoin.emit('custom.before-connect'); // waits for the Room's first server
    const early = refusedJoin.start('lk.publish'); // a publish from before `connect()`
    refusedJoin.connectStarted(CLOUD, forged);
    refusedJoin.emit('custom.before-join');
    sibling.emit('custom.sibling-2');
    await pastHold(pipeline);
    // Nothing of the join left yet, and its token did not become the bearer.
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.Authorization).toBe(`Bearer ${valid}`);
    expect(await textOf(calls[1])).not.toMatch(/custom\.before-(join|connect)/);
    refusedJoin.connectEnded('error', 'ConnectionError'); // the server refused the join
    refusedJoin.emit('custom.after-refusal'); // nothing more is collected for this connection
    early.fail(new TypeError('no connection')); // ends after the refusal: dropped
    await flushed(pipeline);
    const own = calls.slice(2);
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((call) => call.headers.Authorization === `Bearer ${forged}`)).toBe(true);
    const sentUnderOwn = (await Promise.all(own.map(textOf))).join();
    expect(sentUnderOwn).toContain('custom.before-join');
    expect(sentUnderOwn).toContain('custom.before-connect');
    expect(sentUnderOwn).not.toContain('custom.after-refusal');
    // The collector refused the token for one of the batches (the mock answered 401): that batch is
    // dropped, and the sibling goes on under its own bearer.
    const before = calls.length;
    sibling.emit('custom.sibling-3');
    await pipeline.flush(true); // forced: the in-call upload allowance is spent by now
    const later = calls.slice(before);
    expect(later.every((call) => call.headers.Authorization === `Bearer ${valid}`)).toBe(true);
    const underSibling = (await Promise.all(later.map(textOf))).join();
    expect(underSibling).toContain('custom.sibling-3');
    expect(underSibling).not.toContain('lk.publish'); // the early publish of the refused join
    expect(pipeline.stats().cached).toBe(0);
    expect(pipeline.stats().queued).toBe(0); // and it does not wait in memory for an answer either
    // A store from another launch can hold a pinned batch without its token: it never goes out.
    const orphan = batchId(
      {
        timeMs: Date.now(),
        records: 3,
        kind: 'logs',
        host: 'proj-abc.livekit.cloud',
        pinned: true,
      },
      999,
    );
    pipeline.storage.put(orphan, encodeBatch([]));
    const dropped = pipeline.stats()['dropped.unattributed'] ?? 0;
    const sent = calls.length;
    await pipeline.flush(true); // forced: the in-call upload allowance is spent by now
    expect(pipeline.storage.pending()).not.toContain(orphan);
    expect(pipeline.stats()['dropped.unattributed']).toBe(dropped + 3); // dropped and counted, not sent
    // What the forced flush did send is the self-report, under the project's own bearer.
    expect(calls.slice(sent).every((c) => c.headers.Authorization === `Bearer ${valid}`)).toBe(
      true,
    );
  });

  test('the answer to one join releases only that join: another attempt with the same token keeps waiting', async () => {
    const calls = mockFetch([]);
    const shared = granted({ jti: 'shared' });
    const OTHER = 'wss://proj-b.livekit.cloud';
    connectedScope(pipeline, granted({ jti: 'b-bearer' }), OTHER); // project B has a bearer of a Room in a call
    const a = new TelemetryScope(pipeline);
    const b = new TelemetryScope(pipeline);
    b.emit('custom.b-before-connect');
    a.connectStarted(CLOUD, shared);
    b.connectStarted(OTHER, shared); // the same token, presented to another project
    b.emit('custom.b-before-join');
    a.connectStep('join_recv'); // project A accepted its join
    a.connectEnded('ok');
    await pastHold(pipeline, 4); // B's connect is still open
    expect(calls.some((call) => call.url.includes('proj-abc'))).toBe(true); // A's join went out
    expect((await Promise.all(calls.map(textOf))).join()).not.toContain('custom.b-before');
    b.connectEnded('error', 'ConnectionError'); // project B never accepted the token
    const before = calls.length;
    await pipeline.flush(true);
    await pipeline.flush(true);
    const later = calls.slice(before);
    const texts = await Promise.all(later.map(textOf));
    const ofB = later.filter((_, i) => texts[i].includes('custom.b-before'));
    expect(texts.join()).toContain('custom.b-before-connect');
    expect(texts.join()).toContain('custom.b-before-join');
    expect(
      ofB.every(
        (call) => call.url.includes('proj-b') && call.headers.Authorization === `Bearer ${shared}`,
      ),
    ).toBe(true);
  });

  test('a cancelled join does not take the records of another join that presents the same token', async () => {
    const calls = mockFetch([]);
    const put = vi.spyOn(pipeline.storage, 'put');
    const token = granted({ jti: 'same' });
    const original = new TelemetryScope(pipeline);
    const replacement = new TelemetryScope(pipeline);
    original.connectStarted(CLOUD, token);
    replacement.connectStarted(CLOUD, token);
    replacement.emit('custom.replacement-startup');
    original.connectEnded('cancelled'); // the app gave the first Room up
    replacement.connectStep('join_recv');
    replacement.connectEnded('ok');
    await pipeline.flush(true);
    await pipeline.flush(true);
    expect((await Promise.all(calls.map(textOf))).join()).toContain('custom.replacement-startup');
    // It was cached as an ordinary record of the project, not as a failed join's.
    const cached = put.mock.calls.filter(([, body]) =>
      JSON.stringify(decodeBatch(body)).includes('custom.replacement-startup'),
    );
    expect(cached.map(([id]) => parseBatchId(id)?.pinned)).toEqual([false]);
  });

  test('a 401 for a failed join at one host does not refuse the token at another host', async () => {
    const calls: Call[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({
          url,
          headers: init.headers as Record<string, string>,
          body: new Uint8Array(),
        });
        return new Response('', { status: url.includes('proj-beta') ? 401 : 200 });
      }),
    );
    const token = granted({ jti: 'alpha' });
    const wrong = new TelemetryScope(pipeline);
    wrong.connectStarted('wss://proj-beta.livekit.cloud', token); // the app's URL names another project
    wrong.connectEnded('error', 'ConnectionError');
    await pipeline.flush(true);
    await pipeline.flush(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.url.includes('proj-beta'))).toBe(true);
    expect(pipeline.stats().cached).toBe(0); // refused there: that batch is dropped
    const right = new TelemetryScope(pipeline);
    right.connectStarted(CLOUD, token); // the corrected URL, the same token
    right.connectStep('join_recv');
    right.connectEnded('ok');
    const sent = calls.length;
    await pipeline.flush(true);
    await pipeline.flush(true);
    const later = calls.slice(sent);
    expect(later.length).toBeGreaterThan(0);
    expect(
      later.every(
        (call) => call.url.includes('proj-abc') && call.headers.Authorization === `Bearer ${token}`,
      ),
    ).toBe(true);
  });

  test('an oversized batch of a failed join splits, and both halves keep its token', async () => {
    const calls: Call[] = [];
    const texts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const body = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
        const call = { url, headers: init.headers as Record<string, string>, body };
        const text = await textOf(call);
        calls.push(call);
        texts.push(text);
        // the collector finds the whole batch too large, and takes each half
        const whole = text.includes('custom.e0') && text.includes('custom.e3');
        return new Response('', { status: whole ? 413 : 200 });
      }),
    );
    const valid = granted({ jti: 'valid' });
    connectedScope(pipeline, valid); // the project has a bearer of a Room in a call
    const token = granted({ jti: 'failed-join' });
    const failed = new TelemetryScope(pipeline);
    failed.connectStarted(CLOUD, token);
    for (let i = 0; i < 4; i += 1) failed.emit(`custom.e${i}`);
    failed.connectEnded('error', 'ConnectionError');
    for (let i = 0; i < 4; i += 1) await pipeline.flush(true);
    const own = calls.filter((_, i) => texts[i].includes('custom.e'));
    expect(own).toHaveLength(3); // the whole batch once, then its two halves
    expect(own.every((call) => call.headers.Authorization === `Bearer ${token}`)).toBe(true);
    const halves = texts.filter((text) => text.includes('custom.e')).slice(1);
    for (let i = 0; i < 4; i += 1) expect(halves.join()).toContain(`custom.e${i}`);
    expect(pipeline.stats().cached).toBe(0);
    expect(pipeline.stats()['dropped.oversized']).toBeUndefined();
  });

  test('a store that fails the split of a failed join’s batch for a while keeps the batch and its token', async () => {
    const calls: Call[] = [];
    const texts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const body = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
        const call = { url, headers: init.headers as Record<string, string>, body };
        const text = await textOf(call);
        calls.push(call);
        texts.push(text);
        const whole = text.includes('custom.e0') && text.includes('custom.e3');
        return new Response('', { status: whole ? 413 : 200 });
      }),
    );
    // A host store that can split, but not right now: its `replace` throws once, then answers
    // "no room" once, then works.
    const store = new MemoryStorage(1 << 20, 8);
    const replace = store.replace.bind(store);
    let attempts = 0;
    store.replace = (id, parts) => {
      attempts += 1;
      if (attempts === 1) throw new Error('store busy');
      return attempts === 2 ? false : replace(id, parts);
    };
    pipeline.storage = store;
    const token = granted({ jti: 'failed-join' });
    const failed = new TelemetryScope(pipeline);
    failed.connectStarted(CLOUD, token);
    for (let i = 0; i < 4; i += 1) failed.emit(`custom.e${i}`);
    failed.connectEnded('error', 'ConnectionError');
    const own = () => calls.filter((_, i) => texts[i].includes('custom.e'));
    const ticks = uploadTimer();
    for (const expected of [1, 2]) {
      await (expected === 1 ? firstPass() : ticks());
      // The split failed: the parent is whole, still pinned, and nothing was dropped.
      expect(attempts).toBe(expected);
      expect(own()).toHaveLength(expected);
      const kept = pipeline.storage.pending().map(parseBatchId);
      expect(
        kept.filter((meta) => meta?.kind === 'logs').map((meta) => [meta?.records, meta?.pinned]),
      ).toEqual([[4, true]]);
      expect(pipeline.stats()['dropped.oversized']).toBeUndefined();
      await pipeline.flush(true);
      expect(own()).toHaveLength(expected); // not sent again before the next pass of the upload timer
    }
    await ticks();
    expect(own()).toHaveLength(5); // the whole batch three times, then its two halves
    expect(own().every((call) => call.headers.Authorization === `Bearer ${token}`)).toBe(true);
    const halves = texts.filter((text) => text.includes('custom.e')).slice(3);
    for (let i = 0; i < 4; i += 1) expect(halves.join()).toContain(`custom.e${i}`);
    expect(pipeline.storage.pending()).toHaveLength(0);
    expect(pipeline.stats()['dropped.oversized']).toBeUndefined();
  });

  /** A collector that answers 413 to the batch with all of `custom.e0` … `custom.e3`, and 200 to the rest. */
  const tooLargeWhole = (answerMs = 0) => {
    const calls: Call[] = [];
    const texts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const body = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
        const call = { url, headers: init.headers as Record<string, string>, body };
        const text = await textOf(call);
        calls.push(call);
        texts.push(text);
        const whole = text.includes('custom.e0') && text.includes('custom.e3');
        vi.advanceTimersByTime(answerMs); // the time that the collector takes for its answer
        return new Response('', { status: whole ? 413 : 200 });
      }),
    );
    /** The requests that carry the parent or a part of it. */
    const own = () => calls.filter((_, i) => texts[i].includes('custom.e'));
    return { calls, texts, own };
  };
  const stored = () =>
    pipeline.storage
      .pending()
      .map(parseBatchId)
      .map((meta) => [meta?.kind, meta?.records, meta?.pinned]);
  const scarce = () => (pipeline as unknown as { scarce: Set<string> }).scarce;
  /**
   * Starts the upload timer. The answer runs the next `times` passes of that timer, each at the
   * exact time of the timer, and waits for them.
   */
  /** The pass that the records asked for themselves. It is over before the upload timer fires. */
  const firstPass = async () => {
    vi.advanceTimersByTime(0);
    await pipeline.flush();
  };
  const uploadTimer = () => {
    pipeline.start();
    const from = Date.now();
    let pass = 0;
    return async (times = 1) => {
      for (let i = 0; i < times; i += 1) {
        pass += 1;
        vi.advanceTimersByTime(Math.max(0, from + pass * FLUSH_INTERVAL_MS - Date.now()));
        await pipeline.flush();
      }
    };
  };

  test.each([
    ['a failed join’s', true],
    ['an accepted Room’s', false],
  ])(
    'in a full store, %s batch that cannot split waits alone and the batches behind it make the room',
    async (_, pinned) => {
      const { calls, texts, own } = tooLargeWhole();
      // Two slots, both taken by this project: the logs batch that gets the 413, and the traces
      // batch behind it. A split needs a third slot.
      pipeline.storage = new MemoryStorage(1 << 20, 2);
      const token = granted({ jti: 'parent' });
      const scope = new TelemetryScope(pipeline);
      scope.connectStarted(CLOUD, token);
      for (let i = 0; i < 4; i += 1) scope.emit(`custom.e${i}`);
      if (pinned) scope.connectEnded('error', 'ConnectionError');
      else {
        scope.connectStep('join_recv');
        scope.connectEnded('ok');
      }
      const project = () =>
        (pipeline as unknown as { projects: Map<string, { pausedUntil: number }> }).projects
          .values()
          .next().value!;
      const ticks = uploadTimer();
      await firstPass();
      // The parent got its 413 and stays whole. The batch behind it went out in the same pass,
      // because the project is not paused: the shortage is local.
      expect(calls.map((call) => /\/(logs|traces)\//.exec(call.url)?.[1])).toEqual([
        'logs',
        'traces',
      ]);
      expect(stored()).toEqual([['logs', 4, pinned]]);
      expect(project().pausedUntil).toBe(0);
      expect(scarce().size).toBe(1);
      await pipeline.flush();
      vi.advanceTimersByTime(59_000);
      await pipeline.flush(true);
      expect(own()).toHaveLength(1); // the parent waits for the upload timer, also in a forced pass
      // Now there is room: the parent is asked once more, splits, and both halves go out.
      await ticks();
      expect(own()).toHaveLength(4);
      expect(own().every((call) => call.headers.Authorization === `Bearer ${token}`)).toBe(true);
      const halves = texts.filter((text) => text.includes('custom.e')).slice(2);
      for (let i = 0; i < 4; i += 1) expect(halves.join()).toContain(`custom.e${i}`);
      expect(stored()).toEqual([]);
      expect(pipeline.stats()['dropped.oversized']).toBeUndefined();
      expect(scarce().size).toBe(0);
      pipeline.stop();
    },
  );

  test('a batch that never gets room for its halves is asked once per upload pass at most, by no timer of its own, until its token ends', async () => {
    const { own } = tooLargeWhole();
    const store = new MemoryStorage(1 << 20, 8);
    store.replace = () => false; // a store that can split, and never has the room
    pipeline.storage = store;
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted({ jti: 'alone' })); // the token lives 600 s
    for (let i = 0; i < 4; i += 1) scope.emit(`custom.e${i}`);
    scope.connectEnded('error', 'ConnectionError');
    const ticks = uploadTimer();
    await firstPass();
    expect(own()).toHaveLength(1);
    expect(stored()).toEqual([['logs', 4, true]]); // the parent is alone in the store now
    const timers = vi.getTimerCount();
    expect(timers).toBe(1); // the upload timer
    // Passes that something else asks for, forced or not, do not ask again before the next pass
    // of the upload timer, and nothing arms a timer for the parent.
    for (let i = 0; i < 3; i += 1) await pipeline.flush(i > 0);
    vi.advanceTimersByTime(59_000);
    await pipeline.flush(true);
    expect(own()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(timers);
    await ticks(4);
    expect(own()).toHaveLength(5); // one request in each pass of the upload timer
    expect(stored()).toEqual([['logs', 4, true]]);
    expect(vi.getTimerCount()).toBe(timers);
    // The end of the token is the end of the batch: counted, and nothing is asked after that.
    await ticks(7);
    const last = own().length;
    expect(stored()).toEqual([]);
    expect(pipeline.stats()['dropped.unattributed']).toBe(4);
    await ticks(10);
    expect(own()).toHaveLength(last);
    expect(scarce().size).toBe(0);
    expect(vi.getTimerCount()).toBe(timers);
    pipeline.stop();
  });

  test('a failed join’s batch whose 413 took its time is asked again at the next upload pass, before its token ends', async () => {
    const { own } = tooLargeWhole(5_000); // every answer of the collector takes 5 s
    pipeline.storage = new MemoryStorage(1 << 20, 2); // full, as in the test above
    // The token ends 100 s from now: after the first pass of the upload timer, before the second.
    const exp = Math.floor(Date.now() / 1000) + 100;
    const token = jwt({ exp, observability: { write: true }, jti: 'short' });
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, token);
    for (let i = 0; i < 4; i += 1) scope.emit(`custom.e${i}`);
    scope.connectEnded('error', 'ConnectionError');
    const ticks = uploadTimer();
    await firstPass(); // the 413 lands at 5 s, and the batch behind the parent frees a slot
    expect(own()).toHaveLength(1);
    expect(stored()).toEqual([['logs', 4, true]]);
    await ticks(); // at 60 s: a wait of 60 s from the answer would skip this pass
    expect(own()).toHaveLength(4); // the parent once more, then both halves
    expect(own().every((call) => call.headers.Authorization === `Bearer ${token}`)).toBe(true);
    expect(stored()).toEqual([]);
    expect(pipeline.stats()['dropped.unattributed']).toBeUndefined();
    pipeline.stop();
  });

  test('the upload timer that fires while a 413 is still open asks that batch again in its own pass, after the batch behind it made room', async () => {
    const { own } = tooLargeWhole(5_000); // every answer of the collector takes 5 s
    pipeline.storage = new MemoryStorage(1 << 20, 2); // full: a split needs a third slot
    // The token ends 100 s from now: after the first pass of the upload timer, before the second.
    const exp = Math.floor(Date.now() / 1000) + 100;
    const token = jwt({ exp, observability: { write: true }, jti: 'open' });
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, token);
    for (let i = 0; i < 4; i += 1) scope.emit(`custom.e${i}`);
    scope.connectEnded('error', 'ConnectionError');
    const tick = vi.spyOn(pipeline as unknown as { tick(): void }, 'tick');
    pipeline.start();
    vi.advanceTimersByTime(58_000); // the first pass runs, and the timer did not fire yet
    expect(tick).not.toHaveBeenCalled();
    // The answer takes until 63 s, so the timer fires at 60 s with the 413 still open. Its pass
    // waits for the first pass, which stores the 413 and sends the traces batch behind the parent.
    await pipeline.flush();
    await pipeline.flush();
    expect(tick).toHaveBeenCalledTimes(1);
    const order = vi.mocked(fetch).mock.invocationCallOrder;
    expect(order[0]).toBeLessThan(tick.mock.invocationCallOrder[0]); // after the parent went out
    expect(tick.mock.invocationCallOrder[0]).toBeLessThan(order[1]); // before the next request
    // The pass of the timer found the room: the parent once more, then both halves, all with the
    // bearer of the failed join and before that token ends.
    expect(own()).toHaveLength(4);
    expect(own().every((call) => call.headers.Authorization === `Bearer ${token}`)).toBe(true);
    expect(Date.now() / 1000).toBeLessThan(exp);
    expect(stored()).toEqual([]);
    expect(pipeline.stats()['dropped.unattributed']).toBeUndefined();
    expect(scarce().size).toBe(0);
    pipeline.stop();
  });

  test('the opt-out forgets a batch that waits for room, with the project host in its id', async () => {
    tooLargeWhole();
    const store = new MemoryStorage(1 << 20, 8);
    store.replace = () => false;
    pipeline.storage = store;
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    for (let i = 0; i < 4; i += 1) scope.emit(`custom.e${i}`);
    scope.connectEnded('error', 'ConnectionError');
    await pipeline.flush();
    expect(Array.from(scarce().keys()).join()).toContain('proj-abc.livekit.cloud');
    pipeline.disable();
    expect(scarce().size).toBe(0);
  });

  test('the owner’s opt-out answer lands on the project even when its entry was evicted during the request', async () => {
    const body = 'Project data recording is disabled by owner';
    const later = Math.floor(Date.now() / 1000) + 3600 + 600;
    const fresh = (jti: string) => jwt({ exp: later, observability: { write: true }, jti });
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (calls.length > 1) return new Response('', { status: 200 });
        // While the first request is in flight, the bearer expires, and 40 other projects push
        // the project out of the bound on remembered projects.
        vi.setSystemTime(Date.now() + 3600 * 1000);
        for (let i = 0; i < 40; i += 1) {
          connectedScope(pipeline, fresh(String(i)), `wss://p${i}.livekit.cloud`).disconnected();
        }
        return new Response(body, { status: 403 });
      }),
    );
    const scope = connectedScope(pipeline, jwt({ exp: future, observability: { write: true } }));
    scope.emit('custom.a');
    await pipeline.flush(true);
    expect(calls).toHaveLength(1);
    scope.disconnected();
    await pipeline.flush(true);
    const sent = calls.length;
    const again = connectedScope(pipeline, fresh('again'));
    again.emit('custom.b');
    const control = connectedScope(pipeline, fresh('control'), 'wss://p-control.livekit.cloud');
    control.emit('custom.control');
    await pipeline.flush(true);
    await pipeline.flush(true);
    const urls = calls.slice(sent);
    expect(urls.some((url) => url.includes('p-control'))).toBe(true); // uploads do go out …
    expect(urls.filter((url) => url.includes('proj-abc'))).toEqual([]); // … but not to that project
  });

  test('device state events need an active Room, and the first one gets the latest state', async () => {
    const batches: string[] = [];
    pipeline.onBatch = (records) => batches.push(JSON.stringify(records));
    const count = (name: string) => batches.join().split(`"eventName":"${name}`).length - 1;
    pipeline.deviceState({ lowPower: true, appState: 'background' }); // no Room: kept, not emitted
    await pipeline.flush(true);
    expect(count('lk.device.')).toBe(0);

    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    const other = new TelemetryScope(pipeline);
    other.connectStarted(CLOUD, granted({ jti: 'other' })); // not the first: no second initial value
    scope.connectEnded('ok');
    pipeline.deviceState({ thermal: 'serious' }); // a change in a call
    scope.disconnected();
    other.connectEnded('error', 'signal_close'); // ended without a server
    pipeline.deviceState({ thermal: 'nominal', appState: 'foreground' }); // no Room again
    await pastHold(pipeline, 2);
    expect(count('lk.device.low_power.changed')).toBe(1);
    expect(count('lk.device.app_state.changed')).toBe(1);
    expect(count('lk.device.thermal.changed')).toBe(1);
  });

  test('a join that the server did not accept yet names no project for the records of the process', async () => {
    const calls = mockFetch([]);
    connectedScope(pipeline); // a Room in a call on its project
    const joining = new TelemetryScope(pipeline);
    joining.connectStarted('wss://proj-other.livekit.cloud', granted({ jti: 'other' }));
    pipeline.deviceState({ lowPower: true }); // a record of the process, during that join
    await pastHold(pipeline, 2);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.url.includes('proj-abc.livekit.cloud'))).toBe(true);
    expect((await Promise.all(calls.map(textOf))).join()).toContain('lk.device.low_power.changed');
  });

  test('a join that the server accepted releases its records to the project, and its token can be the bearer', async () => {
    const calls = mockFetch([]);
    const token = granted({ jti: 'joining' });
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, token);
    scope.emit('custom.before-join');
    await pipeline.flush(true);
    expect(calls).toHaveLength(0); // nothing leaves, even forced, while the join has no answer
    scope.connectStep('join_recv');
    scope.connectEnded('ok');
    await flushed(pipeline);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.headers.Authorization === `Bearer ${token}`)).toBe(true);
    expect((await Promise.all(calls.map(textOf))).join()).toContain('custom.before-join');
  });

  test('a 404 for a request that an earlier token sent does not silence the project under its new token', async () => {
    const old = granted({ jti: 'old' });
    const fresh = granted({ jti: 'fresh' });
    const scope = connectedScope(pipeline, old);
    const calls: Call[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({
          url,
          headers: init.headers as Record<string, string>,
          body: new Uint8Array(),
        });
        if (calls.length > 1) return new Response('', { status: 200 });
        scope.refreshToken(fresh); // the refresh lands while the first request is in flight
        return new Response('', { status: 404 });
      }),
    );
    scope.emit('custom.kept');
    await flushed(pipeline);
    // The 404 was the old token's answer: nothing purged, and the batch goes again under the new one.
    expect(calls.map((call) => call.headers.Authorization)).toEqual([
      `Bearer ${old}`,
      `Bearer ${fresh}`,
    ]);
    expect(pipeline.stats().cached).toBe(0);
  });

  test('the owner’s opt-out answer outlives the project’s bearer and the bound on remembered projects', async () => {
    const body = 'Project data recording is disabled by owner';
    const calls = mockFetch([{ status: 403, body }]);
    const scope = connectedScope(pipeline, jwt({ exp: future, observability: { write: true } }));
    scope.emit('custom.a');
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    scope.disconnected();
    await flushed(pipeline);
    vi.setSystemTime(Date.now() + 3600 * 1000); // the bearer is long expired
    const later = Math.floor(Date.now() / 1000) + 600;
    for (let i = 0; i < 40; i += 1) {
      const other = jwt({ exp: later, observability: { write: true }, jti: String(i) });
      connectedScope(pipeline, other, `wss://p${i}.livekit.cloud`).disconnected();
    }
    await flushed(pipeline);
    const sent = calls.length;
    const again = connectedScope(pipeline, jwt({ exp: later, observability: { write: true } }));
    again.emit('custom.b');
    const control = connectedScope(
      pipeline,
      jwt({ exp: later, observability: { write: true }, jti: 'control' }),
      'wss://p-control.livekit.cloud',
    );
    control.emit('custom.control');
    await pipeline.flush(true); // forced: no in-call allowance decides what goes out here
    await pipeline.flush(true);
    const urls = calls.slice(sent).map((call) => call.url);
    expect(urls.some((url) => url.includes('p-control'))).toBe(true); // uploads do go out …
    expect(urls.filter((url) => url.includes('proj-abc'))).toEqual([]); // … but not to that project
  });

  test('a reconnect that recovers the initial join ends with the connect and holds nothing after it', async () => {
    const calls = mockFetch([]);
    const records: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => records.push(...batch);
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    scope.reconnectAttempt('full', ReconnectReason.RR_SIGNAL_DISCONNECTED);
    scope.connectEnded('ok'); // core reports no `reconnected` for a restart inside the join
    expect(scope.reconnecting).toBe(false);
    scope.emit('custom.after');
    await flushed(pipeline);
    expect(calls.length).toBeGreaterThan(0); // not held
    const reconnect = records.find((r) => r.kind === 'span' && r.name === 'lk.reconnect');
    expect(reconnect?.attributes['lk.outcome']).toBe('ok');
  });

  test('a cached batch whose time is not in the form batchId writes is discarded, not kept forever', async () => {
    const calls = mockFetch([]);
    const scope = connectedScope(pipeline);
    const body = encodeBatch([
      { kind: 'log', timeMs: Date.now(), severity: 'info', attributes: { 'custom.odd': 1 } },
    ]);
    // `Number('9e15')` is a safe integer far in the future: it would never age out.
    pipeline.storage.put(`9e15_000001_1_l_${scope.host}`, body);
    scope.emit('custom.behind');
    await flushed(pipeline);
    expect(calls).toHaveLength(1);
    expect(await textOf(calls[0])).not.toContain('custom.odd');
    expect(pipeline.stats().cached).toBe(0);
  });

  test('a cached batch that the encoder cannot write is dropped, and the batch behind it still goes', async () => {
    const calls = mockFetch([]);
    const scope = connectedScope(pipeline);
    const meta = {
      timeMs: Date.now() - 1000,
      records: 1,
      kind: 'logs' as const,
      host: scope.host!,
    };
    // An earlier launch left a log record without a severity: it passes the shape check.
    const broken = [{ kind: 'log', timeMs: Date.now(), attributes: {} }] as never;
    pipeline.storage.put(batchId(meta, 1), encodeBatch(broken));
    scope.emit('custom.behind');
    await flushed(pipeline);
    expect(pipeline.stats()['dropped.corrupt']).toBe(1);
    expect(calls).toHaveLength(1);
    expect(await textOf(calls[0])).toContain('custom.behind');
    expect(pipeline.stats().cached).toBe(0);
  });

  test('an empty string attribute is sent as an empty string, not as a key without a value', () => {
    const record: LogRecord = {
      kind: 'log',
      timeMs: 1,
      severity: 'info',
      attributes: { 'app.empty': '' },
    };
    const bytes = Array.from(encode([record], {}));
    const key = Array.from(new TextEncoder().encode('app.empty'));
    const at = bytes.findIndex((_, i) => key.every((byte, k) => bytes[i + k] === byte));
    // KeyValue.value (field 2), a message of two bytes: AnyValue.string_value (field 1), length 0
    expect(bytes.slice(at + key.length, at + key.length + 4)).toEqual([0x12, 0x02, 0x0a, 0x00]);
  });

  test('a non-Cloud server is named locally by its host only, once; the remembered projects are bounded', () => {
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    connectedScope(pipeline, 'no-token', 'wss://user:pw@self.example.com/rtc?access_token=abc');
    connectedScope(pipeline, 'no-token', 'wss://self.example.com/other'); // the same host: one line
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][1]).toEqual({ origin: 'self.example.com' });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/abc|pw|rtc/);
    info.mockRestore();
    // A long-lived process meets many projects: the ones without a usable token go first.
    connectedScope(pipeline); // proj-abc, with a usable token
    for (let i = 0; i < 40; i += 1) {
      connectedScope(pipeline, jwt({ exp: future }), `wss://p${i}.livekit.cloud`).disconnected();
    }
    const { projects } = pipeline as unknown as { projects: Map<string, unknown> };
    expect(projects.size).toBe(32);
    expect(projects.has('proj-abc.livekit.cloud')).toBe(true);
    expect(projects.has('p0.livekit.cloud')).toBe(false);
  });

  test('a record keeps its capture-time collection decision, whatever the Room connects to next', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted('ws://localhost:7880', 'no-token'); // self-hosted: nothing of it is ever sent
    scope.connectEnded('ok');
    const selfHosted = scope.start('lk.publish');
    expect(selfHosted.ended).toBe(true); // no ingest: never opened, so nothing to adopt later
    scope.emit('custom.self-hosted');
    scope.connectStarted('wss://proj-b.livekit.cloud', granted()); // reused for a Cloud project
    scope.connectEnded('ok');
    const cloud = scope.start('lk.publish');
    scope.connectStarted('ws://localhost:7881', 'no-token'); // and self-hosted again
    scope.connectEnded('ok');
    selfHosted.end('ok'); // never adopted by the Cloud project it never had
    cloud.end('ok'); // never dropped because the Room is self-hosted now
    await flushed(pipeline);
    const publishes = seen.filter(
      (r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.publish',
    );
    expect(publishes.map((p) => p.spanId)).toEqual([cloud.spanId]);
    expect(publishes[0].host).toBe('proj-b.livekit.cloud');
    expect(pipeline.stats()['policy.no_ingest']).toBeGreaterThanOrEqual(1); // counted, never silent
    expect(pipeline.stats()['dropped.unattributed']).toBeUndefined();
  });

  test('telemetry holds a Room strongly only while it is in a call', () => {
    const scope = new TelemetryScope(pipeline);
    expect(pipeline.scopes.has(scope)).toBe(false); // constructed, never connected: tracked weakly only
    scope.setServer(CLOUD, granted());
    expect(pipeline.scopes.has(scope)).toBe(true);
    scope.disconnected(DisconnectReason.CLIENT_INITIATED);
    expect(pipeline.scopes.has(scope)).toBe(false);
  });

  test('a span or window opened under one connection keeps that owner through the next', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted('wss://proj-a.livekit.cloud', granted({ jti: 'a' }));
    scope.connectEnded('ok');
    scope.setRoom({ sid: 'RA' });
    const span = scope.start('lk.publish');
    const report = new Map([
      ['in1', { id: 'in1', type: 'inbound-rtp', trackIdentifier: 'mst1', bytesReceived: 777 }],
    ]) as unknown as RTCStatsReport;
    const tracks = new Map([
      ['mst1', { sid: 'TR_A', kind: 'audio', direction: 'inbound' } as const],
    ]);
    scope.recordPeerStats(report, tracks); // a window opens under A
    scope.connectStarted('wss://proj-b.livekit.cloud', granted({ jti: 'b' }));
    scope.connectEnded('ok');
    scope.setRoom({ sid: 'RB' });
    span.end('ok');
    scope.closeWindows();
    await flushed(pipeline);
    const publish = seen.find((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.publish');
    const window = seen.find(
      (r): r is LogRecord => r.kind === 'log' && r.eventName === 'lk.rtc.stats.sample',
    );
    for (const record of [publish, window]) {
      expect(record?.host).toBe('proj-a.livekit.cloud');
      expect(record?.attributes['lk.room_id']).toBe('RA');
    }
    expect(window?.attributes['lk.rtc.bytes']).toBe(777);
  });

  test('an old poll never reads or records under a later connection, whichever peer answers', async () => {
    vi.useRealTimers();
    const reads: Array<{ peer: string; resolve: (report: RTCStatsReport) => void }> = [];
    const peer = (name: string) => ({
      getStats: () =>
        new Promise<RTCStatsReport>((resolve) => {
          reads.push({ peer: name, resolve });
        }),
    });
    let trackCalls = 0;
    const scope = connectedScope(pipeline);
    const recorded = vi.spyOn(scope, 'recordPeerStats');
    vi.spyOn(scope, 'statsPollIntervalMs').mockReturnValue(5);
    const poller = new StatsPoller(scope, pipeline, {
      peers: () => [peer('publisher'), peer('subscriber')],
      tracks: () => {
        trackCalls += 1;
        return new Map([
          ['mst', { sid: `T${trackCalls}`, kind: 'audio', direction: 'inbound' } as const],
        ]);
      },
    });
    const empty = () => new Map() as unknown as RTCStatsReport;
    poller.start();
    await vi.waitFor(() => expect(reads).toHaveLength(1)); // the old poll's publisher read
    poller.stop();
    poller.start();
    reads[0].resolve(empty()); // answers late: dropped, and the old poll reads no further peer
    await sleep(20);
    expect(recorded).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(reads).toHaveLength(2)); // the new poll's publisher read
    reads[1].resolve(empty());
    await vi.waitFor(() => expect(reads).toHaveLength(3)); // then its subscriber read
    reads[2].resolve(empty());
    await vi.waitFor(() => expect(recorded).toHaveBeenCalledTimes(2));
    poller.stop(); // the next scheduled poll would add a fourth read
    expect(reads.slice(0, 3).map((r) => r.peer)).toEqual(['publisher', 'publisher', 'subscriber']);
    for (const call of recorded.mock.calls) expect(call[1].get('mst')?.sid).not.toBe('T1'); // a track map of the new poll, never the old
  });

  test('after the opt-out nothing is retained: no span buffer, attribute, identity, credential or timer', () => {
    mockFetch([]);
    const preSpan = new TelemetryScope(pipeline).start('lk.publish'); // a Room that never connected
    const scope = connectedScope(pipeline);
    scope.setRoom({ sid: 'RA', name: 'room' });
    scope.setAttribute('app.before', 'kept?');
    const span = scope.start('lk.publish', { attributes: { 'lk.track.kind': 'audio' } });
    span.step('early');
    // A Room whose join did not get an answer yet, with a publish from before `connect()`. The
    // app still holds the promise of that publish, so the span stays reachable.
    const joinToken = granted({ jti: 'pending-join' });
    const joining = new TelemetryScope(pipeline);
    const prejoin = joining.start('lk.publish');
    joining.connectStarted(CLOUD, joinToken);
    const pinOf = (of: TelemetrySpan) => (of as unknown as { owner: { pin?: object } }).owner.pin;
    expect(pinOf(prejoin)).toEqual({ token: joinToken }); // needed until the server answers
    // An attempt that got its answer keeps no token, opt-out or not.
    const answered = new TelemetryScope(pipeline);
    const early = answered.start('lk.publish');
    answered.connectStarted(CLOUD, granted({ jti: 'answered' }));
    answered.connectStep('join_recv');
    expect(pinOf(early)).toEqual({ accepted: true });
    const refusedJoin = new TelemetryScope(pipeline);
    const late = refusedJoin.start('lk.publish');
    refusedJoin.connectStarted(CLOUD, granted({ jti: 'refused' }));
    refusedJoin.connectEnded('error', 'ConnectionError');
    expect(pinOf(late)).toEqual({ accepted: false });
    const peek = () => (pipeline as unknown as { projects: Map<string, unknown> }).projects;
    expect(peek().size).toBe(1);
    /** The names of the maps and sets of a scope that hold something. */
    const filled = (room: TelemetryScope) =>
      Object.entries(room)
        .filter(([, value]) => (value instanceof Map || value instanceof Set) && value.size > 0)
        .map(([name]) => name);
    scope.subscribed({ sid: 'TR_before', kind: 'video' }); // a track that the Room knows at the opt-out
    expect(filled(scope).length).toBeGreaterThan(1);
    pipeline.disable();
    // No token and no project host is reachable from a span that the app still holds, through
    // any object.
    for (const held of [prejoin, early, late, span, preSpan]) {
      expect(reachableStrings(held).filter((text) => /eyJ|livekit\.cloud/.test(text))).toEqual([]);
    }
    expect(pinOf(prejoin)).toEqual({});
    expect(vi.getTimerCount()).toBe(0); // not even the upload pass that the last `setServer` asked for
    // purged: spans closed and emptied, identity, attributes and credentials gone
    expect(span.ended).toBe(true);
    const buffers = span as unknown as {
      events: unknown[];
      attributes: object;
      owner: { attributes: object };
    };
    expect(buffers.events).toEqual([]);
    expect(buffers.attributes).toEqual({});
    expect(buffers.owner.attributes).toEqual({});
    expect(scope.identity).toEqual({});
    expect(scope.host).toBeUndefined();
    expect(scope.attributes()['app.before']).toBeUndefined();
    expect(peek().size).toBe(0);
    // refused afterwards: nothing is taken, nothing starts
    scope.setServer(CLOUD, granted());
    scope.refreshToken(granted());
    pipeline.setServer(CLOUD, granted(), scope);
    scope.setRoom({ sid: 'RB' });
    scope.trackPublished('TR_pub');
    scope.setAttribute('app.after', 'v');
    expect(peek().size).toBe(0);
    expect(scope.host).toBeUndefined();
    expect(scope.identity).toEqual({});
    expect(scope.statsPollIntervalMs()).toBe(pipeline.statsWindowMs / 2);
    expect(scope.attributes()['app.after']).toBeUndefined();
    span.step('late');
    span.end('ok');
    preSpan.end('ok'); // a Room that never had a server is not reached by the purge: its calls do nothing
    const timers = vi.getTimerCount();
    // Every track call that a Room still makes after the opt-out, on a Room from before it and on
    // a new one: no timer, and no entry in any map or set of the scope.
    const report = new Map([
      ['in1', { id: 'in1', type: 'inbound-rtp', trackIdentifier: 'm', ssrc: 1, bytesReceived: 9 }],
    ]) as unknown as RTCStatsReport;
    for (const room of [scope, joining, new TelemetryScope(pipeline)]) {
      room.subscribeStarted({ sid: 'TR_1', kind: 'video' });
      room.subscribed({ sid: 'TR_2', kind: 'audio' });
      room.recordPeerStats(
        report,
        new Map([['m', { sid: 'TR_2', kind: 'audio', direction: 'inbound' }]]),
      );
      room.trackEnded('TR_2');
      room.trackEnded('TR_before'); // a track from before the opt-out
      room.trackEnded('TR_new', true);
      room.trackPublished('TR_pub');
      expect(filled(room)).toEqual([]);
    }
    expect(vi.getTimerCount()).toBe(timers);
    expect(scope.start('lk.publish').ended).toBe(true);
    expect(pipeline.stats()).toMatchObject({ queued: 0, cached: 0 });
  });

  test('a late timeout takes one last reading: media that a throttled page did not read yet is no timeout', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = connectedScope(pipeline);
    const report = new Map([
      ['i1', { id: 'i1', type: 'inbound-rtp', trackIdentifier: 'mst', bytesReceived: 100 }],
    ]) as unknown as RTCStatsReport;
    const poller = new StatsPoller(scope, pipeline, {
      peers: () => [{ getStats: () => Promise.resolve(report) }],
      tracks: () => new Map([['mst', { sid: 'TR_1', kind: 'video', direction: 'inbound' }]]),
    });
    poller.start();
    scope.subscribed({ sid: 'TR_1', kind: 'video' }, 'mst');
    // The page wakes after 30 s: the poll and the timeout run in one turn, the poll first. Its
    // answer lands after the timeout ran.
    vi.advanceTimersByTime(30_000);
    await vi.advanceTimersByTimeAsync(0);
    poller.stop();
    await pipeline.flush();
    const span = seen.find((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.subscribe');
    expect(span?.attributes).toMatchObject({ 'lk.outcome': 'ok' });
  });

  test('a subscribe without media times out after 30 s on the pipeline’s clock', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = connectedScope(pipeline);
    scope.subscribeStarted({ sid: 'TR_1', kind: 'video' });
    vi.advanceTimersByTime(30_000);
    await pipeline.flush();
    const span = seen.find((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.subscribe');
    expect(span?.attributes).toMatchObject({ 'lk.outcome': 'error', 'error.type': 'timed_out' });
    expect(span?.status).toBe(2);
  });

  test('the base logger gets the same line with or without the capture, and never the owner', () => {
    const base = getLogger('livekit-telemetry-args');
    const seen: unknown[][] = [];
    base.methodFactory =
      () =>
      (...args: unknown[]) => {
        seen.push(args);
      };
    base.setLevel('warn'); // rebuilds the methods
    const owned = getLogger('livekit-telemetry-args', () => ({
      room: 'r',
      [LOG_OWNER]: 'owner-1',
    }));
    setLogCapture(undefined);
    owned.warn('m', { a: 1 });
    const captured: unknown[] = [];
    setLogCapture((_level, msg, context) => captured.push(msg, context));
    owned.warn('m', { a: 1 });
    setLogCapture(() => {
      throw new Error('telemetry bug');
    });
    owned.error('e'); // a failing capture never breaks the log line
    setLogCapture(undefined);
    expect(seen).toEqual([
      ['m', { room: 'r', a: 1 }],
      ['m', { room: 'r', a: 1 }],
      ['e', { room: 'r' }],
    ]);
    expect(seen.map(([, context]) => Reflect.ownKeys(context as object).length)).toEqual([2, 2, 1]);
    expect(captured).toEqual(['m', { room: 'r', a: 1 }]);
  });

  test('a throwing log extension never turns a telemetry failure into an SDK exception', () => {
    const debug = log.debug;
    log.debug = () => {
      throw new Error('log extension down');
    };
    try {
      const failing = guarded({
        run() {
          throw new Error('telemetry bug');
        },
      });
      expect(() => failing.run()).not.toThrow();
    } finally {
      log.debug = debug;
    }
  });

  test('required connect checkpoints keep their order; a peer connection before the join is the optional early one', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const connect = async (steps: string[]) => {
      const scope = new TelemetryScope(pipeline);
      scope.connectStarted(CLOUD, granted());
      steps.forEach((step) => scope.connectStep(step));
      scope.connectEnded('ok');
      await pipeline.flush();
      const span = seen.pop() as SpanRecord;
      return span.events.map((e) => e.name);
    };
    // offer-with-join: the peer connection exists before the join response
    expect(await connect(['ws_open', 'signal', 'pc_created', 'join_recv', 'pc_connected'])).toEqual(
      ['ws_open', 'signal', 'early_pc_created', 'join_recv', 'pc_created', 'pc_connected'],
    );
    // the deferred path: created once the join is adopted
    expect(await connect(['ws_open', 'signal', 'join_recv', 'pc_created'])).toEqual([
      'ws_open',
      'signal',
      'join_recv',
      'pc_created',
    ]);
  });

  test('a new connection ends a reconnect in progress as cancelled and releases its hold', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    scope.connectEnded('ok');
    scope.reconnectAttempt('quick', ReconnectReason.RR_SIGNAL_DISCONNECTED);
    expect(scope.reconnecting).toBe(true);
    scope.connectStarted(CLOUD, granted());
    expect(scope.reconnecting).toBe(false);
    scope.connectEnded('ok');
    scope.emit('custom.after');
    await flushed(pipeline);
    const reconnect = seen.find(
      (r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.reconnect',
    );
    expect(reconnect?.attributes['lk.outcome']).toBe('cancelled');
    expect(pipeline.stats().cached).toBe(0); // its hold went with it
  });

  test('a warning during a publish points at the publish span, which itself nests under the open connect', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted(CLOUD, granted());
    const publish = scope.start('lk.publish', { parent: scope.uplink() });
    scope.log('warn', 'negotiation slow', 'livekit-participant');
    publish.end('ok');
    scope.connectEnded('ok');
    await flushed(pipeline);
    const line = seen.find(
      (r): r is LogRecord => r.kind === 'log' && r.body === 'negotiation slow',
    );
    expect(line?.spanId).toBe(publish.spanId);
    const connect = seen.find((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.connect');
    const span = seen.find((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.publish');
    expect(span?.parentSpanId).toBe(connect?.spanId);
  });

  test('attributes count stored keys only: the 65th is rejected whatever its name, __proto__ is a key like any other', () => {
    const scope = connectedScope(pipeline);
    for (let i = 0; i < 63; i += 1) scope.setAttribute(`app.k${i}`, 'v');
    const proto = '__proto__';
    scope.setAttribute(proto, 'proto');
    expect(Object.entries(scope.attributes()).find(([key]) => key === proto)?.[1]).toBe('proto');
    scope.setAttribute('constructor', 'over'); // the 65th key
    expect(Object.keys(scope.attributes())).not.toContain('constructor');
    expect(pipeline.stats()['dropped.invalid']).toBe(1);
    scope.setAttribute('app.k0', 'replaced'); // an existing key is not a new one
    expect(scope.attributes()['app.k0']).toBe('replaced');
  });

  test('a published track without a reading stops the fast polling after 30 s', () => {
    const scope = connectedScope(pipeline);
    scope.trackPublished('TR_1');
    expect(scope.statsPollIntervalMs()).toBe(1000);
    vi.advanceTimersByTime(30_001);
    expect(scope.statsPollIntervalMs()).toBe(pipeline.statsWindowMs / 2);
  });

  test('a failing publisher read does not cost the subscriber its reading', async () => {
    vi.useRealTimers();
    const scope = connectedScope(pipeline);
    const recorded = vi.spyOn(scope, 'recordPeerStats');
    vi.spyOn(scope, 'statsPollIntervalMs').mockReturnValue(5);
    const poller = new StatsPoller(scope, pipeline, {
      peers: () => [
        { getStats: () => Promise.reject(new Error('closed')) },
        { getStats: () => Promise.resolve(new Map() as unknown as RTCStatsReport) },
      ],
      tracks: () => new Map(),
    });
    poller.start();
    await vi.waitFor(() => expect(recorded).toHaveBeenCalled());
    poller.stop();
  });

  test('an encoder going CPU-limited stretches the cadence at once, and relief applies without a tick', () => {
    const scope = connectedScope(pipeline);
    const tracks = new Map([['mst', { sid: 'TR', kind: 'video', direction: 'outbound' } as const]]);
    const report = (cpu: number) =>
      new Map([
        [
          'o1',
          {
            id: 'o1',
            type: 'outbound-rtp',
            trackIdentifier: 'mst',
            bytesSent: 1,
            qualityLimitationDurations: { cpu, bandwidth: 0, other: 0 },
          },
        ],
      ]) as unknown as RTCStatsReport;
    expect(pipeline.statsWindowMs).toBe(60_000);
    scope.recordPeerStats(report(0), tracks);
    scope.recordPeerStats(report(1), tracks); // the CPU duration grew
    expect(pipeline.statsWindowMs).toBe(120_000);
    vi.advanceTimersByTime(60_001);
    expect(pipeline.statsWindowMs).toBe(60_000);
  });

  test('a window closes at its boundary on the pipeline clock, with no further reading', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = connectedScope(pipeline);
    const tracks = new Map([['mst', { sid: 'TR', kind: 'audio', direction: 'inbound' } as const]]);
    const report = new Map([
      ['in1', { id: 'in1', type: 'inbound-rtp', trackIdentifier: 'mst', bytesReceived: 100 }],
    ]) as unknown as RTCStatsReport;
    scope.recordPeerStats(report, tracks);
    vi.advanceTimersByTime(60_000);
    await pipeline.flush();
    const window = seen.find(
      (r): r is LogRecord => r.kind === 'log' && r.eventName === 'lk.rtc.stats.sample',
    );
    expect(window?.attributes['lk.rtc.window_ms']).toBeGreaterThanOrEqual(60_000);
    expect(window?.attributes['lk.rtc.bytes']).toBe(100);
  });

  test('counters keep layer history, gauges come only from readings inside the window, idle layers retire', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = connectedScope(pipeline);
    const tracks = new Map([['mst', { sid: 'TR', kind: 'video', direction: 'outbound' } as const]]);
    const layer = (rid: string, bytesSent: number, rtt: number) => [
      { id: `o-${rid}`, type: 'outbound-rtp', trackIdentifier: 'mst', rid, bytesSent },
      { id: `r-${rid}`, type: 'remote-inbound-rtp', localId: `o-${rid}`, roundTripTime: rtt },
    ];
    const asReport = (stats: object[]) =>
      new Map(stats.map((s) => [(s as { id: string }).id, s])) as unknown as RTCStatsReport;
    scope.recordPeerStats(asReport([...layer('h', 100, 0.5), ...layer('q', 50, 0.5)]), tracks);
    scope.closeWindows();
    scope.recordPeerStats(asReport(layer('h', 120, 0.01)), tracks); // q stopped: its bytes stay, its RTT does not
    scope.closeWindows();
    vi.advanceTimersByTime(180_001);
    scope.recordPeerStats(asReport(layer('h', 130, 0.01)), tracks); // q idle for 3 min: retired
    scope.closeWindows();
    await pipeline.flush();
    const windows = seen.filter(
      (r): r is LogRecord => r.kind === 'log' && r.eventName === 'lk.rtc.stats.sample',
    );
    expect(windows.map((w) => w.attributes['lk.rtc.bytes'])).toEqual([150, 170, 130]);
    expect(windows[0].attributes['lk.rtc.rtt_ms.max']).toBeCloseTo(500);
    expect(windows[1].attributes['lk.rtc.rtt_ms.max']).toBeCloseTo(10);
  });

  test('a connect accepted during a poll drops that poll’s readings', async () => {
    vi.useRealTimers();
    let resolveRead: ((report: RTCStatsReport) => void) | undefined;
    const scope = new TelemetryScope(pipeline);
    scope.connectStarted('wss://proj-a.livekit.cloud', granted({ jti: 'a' }));
    scope.connectEnded('ok');
    const recorded = vi.spyOn(scope, 'recordPeerStats');
    vi.spyOn(scope, 'statsPollIntervalMs').mockReturnValue(5);
    const poller = new StatsPoller(scope, pipeline, {
      peers: () => [
        {
          getStats: () =>
            new Promise<RTCStatsReport>((resolve) => {
              resolveRead = resolve;
            }),
        },
      ],
      tracks: () => new Map(),
    });
    poller.start();
    await vi.waitFor(() => expect(resolveRead).toBeDefined());
    const answer = resolveRead!;
    scope.connectStarted('wss://proj-b.livekit.cloud', granted({ jti: 'b' })); // superseding connect; the poller never stopped
    answer(new Map() as unknown as RTCStatsReport);
    await sleep(20);
    expect(recorded).not.toHaveBeenCalled();
    poller.stop();
  });

  test('a span or window opened before the Room had a project belongs to its first one, however late it ends', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = new TelemetryScope(pipeline);
    const early = scope.start('lk.publish'); // a pre-connect publish
    scope.connectStarted('wss://proj-a.livekit.cloud', granted({ jti: 'a' }));
    scope.connectEnded('ok');
    scope.setRoom({ sid: 'RA' });
    const tracks = new Map([['mst', { sid: 'TR', kind: 'audio', direction: 'inbound' } as const]]);
    const report = new Map([
      ['in1', { id: 'in1', type: 'inbound-rtp', trackIdentifier: 'mst', bytesReceived: 100 }],
    ]) as unknown as RTCStatsReport;
    scope.recordPeerStats(report, tracks); // a window under A
    scope.connectStarted('wss://proj-b.livekit.cloud', granted({ jti: 'b' })); // the Room is reused
    scope.connectEnded('ok');
    early.end('ok'); // finishes after the reuse: still A's
    await flushed(pipeline);
    const publish = seen.find((r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.publish');
    expect(publish?.host).toBe('proj-a.livekit.cloud');
    const window = seen.find(
      (r): r is LogRecord => r.kind === 'log' && r.eventName === 'lk.rtc.stats.sample',
    );
    expect(window?.host).toBe('proj-a.livekit.cloud'); // shipped when the new connect was accepted
    expect(window?.attributes['lk.room_id']).toBe('RA');
  });

  test('failed-delete markers follow the store: retired on eviction, bounded, gone at opt-out; an uploaded batch is never a loss', async () => {
    const calls = mockFetch(Array.from({ length: 5 }, () => ({ status: 200 })));
    const store = new MemoryStorage(1 << 20, 1); // one slot
    store.remove = () => {
      throw new Error('locked');
    };
    pipeline.storage = store;
    const scope = connectedScope(pipeline);
    scope.inCall = false;
    const markers = () => (pipeline as unknown as { deleting: Set<string> }).deleting;
    for (let i = 0; i < 3; i += 1) {
      scope.emit(`custom.${i}`);
      await pipeline.flush();
    }
    expect(calls).toHaveLength(3); // each batch once
    expect(markers().size).toBeLessThanOrEqual(1); // only the batch still in the store
    expect(pipeline.stats()['dropped.cache_full']).toBeUndefined(); // uploaded batches leaving the store are no loss
    pipeline.disable();
    expect(markers().size).toBe(0);
  });

  test('idle layer histories retire from the window timer, with no further reading', () => {
    const scope = connectedScope(pipeline);
    const tracks = new Map([['mst', { sid: 'TR', kind: 'video', direction: 'outbound' } as const]]);
    const report = new Map([
      ['o1', { id: 'o1', type: 'outbound-rtp', trackIdentifier: 'mst', rid: 'h', bytesSent: 1 }],
    ]) as unknown as RTCStatsReport;
    scope.recordPeerStats(report, tracks);
    scope.closeWindows();
    const layers = (scope as unknown as { layers: Map<string, unknown> }).layers;
    expect(layers.size).toBe(1);
    vi.advanceTimersByTime(180_001);
    expect(layers.size).toBe(0);
  });

  test('cadence relief moves the window boundaries at once', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    pipeline.deviceState({ thermal: 'critical' }); // ×4: windows would close at 240 s
    const scope = connectedScope(pipeline);
    const tracks = new Map([['mst', { sid: 'TR', kind: 'audio', direction: 'inbound' } as const]]);
    const report = new Map([
      ['in1', { id: 'in1', type: 'inbound-rtp', trackIdentifier: 'mst', bytesReceived: 100 }],
    ]) as unknown as RTCStatsReport;
    scope.recordPeerStats(report, tracks);
    vi.advanceTimersByTime(10_000);
    pipeline.deviceState({ thermal: 'nominal' }); // relief: the boundary is 60 s again
    vi.advanceTimersByTime(50_001);
    await pipeline.flush();
    const window = seen.find(
      (r): r is LogRecord => r.kind === 'log' && r.eventName === 'lk.rtc.stats.sample',
    );
    expect(window).toBeDefined();
  });

  test('a failing record inside the window timer never escapes', () => {
    const scope = connectedScope(pipeline);
    const tracks = new Map([['mst', { sid: 'TR', kind: 'audio', direction: 'inbound' } as const]]);
    const report = new Map([
      ['in1', { id: 'in1', type: 'inbound-rtp', trackIdentifier: 'mst', bytesReceived: 100 }],
    ]) as unknown as RTCStatsReport;
    scope.recordPeerStats(report, tracks);
    vi.spyOn(pipeline, 'record').mockImplementation(() => {
      throw new Error('pipeline bug');
    });
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
  });

  test('a Room’s queued pre-server records are resolved by its first server: self-hosted drops and counts them, nothing unassigned survives', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const scope = new TelemetryScope(pipeline);
    scope.emitCustom('early');
    scope.log('warn', 'early warning', 'livekit-room');
    scope.start('lk.publish').end('ok');
    expect(pipeline.stats().queued).toBe(3); // unassigned, waiting for the Room's first server
    const policy = pipeline.stats()['policy.no_ingest'] ?? 0;
    scope.connectStarted('ws://localhost:7880', 'no-token'); // the first server has no ingest
    expect(pipeline.stats().queued).toBe(0);
    expect(pipeline.stats()['policy.no_ingest']).toBe(policy + 3);
    new TelemetryScope(pipeline).emitCustom('other.early'); // another Room's, still unassigned
    scope.connectEnded('ok');
    scope.connectStarted('wss://proj-b.livekit.cloud', granted()); // a Cloud project later gets nothing of them
    scope.connectEnded('ok');
    await flushed(pipeline);
    const names = seen.map((r) => (r.kind === 'span' ? r.name : (r.eventName ?? r.body)));
    expect(names).not.toContain('custom.early');
    expect(names).not.toContain('early warning');
    expect(names).not.toContain('lk.publish');
    expect(names).not.toContain('custom.other.early'); // never adopted by this Room's server
    expect(names).toContain('lk.connect'); // B's own connect
  });

  test('an unavailable listing reconciles nothing: an accepted batch keeps its marker and is never re-sent', async () => {
    const calls = mockFetch([{ status: 200 }, { status: 200 }]);
    const store = new MemoryStorage(1 << 20, 1);
    store.remove = () => {
      throw new Error('locked');
    };
    let unavailable = false;
    const list = store.pending.bind(store);
    store.pending = () => {
      if (unavailable) throw new Error('io');
      return list();
    };
    pipeline.storage = store;
    const scope = connectedScope(pipeline);
    scope.emit('custom.once');
    await pipeline.flush(); // taken by the collector, deletion refused
    expect(calls).toHaveLength(1);
    unavailable = true;
    await pipeline.flush(); // nothing reconciled, nothing sent
    expect(pipeline.stats()['cache.list_errors']).toBe(1);
    unavailable = false;
    await pipeline.flush();
    expect(calls).toHaveLength(1); // the marker survived the outage
  });

  test('at the marker cap nothing new is sent: no live marker is ever evicted', async () => {
    const calls = mockFetch(Array.from({ length: 4 }, () => ({ status: 200 })));
    const store = new MemoryStorage(1 << 20, 10);
    const remove = store.remove.bind(store);
    store.remove = () => {
      throw new Error('locked');
    };
    pipeline.storage = store;
    (pipeline as unknown as { markerCap: number }).markerCap = 2;
    const scope = connectedScope(pipeline);
    scope.inCall = false;
    const markers = (pipeline as unknown as { deleting: Set<string> }).deleting;
    for (let i = 0; i < 3; i += 1) {
      scope.emit(`custom.${i}`);
      await pipeline.flush();
    }
    expect(calls).toHaveLength(2); // the third upload waits
    expect(markers.size).toBe(2);
    store.remove = remove; // deletions work again: markers retire, the held batch goes
    await pipeline.flush();
    expect(calls).toHaveLength(3);
    expect(markers.size).toBe(0);
  });

  test('a Room leaving applies cadence relief to the Rooms that stay', async () => {
    const seen: TelemetryRecord[] = [];
    pipeline.onBatch = (batch) => seen.push(...batch);
    mockFetch([]);
    const a = connectedScope(pipeline);
    const b = connectedScope(pipeline);
    const inbound = new Map([
      ['mst-b', { sid: 'TR_B', kind: 'audio', direction: 'inbound' } as const],
    ]);
    b.recordPeerStats(
      new Map([
        ['in1', { id: 'in1', type: 'inbound-rtp', trackIdentifier: 'mst-b', bytesReceived: 100 }],
      ]) as unknown as RTCStatsReport,
      inbound,
    );
    const outbound = new Map([
      ['mst-a', { sid: 'TR_A', kind: 'video', direction: 'outbound' } as const],
    ]);
    const cpu = (ms: number) =>
      new Map([
        [
          'o1',
          {
            id: 'o1',
            type: 'outbound-rtp',
            trackIdentifier: 'mst-a',
            bytesSent: 1,
            qualityLimitationDurations: { cpu: ms, bandwidth: 0, other: 0 },
          },
        ],
      ]) as unknown as RTCStatsReport;
    a.recordPeerStats(cpu(0), outbound);
    a.recordPeerStats(cpu(1), outbound); // A is CPU-limited: every window now closes at 120 s
    expect(pipeline.statsWindowMs).toBe(120_000);
    vi.advanceTimersByTime(10_000);
    a.disconnected(DisconnectReason.CLIENT_INITIATED); // A leaves: relief applies to B now, no tick needed
    expect(pipeline.statsWindowMs).toBe(60_000);
    vi.advanceTimersByTime(50_001);
    await pipeline.flush();
    const windows = seen.filter(
      (r): r is LogRecord => r.kind === 'log' && r.eventName === 'lk.rtc.stats.sample',
    );
    expect(windows.some((w) => w.attributes['lk.track_id'] === 'TR_B')).toBe(true);
  });

  test('an opt-out purges the configured host’s cache, whichever is set first', async () => {
    const stale = new MemoryStorage(1 << 20, 10);
    stale.put('000000000000001_000001_3_l_proj-abc.livekit.cloud', new Uint8Array([1, 2, 3]));
    configureTelemetryHost({ storage: stale });
    disableTelemetry();
    expect(stale.pending()).toEqual([]);
    // the other order: opting out first, the host configured afterwards
    const later = new MemoryStorage(1 << 20, 10);
    later.put('000000000000002_000001_3_l_proj-abc.livekit.cloud', new Uint8Array([1, 2, 3]));
    configureTelemetryHost({ storage: later });
    expect(later.pending()).toEqual([]);
    const calls = mockFetch([]);
    const room = telemetry.scope(); // a Room created after the opt-out
    room.setServer(CLOUD, granted());
    room.emit('custom.after');
    await telemetry.pipeline.flush(true);
    expect(telemetry.pipeline.disabled).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test('an answer that lands after the opt-out never refills the cache', async () => {
    vi.useRealTimers();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        requested = true;
        await held;
        return new Response('', { status: 413 }); // a split would write two halves
      }),
    );
    const scope = connectedScope(pipeline);
    scope.emit('custom.a');
    scope.emit('custom.b');
    const flush = pipeline.flush();
    await vi.waitFor(() => expect(requested).toBe(true));
    pipeline.disable();
    release();
    await flush;
    expect(pipeline.stats()).toMatchObject({ cached: 0, queued: 0 });
  });
});

test('a forced flush starts its request before it yields, uncompressed: a page hide gets no later turn', async () => {
  const pipeline = new Pipeline();
  connectedScope(pipeline).emit('custom.last');
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(''));
  vi.stubGlobal('fetch', fetchMock);
  const pass = pipeline.flush(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
  expect(headers['Content-Encoding']).toBeUndefined();
  await pass;
  offline();
});

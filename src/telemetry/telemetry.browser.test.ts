import { describe, expect, inject, test, vi } from 'vitest';
import { configureTelemetryHost, disableTelemetry, runtime as telemetry } from '.';
import { SignalClientEvent } from '../api/SignalClient';
import { getLogger } from '../logger';
import { Room } from '../room/Room';
import { RoomEvent } from '../room/events';
import { Track } from '../room/track/Track';
import type { LogRecord, SpanRecord, TelemetryRecord } from './otlp';

/**
 * The telemetry story, end to end in a real Chromium: a publisher and a subscriber on a real
 * `livekit-server --dev`, every batch sent to a real OTLP collector (the local LGTM stack when it
 * runs). The records are inspected twice: as they are cached, and as the collector got them (the
 * request bytes, read back, with the collector's own answer). Skips when either service is
 * unreachable (see `telemetrySetup.ts`).
 *
 *   pnpm test:e2e                                           # with the signal e2e suite
 *   pnpm vitest run --config vitest.telemetry.config.mts    # this story alone
 */
const { url, unavailable, publisherToken, refreshedToken, subscriberToken } = inject('telemetry');
// the collector, proxied through the page's origin by vitest.e2e.config.mts
const endpoint = `${location.origin}/__otlp`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const once = (room: Room, event: RoomEvent) =>
  new Promise<void>((resolve) => room.once(event, () => resolve()));

/** The fields of a protobuf message: varints as numbers, length-delimited fields as bytes. */
function* fields(bytes: Uint8Array): Generator<[number, number | Uint8Array]> {
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[at++];
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
  };
  while (at < bytes.length) {
    const tag = varint();
    const type = tag % 8;
    if (type === 0) yield [tag >> 3, varint()];
    else if (type === 2) {
      const length = varint();
      yield [tag >> 3, bytes.subarray(at, (at += length))];
    } else if (type === 1) at += 8;
    else if (type === 5) at += 4;
    else return;
  }
}

interface WireRecord {
  traceId: string;
  attributes: Record<string, unknown>;
  /** A span's name, and the names of its events in the order of the bytes. */
  name?: string;
  events: string[];
}

/**
 * One OTLP request as the collector got it: each log record or span with its trace id, its
 * attributes and (a span) its name and event names, read from the request bytes. Doubles are
 * skipped: the story compares none.
 */
function readOtlp(body: Uint8Array, kind: 'logs' | 'traces'): WireRecord[] {
  const text = (value: number | Uint8Array) => new TextDecoder().decode(value as Uint8Array);
  const [traceField, attributeField] = kind === 'logs' ? [9, 6] : [1, 9];
  const out: WireRecord[] = [];
  for (const [, resource] of fields(body)) {
    for (const [scopeField, scope] of fields(resource as Uint8Array)) {
      if (scopeField !== 2) continue;
      for (const [recordField, record] of fields(scope as Uint8Array)) {
        if (recordField !== 2) continue;
        const read: WireRecord = { traceId: '', attributes: {}, events: [] };
        for (const [field, value] of fields(record as Uint8Array)) {
          if (kind === 'traces' && field === 5) read.name = text(value);
          if (kind === 'traces' && field === 11) {
            for (const [part, name] of fields(value as Uint8Array))
              if (part === 2) read.events.push(text(name));
          }
          if (field === traceField) {
            read.traceId = Array.from(value as Uint8Array, (b) =>
              b.toString(16).padStart(2, '0'),
            ).join('');
          }
          if (field !== attributeField) continue;
          let key = '';
          for (const [part, inner] of fields(value as Uint8Array)) {
            if (part === 1) key = text(inner);
            else
              for (const [type, any] of fields(inner as Uint8Array))
                read.attributes[key] = type === 1 ? text(any) : type === 2 ? any === 1 : any;
          }
        }
        out.push(read);
      }
    }
  }
  return out;
}

/** A canvas and an oscillator: media that flows without a camera, a microphone or a permission. */
function mockMedia() {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 120;
  const paint2d = canvas.getContext('2d')!;
  let hue = 0;
  const paint = () => {
    hue = (hue + 7) % 360;
    paint2d.fillStyle = `hsl(${hue} 80% 50%)`;
    paint2d.fillRect(0, 0, canvas.width, canvas.height);
  };
  paint();
  const painter = setInterval(paint, 66);
  const audioContext = new AudioContext();
  const oscillator = audioContext.createOscillator();
  const destination = audioContext.createMediaStreamDestination();
  oscillator.connect(destination);
  oscillator.start();
  return {
    video: canvas.captureStream(15).getVideoTracks()[0],
    audio: destination.stream.getAudioTracks()[0],
    stop: () => {
      clearInterval(painter);
      oscillator.stop();
      audioContext.close().catch(() => {});
    },
  };
}

describe.skipIf(!!unavailable)('telemetry story', () => {
  test('one call reports every span, window and event, then opts out', async () => {
    configureTelemetryHost({ endpoint });
    const records: TelemetryRecord[] = [];
    telemetry.pipeline.onBatch = (batch) => records.push(...batch);
    const spans = (name: string) =>
      records.filter((r): r is SpanRecord => r.kind === 'span' && r.name === name);
    const events = (name: string) =>
      records.filter((r): r is LogRecord => r.kind === 'log' && r.eventName === name);
    const okSubscribes = () =>
      spans('lk.subscribe').filter((s) => s.attributes['lk.outcome'] === 'ok');
    const settle = async (what: string, condition: () => boolean, timeout = 20_000) => {
      const deadline = Date.now() + timeout;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await telemetry.pipeline.flush();
        await sleep(250);
      }
    };
    const setServer = vi.spyOn(telemetry.pipeline, 'setServer');
    const marker = `e2e-${Date.now()}`;

    // The wire: every request to the collector, read back from its bytes, with the collector's answer.
    const wire: Array<{ status: number; records: WireRecord[] }> = [];
    const send = window.fetch.bind(window);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await send(input, init);
      const target = String(input);
      if (target.startsWith(endpoint) && init?.body) {
        const sent = new Blob([init.body as BlobPart]).stream();
        const gzip = (init.headers as Record<string, string>)['Content-Encoding'] === 'gzip';
        const plain = gzip ? sent.pipeThrough(new DecompressionStream('gzip')) : sent;
        const body = new Uint8Array(await new Response(plain).arrayBuffer());
        const kind = target.endsWith('/logs') ? 'logs' : 'traces';
        wire.push({ status: response.status, records: readOtlp(body, kind) });
      }
      return response;
    });

    // connect, with a correlation attribute set before the first record
    const publisher = new Room();
    publisher.setTelemetryAttribute('app.call_id', marker);
    publisher.setTelemetryAttribute('lk.room_id', 'spoof'); // reserved: rejected, counted
    await publisher.connect(url, publisherToken);
    const media = mockMedia();
    await publisher.localParticipant.publishTrack(media.audio, {
      source: Track.Source.Microphone,
    });

    // a late joiner subscribes to the track the join announced, then to a later publish
    const subscriber = new Room();
    await subscriber.connect(url, subscriberToken);
    await settle('first media on the join-time subscribe', () => okSubscribes().length >= 1);
    await publisher.localParticipant.publishTrack(media.video, { source: Track.Source.Camera });
    await settle('first media on the published track', () => okSubscribes().length >= 2);

    // a manual unsubscribe / subscribe is a new intent
    const remote = Array.from(subscriber.remoteParticipants.values())[0];
    const microphone = remote.getTrackPublication(Track.Source.Microphone)!;
    const unsubscribed = once(subscriber, RoomEvent.TrackUnsubscribed);
    microphone.setSubscribed(false);
    await unsubscribed;
    microphone.setSubscribed(true);
    await settle('first media on the manual subscribe', () => okSubscribes().length >= 3);

    // both reconnect paths
    for (const scenario of ['resume-reconnect', 'full-reconnect'] as const) {
      const reconnected = once(publisher, RoomEvent.Reconnected);
      await publisher.simulateScenario(scenario);
      await reconnected;
    }
    await settle('both reconnect spans', () => spans('lk.reconnect').length >= 2);

    // a refreshed token, a different one, through the path the SFU's own refresh takes (it
    // arrives minutes later). The collector override sends no bearer, so the token on the wire is
    // covered by the unit tests and by the runs against a Cloud project.
    const servers = setServer.mock.calls.length;
    expect(refreshedToken).not.toBe(publisherToken);
    publisher.engine.client.emit(SignalClientEvent.TokenRefresh, refreshedToken);
    expect(setServer.mock.calls.length).toBe(servers + 1);
    expect(setServer.mock.calls[servers][1]).toBe(refreshedToken);

    // the app's event, an SDK warning, and the device state a browser cannot see
    publisher.emitTelemetryEvent('e2e.checkpoint', { step: 'reconnected' });
    publisher.emitTelemetryEvent('', {}); // invalid: counted, never sent
    // the Room's own logger: its line is the Room's by identity
    (publisher as unknown as { log: { warn: (message: string) => void } }).log.warn(
      'e2e: a warning for telemetry',
    );
    telemetry.pipeline.deviceState({
      thermal: 'serious',
      lowPower: true,
      memory: 'warning',
      networkType: 'cell',
      networkExpensive: true,
    });
    telemetry.pipeline.emit('lk.device.audio_route.changed', {
      'lk.device.audio_route.reason': 'new_device',
      'lk.device.audio_route.outputs': 'bluetooth',
    });
    telemetry.pipeline.emit('lk.device.audio.interruption', {
      'lk.device.audio.interruption': 'began',
    });
    // a capture failure is the Room's own event: it reaches telemetry through the Room's diagnostics
    publisher.localParticipant.diagnose?.({
      type: 'captureFailed',
      source: Track.Source.Camera,
      error: new DOMException('denied', 'NotAllowedError'),
    });

    // hang up: the open windows ship, the session summary goes with the last upload
    const publisherTrace = publisher.logOwner!;
    await sleep(1500); // one reading of the republished tracks, so that a window is open
    await telemetry.pipeline.flush(true);
    const sentBefore = wire.length;
    await publisher.disconnect();
    await subscriber.disconnect();
    media.stop();

    // a connect the server refuses, and one the app cancels while it is in flight
    await expect(new Room().connect(url, 'not-a-token')).rejects.toThrow();
    const aborted = new Room();
    const connecting = aborted.connect(url, subscriberToken);
    await new Promise<void>((resolve) =>
      aborted.once(RoomEvent.ConnectionStateChanged, () => resolve()),
    );
    await aborted.disconnect();
    await connecting.catch(() => {});
    await telemetry.pipeline.flush(true);

    console.log(
      `telemetry e2e: app.call_id=${marker} traces ${spans('lk.connect')
        .map((s) => s.traceId)
        .join(', ')}`,
    );

    // spans: two connects succeeded, one failed, one was cancelled
    const outcomes = spans('lk.connect').map((s) => s.attributes['lk.outcome']);
    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(2);
    expect(outcomes).toContain('error');
    expect(outcomes).toContain('cancelled');
    const failed = spans('lk.connect').find((s) => s.attributes['lk.outcome'] === 'error')!;
    expect(failed.status).toBe(2);
    expect(failed.attributes['error.type']).toBeTruthy();
    const connects = spans('lk.connect').filter((s) => s.attributes['lk.outcome'] === 'ok');
    for (const connect of connects) {
      expect(connect.attributes).toMatchObject({ 'lk.outcome': 'ok', 'lk.connect.attempt': 1 });
      const names = connect.events.map((e) => e.name);
      expect(names).toEqual(expect.arrayContaining(['pc_connected', 'room_connected']));
      // the required checkpoints, in SPEC's order
      const required = ['ws_open', 'signal', 'join_recv', 'pc_created'].map((s) =>
        names.indexOf(s),
      );
      expect(required.every((at, i) => at >= 0 && (i === 0 || at > required[i - 1]))).toBe(true);
    }
    // two publishes, both republished by the full reconnect
    const publishes = spans('lk.publish');
    expect(publishes.length).toBeGreaterThanOrEqual(4);
    expect(publishes.map((s) => s.attributes['lk.track_source'])).toEqual(
      expect.arrayContaining(['SOURCE_CAMERA', 'SOURCE_MICROPHONE']),
    );
    for (const publish of publishes) {
      expect(publish.attributes['lk.outcome']).toBe('ok');
      expect(publish.attributes['lk.track_id']).toMatch(/^TR_/);
      expect(publish.attributes['app.call_id']).toBe(marker);
    }
    for (const subscribe of okSubscribes()) {
      expect(subscribe.events.map((e) => e.name)).toEqual(['subscribed', 'first_media']);
      expect(subscribe.attributes['lk.pii.remote_participant_identity']).toBe('publisher');
    }
    // one span per cycle: a resume that turns into a restart is attempt 2 of the same span
    const reconnects = spans('lk.reconnect');
    expect(reconnects).toHaveLength(2);
    expect(reconnects.map((s) => s.attributes['lk.outcome'])).toEqual(['ok', 'ok']);
    expect(reconnects[0].events[0].name).toBe('attempt 1 quick');
    expect(reconnects[0].attributes['lk.reconnect.attempts']).toBe(reconnects[0].events.length);
    expect(reconnects[1].events.map((e) => e.name)).toEqual(['attempt 1 full']);
    expect(reconnects[1].attributes['lk.reconnect.mode']).toBe('full');
    expect(reconnects[0].attributes['lk.reconnect.reason']).toBe('signal_disconnected');

    // windows: both directions, both kinds, bytes flowing
    const windows = events('lk.rtc.stats.sample');
    const directions = new Set(windows.map((w) => w.attributes['lk.track.direction']));
    const kinds = new Set(windows.map((w) => w.attributes['lk.track.kind']));
    expect(directions).toEqual(new Set(['inbound', 'outbound']));
    expect(kinds).toEqual(new Set(['audio', 'video']));
    expect(windows.some((w) => Number(w.attributes['lk.rtc.bytes']) > 0)).toBe(true);

    // events
    const disconnects = events('lk.room.disconnected');
    const reasons = disconnects.map((d) => d.attributes['lk.disconnect_reason']);
    expect(reasons.filter((r) => r === 'CLIENT_INITIATED').length).toBeGreaterThanOrEqual(2);
    expect(reasons.length).toBeGreaterThanOrEqual(3); // the refused connect reports its own
    expect(disconnects.some((d) => d.attributes['app.call_id'] === marker)).toBe(true);
    expect(events('custom.e2e.checkpoint')[0].attributes).toMatchObject({
      step: 'reconnected',
      'app.call_id': marker,
      'lk.pii.room_name': publisher.name,
    });
    const warning = records.find(
      (r): r is LogRecord => r.kind === 'log' && r.body === 'e2e: a warning for telemetry',
    );
    expect(warning?.attributes).toMatchObject({
      'lk.log.source': 'sdk',
      'lk.log.logger': 'livekit-room',
      'lk.pii.room_name': publisher.name,
    });
    for (const name of [
      'lk.device.app_state.changed',
      'lk.device.network.changed',
      'lk.device.thermal.changed',
      'lk.device.low_power.changed',
      'lk.device.memory.changed',
      'lk.device.audio_route.changed',
      'lk.device.audio.interruption',
      'lk.device.capture.failed',
      'lk.telemetry.report',
    ]) {
      expect(events(name).length, name).toBeGreaterThanOrEqual(1);
    }
    expect(events('lk.device.capture.failed')[0].attributes).toMatchObject({
      'lk.device.capture.device': 'camera',
      'lk.device.capture.reason': 'permission_denied',
    });

    // The wire. The collector accepted every request, and what it got is what was cached.
    expect(wire.length).toBeGreaterThanOrEqual(2);
    expect(wire.map((request) => request.status).filter((status) => status !== 200)).toEqual([]);
    const received = wire.flatMap((request) => request.records);
    expect(received).toHaveLength(records.length);
    // the exact marker, on every record of the publisher's connection and on no other Room's
    const ofPublisher = received.filter((r) => r.traceId === publisherTrace);
    expect(ofPublisher.length).toBeGreaterThan(10);
    expect(ofPublisher.filter((r) => r.attributes['app.call_id'] !== marker)).toEqual([]);
    expect(
      received.filter((r) => r.traceId !== publisherTrace && 'app.call_id' in r.attributes),
    ).toEqual([]);
    // The spans as the collector got them: their names, and their events in order. The publisher
    // joined once and reconnected twice, a resume and then a restart.
    const sentSpans = (name: string) => ofPublisher.filter((r) => r.name === name);
    expect(sentSpans('lk.reconnect').map((span) => span.events)).toEqual(
      reconnects.map((span) => span.events.map((event) => event.name)),
    );
    expect(sentSpans('lk.reconnect')[0].events[0]).toBe('attempt 1 quick');
    expect(sentSpans('lk.reconnect')[1].events).toEqual(['attempt 1 full']);
    expect(sentSpans('lk.reconnect').map((span) => span.attributes['lk.outcome'])).toEqual([
      'ok',
      'ok',
    ]);
    const joined = sentSpans('lk.connect');
    expect(joined).toHaveLength(1);
    const steps = ['ws_open', 'signal', 'join_recv', 'pc_created'].map((step) =>
      joined[0].events.indexOf(step),
    );
    expect(steps.every((at, i) => at >= 0 && (i === 0 || at > steps[i - 1]))).toBe(true);
    expect(sentSpans('lk.publish').length).toBeGreaterThanOrEqual(4);
    // the disconnect's own uploads: the last window of each published track, shorter than a
    // whole window, then the disconnect record, all under the connection that just ended
    const last = wire
      .slice(sentBefore)
      .flatMap((request) => request.records)
      .filter((r) => r.traceId === publisherTrace);
    const lastWindows = last.filter(
      (r) =>
        r.attributes['otel.event.name'] === 'lk.rtc.stats.sample' &&
        r.attributes['lk.track.direction'] === 'outbound',
    );
    expect(new Set(lastWindows.map((w) => w.attributes['lk.track.kind']))).toEqual(
      new Set(['audio', 'video']),
    );
    for (const window of lastWindows) {
      expect(window.attributes['lk.rtc.samples']).toBeGreaterThanOrEqual(1);
      expect(window.attributes['lk.rtc.window_ms']).toBeLessThan(telemetry.pipeline.statsWindowMs);
      expect(window.attributes['lk.pii.participant_identity']).toBe('publisher');
    }
    const hangUp = last.filter((r) => r.attributes['otel.event.name'] === 'lk.room.disconnected');
    expect(hangUp.map((r) => r.attributes['lk.disconnect_reason'])).toEqual(['CLIENT_INITIATED']);

    // the collector took everything; the only losses are the two invalid app calls
    const stats = telemetry.pipeline.stats();
    console.log(`telemetry e2e stats ${JSON.stringify(stats)}`);
    expect(stats['uploads.sent']).toBeGreaterThanOrEqual(2);
    expect(stats['uploads.failed']).toBeUndefined();
    expect(Object.keys(stats).filter((key) => key.startsWith('dropped.'))).toEqual([
      'dropped.invalid',
    ]);
    expect(stats['dropped.invalid']).toBe(2);
    expect(stats.cached).toBe(0);

    // opt-out: in effect when it returns, nothing more leaves
    disableTelemetry();
    publisher.emitTelemetryEvent('after.opt.out');
    await telemetry.pipeline.flush(true);
    expect(telemetry.pipeline.disabled).toBe(true);
    expect(telemetry.pipeline.stats()['uploads.sent']).toBe(stats['uploads.sent']);
    expect(records.some((r) => r.kind === 'log' && r.eventName === 'custom.after.opt.out')).toBe(
      false,
    );
  }, 120_000);
});

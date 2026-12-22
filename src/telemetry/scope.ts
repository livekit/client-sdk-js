/**
 * One scope per Room: its trace id and attributes, its spans, its RTC windows and the two app
 * calls. A scope outlives its connections: `disconnected()` retires the connection (destination,
 * grant, identity, correlation attributes), and the Room's next connect starts from nothing.
 */
import { DisconnectReason, ReconnectReason } from '@livekit/protocol';
import {
  ATTR_LK_CONNECT_ATTEMPT,
  ATTR_LK_DEVICE_CAPTURE_DEVICE,
  ATTR_LK_DEVICE_CAPTURE_REASON,
  ATTR_LK_DISCONNECT_REASON,
  ATTR_LK_LOG_LOGGER,
  ATTR_LK_LOG_SOURCE,
  ATTR_LK_OUTCOME,
  ATTR_LK_PARTICIPANT_ID,
  ATTR_LK_PII_PARTICIPANT_IDENTITY,
  ATTR_LK_PII_REMOTE_PARTICIPANT_IDENTITY,
  ATTR_LK_PII_ROOM_NAME,
  ATTR_LK_RECONNECT_ATTEMPTS,
  ATTR_LK_RECONNECT_MODE,
  ATTR_LK_RECONNECT_REASON,
  ATTR_LK_ROOM_ID,
  ATTR_LK_RTC_BYTES,
  ATTR_LK_RTC_QUALITY_LIMITATION_CPU_MS,
  ATTR_LK_TRACK_DIRECTION,
  ATTR_LK_TRACK_ID,
  ATTR_LK_TRACK_KIND,
  ATTR_LK_TRACK_SOURCE,
  CHECKPOINT_EARLY_PC_CREATED,
  CHECKPOINT_FIRST_MEDIA,
  CHECKPOINT_JOIN_RECV,
  CHECKPOINT_PC_CREATED,
  CHECKPOINT_SUBSCRIBED,
  EVENT_LK_DEVICE_CAPTURE_FAILED,
  EVENT_LK_ROOM_DISCONNECTED,
  EVENT_LK_RTC_STATS_SAMPLE,
  type LkDeviceCaptureDevice,
  LkDisconnectReason,
  LkLogSource,
  type LkOutcome,
  type LkReconnectMode,
  type LkTrackKind,
  SPAN_LK_CONNECT,
  SPAN_LK_PUBLISH,
  SPAN_LK_RECONNECT,
  SPAN_LK_SUBSCRIBE,
} from '@livekit/protocol/semconv';
import log from '../logger';
import CriticalTimers from '../room/timers';
import { CAPTURE_REASONS, captureFailureReason } from './device';
import {
  type Attributes,
  type SeverityName,
  SpanKind,
  type SpanRecord,
  eventRecord,
  randomHex,
  unref,
} from './otlp';
import type { Pipeline } from './pipeline';
import { type Sample, StatsWindow, type TrackRef, foldLayers, peerSamples } from './webrtc';

/** The registry's `lk.outcome` values: a literal that the registry does not name does not compile. */
export type Outcome = LkOutcome;

export interface RoomIdentity {
  sid?: string;
  name?: string;
  participantSid?: string;
  participantIdentity?: string;
}

export interface SpanTrack {
  sid: string;
  kind: LkTrackKind;
  /** A registry value: `SOURCE_CAMERA`, `SOURCE_MICROPHONE`, … */
  source?: string;
  remoteIdentity?: string;
}

const SUBSCRIBE_TIMEOUT_MS = 30_000;
/** A layer with no reading for this long is retired, so the per-track state follows what is active. */
const LAYER_IDLE_MS = 180_000;
/** The attachments of one connection that a Room remembers: an entry per track and per media track of it. */
const MAX_SEEN = 1024;
/** A published track is polled every second for its first reading, for this long at most (the core's bound). */
const UNREAD_TIMEOUT_MS = 30_000;
const CPU_LIMITED_MS = 60_000;
const MAX_KEY_BYTES = 128;
const MAX_VALUE_BYTES = 1024;
const MAX_ATTRIBUTES = 64;

const utf8 = (text: string) => new TextEncoder().encode(text).length;
const validValue = (value: unknown) => typeof value === 'string' && utf8(value) <= MAX_VALUE_BYTES;

/**
 * The error categories that `error.type` can name: the SDK's error classes, the `DOMException`
 * names of a failed capture and of WebRTC calls, and the built-in error types that the SDK can
 * meet. The list is fixed, so no text that a caller puts in a `name` field is exported.
 */
const ERROR_TYPES = new Set([
  ...(
    'LiveKitError simulated ConnectionError DeviceUnsupportedError TrackInvalidError ' +
    'UnsupportedServer UnexpectedConnectionState NegotiationError PublishDataError ' +
    'PublishTrackError SignalRequestError DataStreamError SignalReconnectError ' +
    'InvalidAccessError InvalidModificationError InvalidStateError NotSupportedError ' +
    'OperationError TypeError RangeError SyntaxError'
  ).split(' '),
  ...Object.keys(CAPTURE_REASONS),
]);

/**
 * `error.type`: one of the known error categories, never a message (SPEC). Every other `Error` is
 * `Error`, whatever its `name` says: an app or a library can put any text there, on an SDK error
 * and on a `DOMException` too. A thrown string and every other value are `unknown`.
 */
export const errorType = (error: unknown) => {
  if (!(error instanceof Error)) return 'unknown';
  const { name } = error; // read once: a getter can answer differently the second time
  return ERROR_TYPES.has(name) ? name : 'Error';
};

/** A telemetry failure is reported at debug level — and a throwing log extension is swallowed too. */
export function diagnose(context: object) {
  try {
    log.debug('telemetry: dropped a failing call', context);
  } catch {
    // never into the SDK
  }
}

/** Nothing called from SDK code may throw into it: the pipeline fails open, never the Room. */
export function safe<T>(run: () => T, fallback: T): T {
  try {
    return run();
  } catch (error) {
    diagnose({ error });
    return fallback;
  }
}

/** Scheduled work runs inside the guard too: a timer callback never throws into the host. */
export const scheduled = (run: () => void) => () => safe(run, undefined);

/** Every method of a guarded object swallows its own failure: telemetry never throws into SDK or app code. */
export function guarded<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        try {
          return value.apply(t, args);
        } catch (error) {
          diagnose({ method: String(prop), error });
          return undefined;
        }
      };
    },
  });
}

/** A protocol enum value → SPEC's lowercase name (`RR_SIGNAL_DISCONNECTED` → `signal_disconnected`). */
export const enumName = (table: Record<number, string>, value: number, strip: RegExp) =>
  (table[value] ?? table[0]).replace(strip, '').toLowerCase();
export const reconnectReasonName = (reason = ReconnectReason.RR_UNKNOWN) =>
  enumName(ReconnectReason, reason, /^RR_/);
export const disconnectReasonName = (reason = DisconnectReason.UNKNOWN_REASON) =>
  enumName(DisconnectReason, reason, /_REASON$/);

/**
 * One join attempt, from `connect()` to the server's answer. The scope and every record of the
 * attempt share the object, so the answer reaches them all at once and no other attempt, whatever
 * token and host it presents. `accepted`: unset while the server did not answer, `true` after it
 * accepted the join, `false` after the join ended without that. `token`: only while the attempt
 * is open. The answer, and the opt-out, take it out of the object, so a span that an app still
 * holds keeps no credential.
 */
export interface Pin {
  token?: string;
  accepted?: boolean;
}

/** Who a record belongs to, fixed when a span opens: the project and the Room's identity of that connection. */
export interface Owner {
  host?: string;
  /** The capture-time decision: `true` a Cloud project, `false` a self-hosted server (never sent), `undefined` no server yet. */
  collects?: boolean;
  connection: number;
  attributes: Attributes;
  /** The join attempt that the record is part of: it waits for the answer, or goes out under that join's token only. */
  pin?: Pin;
}

export class TelemetrySpan {
  readonly spanId = randomHex(8);

  private readonly startMs = Date.now();

  private events: SpanRecord['events'] = [];

  private attributes: Attributes;

  ended = false;

  constructor(
    private scope: TelemetryScope,
    readonly name: string,
    private kind: number,
    attributes: Attributes,
    readonly owner: Owner,
    private parentSpanId?: string,
  ) {
    this.attributes = { ...attributes };
  }

  private get admits() {
    return !this.ended && this.scope.admits();
  }

  step(name: string) {
    if (this.admits) this.events.push({ name, timeMs: Date.now() });
  }

  has(step: string): boolean {
    return this.events.some((event) => event.name === step);
  }

  setAttribute(key: string, value: Attributes[string]) {
    if (this.admits) this.attributes[key] = value;
  }

  /** Ending twice is a no-op, as on every other platform. */
  end(outcome: Outcome = 'ok', error?: string) {
    if (this.ended) return;
    this.ended = true;
    this.scope.finish(this, {
      kind: 'span',
      name: this.name,
      spanKind: this.kind,
      traceId: this.scope.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      startMs: this.startMs,
      endMs: Date.now(),
      // Cancellation is `Unset` like success: only a failure is an error (SPEC).
      status: outcome === 'error' ? 2 : 0,
      attributes: { ...this.attributes, [ATTR_LK_OUTCOME]: outcome, 'error.type': error },
      events: this.events,
    });
  }

  /** A failure exports its type name only (SPEC): an exception's text can be anything, the app's data included. */
  fail(error: unknown) {
    this.end('error', errorType(error));
  }

  /** @internal The opt-out: closed without a record, every buffer emptied. */
  purge() {
    this.ended = true;
    this.events = [];
    this.attributes = {};
    this.owner.attributes = {};
    this.owner.host = undefined;
  }
}

export class TelemetryScope {
  readonly traceId = randomHex(16);

  /** The project this Room is routed to; `undefined` before connect, on a non-Cloud host, or under the collector override. */
  host?: string;

  /** `false` once a server is known that has no ingest: this Room's records are dropped at the door (SPEC). */
  collects?: boolean;

  /** This Room had a token with the observability grant under its current connection. */
  private granted = false;

  /** The join attempt until the server answers it: the token's claims are unverified text until then. */
  private pin?: Pin;

  /** Counts the stats reads that began: the logical clock that orders a read and a track's attachment. */
  private reads = 0;

  /**
   * What was attached in this connection: each track sid, and each sid with the id of a media
   * track of it (`?` for an attachment with no id).
   */
  private seen = new Set<string>();

  /** When the previous connection of this Room ended (`performance.now()`): what began before that is not this connection's. */
  private epoch = -1;

  /** Has a server and has not disconnected: the pipeline meters uploads while any Room is in a call. */
  inCall = false;

  /** A subscribe intent wants the next `getStats()` within a second; the Room's poller listens here. */
  onWake?: () => void;

  /** Takes a reading now, or joins the one in flight. Resolves when its answer is recorded. */
  onRead?: () => Promise<void>;

  /** The opt-out reached this Room: its poller stops now, not at its next timer. */
  onStop?: () => void;

  private purged = false;

  private serverUrl?: string;

  identity: RoomIdentity = {};

  /** Prototype-free, so `constructor` or `__proto__` are keys like any other (the core's rule). */
  private custom: Record<string, string> = Object.create(null);

  private connectSpan?: TelemetrySpan;

  private reconnectSpan?: TelemetrySpan;

  private reconnectAttempts = 0;

  /**
   * `attached`: the count of stats reads that began before the track was attached. Only a later
   * read can show this subscription's receiver.
   * `base`: only when an earlier receiver of the track can be in a report. The bytes of each
   * layer at its first reading after this attachment.
   */
  private pending = new Map<
    string,
    {
      span: TelemetrySpan;
      attached?: number;
      base?: Map<string, number>;
      deadline: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private windows = new Map<string, { ref: TrackRef; window: StatsWindow }>();

  /** Closes windows at their 60 s boundary on the pipeline's clock, whether or not another reading comes. */
  private windowTimer?: ReturnType<typeof setTimeout>;

  /** Every layer's last totals per track and direction, so a layer that stops reporting keeps counting (the core's rule); retired when idle. */
  private layers = new Map<string, Map<string, Sample & { at: number }>>();

  private lastCpuMs = new Map<string, number>();

  /** Published tracks without a reading yet → when to stop waiting: polled every second like a pending subscribe. */
  private unread = new Map<string, number>();

  /** An encoder was CPU-limited within the last minute: the cadence stretches ×2 (SPEC). */
  cpuLimitedUntil = 0;

  /** Bumped by every user connect: a span opened under an earlier connection keeps that owner. */
  connection = 0;

  private open = new Set<TelemetrySpan>();

  constructor(private pipeline: Pipeline) {}

  /**
   * Nothing is captured after the opt-out. A Room in a call is purged by the opt-out itself; any
   * other Room holds no timer, and drops what it still remembers here, at its first call after it.
   */
  admits(): boolean {
    if (this.pipeline.disabled && !this.purged) this.purge();
    return !this.pipeline.disabled;
  }

  /** A Room that is known to have no ingest opens no span, holds no upload and arms no timer. */
  private get idle(): boolean {
    return !this.admits() || this.collects === false;
  }

  private owner(): Owner {
    return {
      host: this.host,
      collects: this.collects,
      connection: this.connection,
      attributes: this.attributes(),
      pin: this.pin,
    };
  }

  /** The Room's identity is late-known (sid at join), so the current connection reads it live; an earlier one keeps its snapshot. */
  private ownerAttributes(owner: Owner): Attributes {
    return owner.connection === this.connection ? this.attributes() : owner.attributes;
  }

  attributes(): Attributes {
    return {
      'session.id': this.traceId,
      [ATTR_LK_ROOM_ID]: this.identity.sid,
      [ATTR_LK_PII_ROOM_NAME]: this.identity.name,
      [ATTR_LK_PARTICIPANT_ID]: this.identity.participantSid,
      [ATTR_LK_PII_PARTICIPANT_IDENTITY]: this.identity.participantIdentity,
      ...this.custom,
    };
  }

  /** The server URL and token the Room connects with — at connect, and again on every refresh and move (SPEC). */
  setServer(serverUrl: string, token: string) {
    if (!this.admits()) return; // no destination or credential is retained after the opt-out
    this.serverUrl = serverUrl;
    // A Room collects under a usable grant of its own only: a token that is expired or that the
    // collector refused opts nothing in, and another Room's grant on the same project never
    // counts. A refresh may drop the grant (today's SFU does) without withdrawing it.
    this.host = this.pipeline.setServer(serverUrl, token, this, this.granted, this.pin);
    this.granted ||= this.host !== undefined;
    this.collects = this.host !== undefined;
    this.inCall = true;
    this.pipeline.activate(this);
    // A span opened before this Room had any server takes its first one (SPEC), however
    // late it finishes — Cloud project or self-hosted alike; one opened under a server keeps that.
    const adopt = (owner: Owner) => {
      if (owner.collects !== undefined) return;
      owner.host = this.host;
      owner.collects = this.collects;
      owner.pin = this.host ? this.pin : undefined; // the collector override takes no token: nothing is pinned
    };
    this.open.forEach((span) => adopt(span.owner));
    this.onWake?.(); // a grant that arrives with a refresh starts the stats polling
  }

  /** A token that the server issued: the join was accepted. */
  refreshToken(token: string) {
    if (!this.serverUrl) return;
    this.accepted();
    this.setServer(this.serverUrl, token);
  }

  /** The server accepted the join token: what the join recorded is the project's, and the token can be its bearer. */
  private accepted() {
    const { pin } = this;
    if (!pin) return;
    this.pin = undefined;
    pin.accepted = true; // every record and open span of the attempt shares the object
    const { token } = pin;
    pin.token = undefined;
    if (this.serverUrl && token) this.setServer(this.serverUrl, token);
  }

  /**
   * The join ended before the server accepted its token. What it recorded goes out under that
   * token only, and this connection collects nothing more: no later record of it can travel
   * under another Room's bearer.
   */
  private abandon() {
    const { pin } = this;
    if (!pin) return;
    this.pin = undefined;
    pin.accepted = false; // a span of the attempt that ends later records nothing
    this.pipeline.abandon(pin);
    this.host = undefined;
    this.collects = false;
    this.granted = false;
  }

  setRoom(identity: RoomIdentity, replace?: boolean) {
    if (!this.admits()) return;
    this.identity = replace ? { ...identity } : { ...this.identity, ...identity };
  }

  /** The SDK owns these keys (SPEC): an app attribute can never set or replace one. */
  private validKey(key: string) {
    return (
      key.length > 0 &&
      utf8(key) <= MAX_KEY_BYTES &&
      !/^(lk|otel|code)\./.test(key) &&
      !['session.id', 'error.type', 'network.connection.type'].includes(key)
    );
  }

  /** `custom.<name>` under this Room; over the limits → rejected and counted, never truncated (SPEC). */
  emitCustom(name: string, attributes: Record<string, string> = {}) {
    const entries = Object.entries(attributes);
    const valid =
      name.length > 0 &&
      utf8(name) <= MAX_KEY_BYTES &&
      entries.length <= MAX_ATTRIBUTES &&
      entries.every(([key, value]) => this.validKey(key) && validValue(value));
    if (valid) this.emit(`custom.${name}`, attributes);
    else this.pipeline.count('dropped.invalid');
  }

  /** A correlation attribute for this Room's later records; `null` removes it. */
  setAttribute(key: string, value: string | null | undefined) {
    if (!this.admits()) return;
    const room = key in this.custom || Object.keys(this.custom).length < MAX_ATTRIBUTES; // own keys only: no prototype
    if (!this.validKey(key) || (value != null && !(validValue(value) && room))) {
      this.pipeline.count('dropped.invalid');
      return;
    }
    this.closeWindows(); // a window never mixes readings taken under two values (SPEC)
    if (value != null) this.custom[key] = value;
    else delete this.custom[key];
  }

  /** `hold`: the span owns the uplink while open (`lk.connect`, `lk.reconnect`), a soft hold on uploads. */
  start(
    name: string,
    options: {
      kind?: number;
      attributes?: Attributes;
      parent?: TelemetrySpan;
      hold?: boolean;
    } = {},
  ): TelemetrySpan {
    const parent = options.parent && !options.parent.ended ? options.parent : undefined;
    const span = new TelemetrySpan(
      this,
      name,
      options.kind ?? SpanKind.internal,
      options.attributes ?? {},
      this.owner(),
      parent?.spanId,
    );
    if (this.idle) {
      span.ended = true; // opted out or no ingest: handed out ended, so no hold, no buffer, no record
      return guarded(span);
    }
    this.open.add(span);
    if (options.hold) this.pipeline.hold(span, true);
    return guarded(span);
  }

  /** @internal */
  finish(span: TelemetrySpan, record: SpanRecord) {
    this.pipeline.hold(span, false);
    this.open.delete(span);
    if (!this.admits()) return;
    record.host = span.owner.host;
    record.attributes = { ...this.ownerAttributes(span.owner), ...record.attributes };
    this.pipeline.record(record, this, false, span.owner);
  }

  emit(eventName: string, attributes?: Attributes, severity?: SeverityName) {
    const owner = this.owner();
    const record = eventRecord(
      eventName,
      this.traceId,
      {
        ...owner.attributes,
        ...attributes,
      },
      severity,
    );
    this.pipeline.record(record, this, eventName === EVENT_LK_RTC_STATS_SAMPLE, owner);
  }

  /**
   * A getUserMedia / getDisplayMedia failure of this Room: it goes where the Room's records go, or
   * nowhere. `startedAt`: when the capture began, on the monotonic clock. A permission prompt can
   * outlive a connection, and a capture that began before the previous connection ended is not
   * this connection's failure. Core has no identity for this: it replaces its engine on a region
   * retry inside one `connect()`, and keeps the closed one after `disconnect()`.
   */
  captureFailed(error: unknown, device: LkDeviceCaptureDevice, startedAt = performance.now()) {
    if (startedAt <= this.epoch) {
      this.pipeline.count('dropped.unattributed');
      return;
    }
    this.emit(
      EVENT_LK_DEVICE_CAPTURE_FAILED,
      {
        [ATTR_LK_DEVICE_CAPTURE_DEVICE]: device,
        [ATTR_LK_DEVICE_CAPTURE_REASON]: captureFailureReason(error),
      },
      'warn',
    );
  }

  /** The open connect or reconnect span: what a publish nests under. */
  uplink(): TelemetrySpan | undefined {
    return [this.connectSpan, this.reconnectSpan].find((span) => span && !span.ended);
  }

  /** Where a warning belongs: the newest open publish, else the open connect or reconnect. */
  ambient(): TelemetrySpan | undefined {
    const publish = Array.from(this.open)
      .reverse()
      .find((span) => span.name === SPAN_LK_PUBLISH && !span.ended);
    return publish ?? this.uplink();
  }

  /** An SDK warning or error line filed under this Room (and its open span, when any). */
  log(severity: 'warn' | 'error', body: string, logger: string) {
    this.pipeline.record(
      {
        kind: 'log',
        timeMs: Date.now(),
        severity,
        body,
        attributes: {
          ...this.attributes(),
          [ATTR_LK_LOG_SOURCE]: LkLogSource.SDK,
          [ATTR_LK_LOG_LOGGER]: logger,
        },
        traceId: this.traceId,
        spanId: this.ambient()?.spanId,
        host: this.host,
      },
      this,
      false,
      this.owner(),
    );
  }

  /** A user-initiated connect: a fresh identity, the destination, one `lk.connect` span that holds uploads. */
  connectStarted(url: string, token: string) {
    // Whatever the previous connection still had open ships under that connection's owner; a poll
    // in flight is dropped (the poller compares `connection`).
    this.closeWindows();
    this.clearTrackHistory();
    this.abandon();
    if (this.inCall) this.epoch = performance.now();
    this.connection += 1;
    this.granted = false;
    this.setRoom({}, true);
    this.pin = { token };
    this.setServer(url, token);
    if (!this.host) this.pin = undefined; // no Cloud project (or the collector override): nothing to pin
    this.connectSpan?.end('cancelled');
    this.reconnectEnded('cancelled'); // a new connection supersedes a reconnect in progress
    this.pipeline.roomActive(this, true);
    this.connectSpan = this.start(SPAN_LK_CONNECT, {
      kind: SpanKind.client,
      attributes: { [ATTR_LK_CONNECT_ATTEMPT]: 1 },
      hold: true,
    });
  }

  /**
   * The required checkpoints keep SPEC's order: a peer connection created before the join response
   * (offer-with-join) is the optional `early_pc_created`, and `pc_created` is stamped when the join
   * is adopted, as Swift does.
   */
  connectStep(name: string) {
    const span = this.connectSpan;
    if (!span) return;
    if (name === CHECKPOINT_PC_CREATED && !span.has(CHECKPOINT_JOIN_RECV)) {
      span.step(CHECKPOINT_EARLY_PC_CREATED);
      return;
    }
    span.step(name);
    if (name !== CHECKPOINT_JOIN_RECV) return;
    this.accepted(); // the server answered the join: it took the token
    if (span.has(CHECKPOINT_EARLY_PC_CREATED)) span.step(CHECKPOINT_PC_CREATED);
  }

  /**
   * `error` is a reason name that telemetry chose, reported as `error.type` (`signal_close`,
   * `reconnect_failed`, a type name from `errorType`). It is never a thrown value.
   */
  connectEnded(outcome: Outcome, error?: string) {
    if (outcome === 'ok') this.accepted();
    this.connectSpan?.end(outcome, error);
    this.connectSpan = undefined;
    // A full reconnect that recovered the initial join ends with it: core reports no `reconnected`
    // for it, and an open reconnect span would hold uploads for the whole call.
    this.reconnectEnded(outcome, error);
    this.abandon();
    // A connect that ended without a server leaves no active Room. After a call,
    // `disconnected()` follows and emits its event first.
    if (outcome !== 'ok') this.pipeline.roomActive(this, false);
  }

  /** One `lk.reconnect` span per reconnect cycle; a resume that turns into a restart is the same cycle, one attempt later. */
  reconnectAttempt(mode: LkReconnectMode, reason?: ReconnectReason) {
    if (!this.reconnectSpan || this.reconnectSpan.ended) {
      this.reconnectAttempts = 0;
      this.reconnectSpan = this.start(SPAN_LK_RECONNECT, {
        kind: SpanKind.client,
        attributes: { [ATTR_LK_RECONNECT_REASON]: reconnectReasonName(reason) },
        hold: true,
      });
    }
    this.reconnectAttempts += 1;
    this.reconnectSpan.setAttribute(ATTR_LK_RECONNECT_MODE, mode);
    this.reconnectSpan.setAttribute(ATTR_LK_RECONNECT_ATTEMPTS, this.reconnectAttempts);
    this.reconnectSpan.step(`attempt ${this.reconnectAttempts} ${mode}`);
  }

  get reconnecting(): boolean {
    return this.reconnectSpan !== undefined && !this.reconnectSpan.ended;
  }

  reconnectEnded(outcome: Outcome, error?: string) {
    this.reconnectSpan?.end(outcome, error);
    this.reconnectSpan = undefined;
  }

  /** The intent to subscribe exists: autoSubscribe at publish or join, or a manual subscribe (SPEC: the core owns `lk.subscribe`). */
  subscribeStarted(track: SpanTrack) {
    if (this.idle || this.pending.has(track.sid)) return;
    const span = this.start(SPAN_LK_SUBSCRIBE, {
      attributes: {
        [ATTR_LK_TRACK_ID]: track.sid,
        [ATTR_LK_TRACK_KIND]: track.kind,
        [ATTR_LK_TRACK_SOURCE]: track.source,
        [ATTR_LK_PII_REMOTE_PARTICIPANT_IDENTITY]: track.remoteIdentity,
      },
    });
    // A throttled or frozen page runs this timer late, in one turn with the poll that would show
    // the media. So one last reading comes before the verdict.
    const end = scheduled(() => {
      const timedOut = scheduled(() => {
        if (this.pending.get(track.sid)?.span === span)
          this.endSubscribe(track.sid, 'error', 'timed_out');
      });
      const reading = this.onRead?.();
      if (reading) reading.then(timedOut, timedOut);
      else timedOut();
    });
    this.pending.set(track.sid, {
      span,
      deadline: Date.now() + SUBSCRIBE_TIMEOUT_MS,
      timer: unref(CriticalTimers.setTimeout(end, SUBSCRIBE_TIMEOUT_MS)),
    });
    this.onWake?.();
  }

  /** `media`: the id of the attached `MediaStreamTrack`, the key that matches a stats entry to the track. */
  subscribed(track: SpanTrack, media?: string) {
    this.subscribeStarted(track);
    const { sid } = track;
    const pending = this.pending.get(sid);
    if (!pending) return;
    pending.span.step(CHECKPOINT_SUBSCRIBED);
    pending.attached = this.reads;
    // A media track that is new for the publication cannot show an earlier receiver, because a
    // stats entry names its media track. Its first bytes count at once. The same id again, an
    // attachment with no id, and any attachment after one with no id can show the earlier
    // receiver: each takes a baseline.
    const again =
      this.seen.has(sid) && (!media || this.seen.has(sid + media) || this.seen.has(`${sid}?`));
    pending.base = again ? new Map() : undefined;
    this.seen.add(sid).add(sid + (media || '?'));
    // ponytail: a fixed bound, the first entry goes first. Its track is then a new track again.
    while (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value!);
  }

  subscribeFailed(sid: string, error: string) {
    this.endSubscribe(sid, 'error', error);
  }

  /**
   * The track's media is gone: its windows ship. `desired`: the app asked for the track again
   * meanwhile, so this late removal belongs to the earlier subscription and the pending subscribe
   * stays open.
   */
  trackEnded(sid: string, desired?: boolean) {
    const pending = this.pending.get(sid);
    if (pending && !desired) {
      const timedOut = Date.now() >= pending.deadline;
      this.endSubscribe(sid, timedOut ? 'error' : 'cancelled', timedOut ? 'timed_out' : undefined);
    }
    for (const key of this.windows.keys()) {
      if (key.startsWith(`${sid}:`)) this.closeWindow(key);
    }
    this.lastCpuMs.delete(sid);
    this.unread.delete(sid);
    this.layers.delete(`${sid}:inbound`);
    this.layers.delete(`${sid}:outbound`);
  }

  private endSubscribe(sid: string, outcome: Outcome, error?: string) {
    const pending = this.pending.get(sid);
    if (!pending) return;
    CriticalTimers.clearTimeout(pending.timer);
    this.pending.delete(sid);
    pending.span.end(outcome, error);
  }

  /** When the Room should poll `getStats()` next: every second while a subscribe awaits first media, else twice per window. */
  statsPollIntervalMs(): number {
    for (const [sid, until] of Array.from(this.unread))
      if (until <= Date.now()) this.unread.delete(sid);
    return this.pending.size > 0 || this.unread.size > 0 ? 1000 : this.pipeline.statsWindowMs / 2;
  }

  /** A local track was published: its first reading is wanted soon. */
  trackPublished(sid: string) {
    if (this.idle) return;
    this.unread.set(sid, Date.now() + UNREAD_TIMEOUT_MS);
    this.onWake?.();
  }

  /** A `getStats()` call begins now. Its number orders it against what happens until its answer lands. */
  readStarted() {
    return (this.reads += 1);
  }

  /** `read`: what `readStarted()` returned when the `getStats()` call began. An answer can land long after that. */
  recordPeerStats(
    report: RTCStatsReport,
    tracks: Map<string, TrackRef>,
    read = this.readStarted(),
  ) {
    if (this.idle) return;
    const now = Date.now();
    for (const { ref, layers } of peerSamples(report, tracks).values()) {
      const key = `${ref.sid}:${ref.direction}`;
      const pending = ref.direction === 'inbound' ? this.pending.get(ref.sid) : undefined;
      if (pending) {
        // While a subscribe waits for its media, a reading is this subscription's only when the
        // read began after the track was attached: the generation is taken at the start of the
        // read, not at its answer. Anything else shows the earlier subscription's receiver, and
        // it changes nothing: no history, no window, no first media.
        if (pending.attached === undefined || read <= pending.attached) continue;
        // After an earlier attachment with the same media track id, a report can still list the
        // earlier receiver, with every byte that it got up to its end. No total tells the two
        // receivers apart. So each layer gets a baseline at its first reading after the
        // attachment, and only growth past that baseline is this subscription's media. A total
        // below the baseline is a new counter, and it becomes the baseline.
        const { base } = pending;
        if (base) {
          layers.forEach(({ counters }, layer) => {
            const bytes = counters[ATTR_LK_RTC_BYTES] ?? 0;
            if (bytes > (base.get(layer) ?? Infinity)) return;
            base.set(layer, bytes);
            layers.delete(layer);
          });
        }
        if (layers.size === 0) continue;
      }
      const known = this.layers.get(key) ?? new Map<string, Sample & { at: number }>();
      layers.forEach((reading, layer) => known.set(layer, Object.assign(reading, { at: now })));
      this.layers.set(key, known);
      const sample = foldLayers(known, layers);
      let entry = this.windows.get(key);
      if (!entry) {
        entry = { ref, window: new StatsWindow() };
        this.windows.set(key, entry);
        this.armWindows();
      }
      entry.window.add(sample);
      this.unread.delete(ref.sid);
      // First media is media of this reading, on a layer that is this subscription's.
      if (pending && Array.from(layers.values()).some((r) => r.counters[ATTR_LK_RTC_BYTES])) {
        pending.span.step(CHECKPOINT_FIRST_MEDIA);
        this.endSubscribe(ref.sid, 'ok');
      }
      const cpuMs = sample.counters[ATTR_LK_RTC_QUALITY_LIMITATION_CPU_MS];
      if (cpuMs !== undefined) {
        const last = this.lastCpuMs.get(ref.sid);
        if (last !== undefined && cpuMs > last) {
          this.cpuLimitedUntil = now + CPU_LIMITED_MS;
          this.pipeline.applyCadence(); // the stretch applies now; the pipeline times the relief
        }
        this.lastCpuMs.set(ref.sid, cpuMs);
      }
    }
  }

  private clearTrackHistory() {
    this.layers.clear();
    this.seen.clear();
    this.unread.clear();
    this.lastCpuMs.clear();
  }

  private armWindows() {
    CriticalTimers.clearTimeout(this.windowTimer);
    this.windowTimer = undefined;
    let due = Infinity;
    for (const { window } of this.windows.values()) {
      due = Math.min(due, window.started + this.pipeline.statsWindowMs);
    }
    for (const known of this.layers.values()) {
      for (const { at } of known.values()) due = Math.min(due, at + LAYER_IDLE_MS);
    }
    if (due === Infinity) return;
    const wait = Math.max(0, due - Date.now());
    this.windowTimer = unref(
      CriticalTimers.setTimeout(
        scheduled(() => this.closeDue()),
        wait,
      ),
    );
  }

  /** @internal The cadence factor changed: the windows' boundaries and the next poll move with it. */
  cadenceChanged() {
    this.armWindows();
    this.onWake?.();
  }

  /** Windows past their boundary ship; layer histories idle for 3 min retire — on the timer, no reading needed. */
  private closeDue() {
    const now = Date.now();
    for (const [key, { window }] of Array.from(this.windows)) {
      if (now - window.started >= this.pipeline.statsWindowMs) this.closeWindow(key);
    }
    for (const [key, known] of Array.from(this.layers)) {
      for (const [layer, { at }] of Array.from(known)) {
        if (now - at >= LAYER_IDLE_MS) known.delete(layer);
      }
      if (known.size === 0) this.layers.delete(key);
    }
    this.armWindows();
  }

  closeWindows() {
    for (const key of Array.from(this.windows.keys())) this.closeWindow(key);
    this.armWindows(); // nothing left: the timer goes
  }

  private closeWindow(key: string) {
    const entry = this.windows.get(key);
    if (!entry) return;
    this.windows.delete(key);
    if (entry.window.samples === 0) return;
    this.emit(EVENT_LK_RTC_STATS_SAMPLE, {
      [ATTR_LK_TRACK_ID]: entry.ref.sid,
      [ATTR_LK_TRACK_KIND]: entry.ref.kind,
      [ATTR_LK_TRACK_DIRECTION]: entry.ref.direction,
      ...entry.window.attributes(),
    });
  }

  /** The Room left connected for good — never on a reconnect. `gaveUp`: the engine stopped reconnecting. */
  disconnected(reason = DisconnectReason.UNKNOWN_REASON, gaveUp?: boolean) {
    // The protobuf names are the registry's values; the client giving up has one of its own.
    const name = gaveUp
      ? LkDisconnectReason.RECONNECT_FAILED
      : (DisconnectReason[reason] ?? LkDisconnectReason.UNKNOWN_REASON);
    for (const sid of Array.from(this.pending.keys())) this.trackEnded(sid);
    this.closeWindows();
    this.clearTrackHistory();
    this.cpuLimitedUntil = 0;
    this.armWindows(); // nothing left to time: the idle timer goes too
    this.emit(
      EVENT_LK_ROOM_DISCONNECTED,
      { [ATTR_LK_DISCONNECT_REASON]: name },
      name === LkDisconnectReason.CLIENT_INITIATED ? 'info' : 'warn',
    );
    this.inCall = false;
    this.pipeline.roomActive(this, false);
    this.pipeline.forget(this);
    this.retire();
    this.pipeline.flush().catch(() => {});
  }

  /**
   * The connection is over and its last records are queued under its owner. Nothing of it stays
   * authoritative: a late token refresh finds no server, and an app event between two calls
   * belongs to the next connection, like one before the first connect. A span that is still open
   * keeps the identity it had.
   */
  private retire() {
    this.abandon();
    this.epoch = performance.now();
    const attributes = this.attributes();
    this.open.forEach((span) => {
      if (span.owner.connection === this.connection) span.owner.attributes = attributes;
    });
    this.connection += 1;
    this.clearIdentity();
  }

  private clearIdentity() {
    this.serverUrl = undefined;
    this.host = undefined;
    this.collects = undefined;
    this.granted = false;
    this.identity = {};
    this.custom = Object.create(null);
  }

  /** The opt-out: every timer stopped, every open span closed and emptied, no identity, destination or attribute retained. */
  purge() {
    this.purged = true;
    this.onStop?.();
    for (const pending of this.pending.values()) CriticalTimers.clearTimeout(pending.timer);
    this.pending.clear();
    CriticalTimers.clearTimeout(this.windowTimer);
    this.windowTimer = undefined;
    this.cpuLimitedUntil = 0;
    this.windows.clear();
    this.clearTrackHistory();
    this.clearIdentity();
    if (this.pin) this.pin.token = undefined; // an open span of the attempt shares the object
    this.pin = undefined;
    this.inCall = false;
    for (const span of this.open) {
      span.purge();
      this.pipeline.hold(span, false);
    }
    this.open.clear();
    this.connectSpan = undefined;
    this.reconnectSpan = undefined;
  }
}

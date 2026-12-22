/**
 * The process-wide pipeline: one queue, a write-ahead cache of batches, one request in flight, and
 * SPEC's upload policy — telemetry never wins over media. Each record is stamped with its project
 * when captured and never re-routed; each project keeps its own token, pause and silence.
 */
import {
  ATTR_LK_TELEMETRY_CACHE_BATCHES,
  type ATTR_LK_TELEMETRY_CACHE_DELETE_ERRORS,
  type ATTR_LK_TELEMETRY_CACHE_LIST_ERRORS,
  type ATTR_LK_TELEMETRY_CACHE_READ_ERRORS,
  type ATTR_LK_TELEMETRY_CACHE_WRITE_ERRORS,
  type ATTR_LK_TELEMETRY_DROPPED_CACHE_ERROR,
  type ATTR_LK_TELEMETRY_DROPPED_CACHE_FULL,
  type ATTR_LK_TELEMETRY_DROPPED_CORRUPT,
  type ATTR_LK_TELEMETRY_DROPPED_EXPIRED,
  type ATTR_LK_TELEMETRY_DROPPED_INVALID,
  type ATTR_LK_TELEMETRY_DROPPED_OVERSIZED,
  type ATTR_LK_TELEMETRY_DROPPED_QUEUE_FULL,
  type ATTR_LK_TELEMETRY_DROPPED_RATE_LIMITED,
  type ATTR_LK_TELEMETRY_DROPPED_REJECTED,
  type ATTR_LK_TELEMETRY_DROPPED_UNATTRIBUTED,
  type ATTR_LK_TELEMETRY_HOLDS_CAPPED,
  type ATTR_LK_TELEMETRY_UPLOADS_BYTES,
  type ATTR_LK_TELEMETRY_UPLOADS_FAILED,
  type ATTR_LK_TELEMETRY_UPLOADS_SENT,
  type ATTR_LK_TELEMETRY_UPLOADS_TIMEOUTS,
  type ATTR_LK_TELEMETRY_UPLOADS_UNAUTHORIZED,
  EVENT_LK_TELEMETRY_REPORT,
} from '@livekit/protocol/semconv';
import log from '../logger';
import CriticalTimers from '../room/timers';
import { type DeviceState, cadenceFactor, changes, softHold } from './device';
import {
  type Attributes,
  type LogRecord,
  type SeverityName,
  type TelemetryRecord,
  encode,
  eventRecord,
  randomHex,
  rejectedRecords,
  unref,
} from './otlp';
import { type Owner, type Pin, type TelemetryScope, scheduled } from './scope';
import {
  type BatchMeta,
  MemoryStorage,
  type TelemetryStorage,
  WriteAheadCache,
  batchId,
  decodeBatch,
  encodeBatch,
  parseBatchId,
} from './storage';
import {
  type Answer,
  EXPORT_TIMEOUT_MS,
  backoffMs,
  classify,
  cloudHost,
  ingestUrl,
  post,
  readToken,
} from './transport';

export const FLUSH_INTERVAL_MS = 60_000;
export const STATS_WINDOW_MS = 60_000;
const MAX_QUEUE = 2048;
const MAX_BATCH = 512;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_BATCHES = 512;
/** A request never carries more than this much encoded protobuf (SPEC); a bigger batch is halved like a 413. */
const MAX_BATCH_BYTES = 1024 * 1024;
/** Failed-delete markers at most: the combined store bound (the store's batches plus the memory fallback's). */
const MAX_DELETING = 2 * MAX_CACHE_BATCHES;
/** While a Room is in a call, a backlog replays at this many requests per interval (SPEC budget). */
const MAX_BATCHES_PER_UPLOAD = 4;
const HOLD_CAP_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The self-report: the local counters that the registry names. A counter `key` is reported as
 * the attribute `lk.telemetry.key`.
 */
const REPORTED = [
  'cache.delete_errors',
  'cache.list_errors',
  'cache.read_errors',
  'cache.write_errors',
  'dropped.cache_error',
  'dropped.cache_full',
  'dropped.corrupt',
  'dropped.expired',
  'dropped.invalid',
  'dropped.oversized',
  'dropped.queue_full',
  'dropped.rate_limited',
  'dropped.rejected',
  'dropped.unattributed',
  'holds.capped',
  'uploads.bytes',
  'uploads.failed',
  'uploads.sent',
  'uploads.timeouts',
  'uploads.unauthorized',
] as const;
/** The generated registry names of those attributes: a derived name that is not one of them fails the build. */
type Reported =
  | typeof ATTR_LK_TELEMETRY_CACHE_DELETE_ERRORS
  | typeof ATTR_LK_TELEMETRY_CACHE_LIST_ERRORS
  | typeof ATTR_LK_TELEMETRY_CACHE_READ_ERRORS
  | typeof ATTR_LK_TELEMETRY_CACHE_WRITE_ERRORS
  | typeof ATTR_LK_TELEMETRY_DROPPED_CACHE_ERROR
  | typeof ATTR_LK_TELEMETRY_DROPPED_CACHE_FULL
  | typeof ATTR_LK_TELEMETRY_DROPPED_CORRUPT
  | typeof ATTR_LK_TELEMETRY_DROPPED_EXPIRED
  | typeof ATTR_LK_TELEMETRY_DROPPED_INVALID
  | typeof ATTR_LK_TELEMETRY_DROPPED_OVERSIZED
  | typeof ATTR_LK_TELEMETRY_DROPPED_QUEUE_FULL
  | typeof ATTR_LK_TELEMETRY_DROPPED_RATE_LIMITED
  | typeof ATTR_LK_TELEMETRY_DROPPED_REJECTED
  | typeof ATTR_LK_TELEMETRY_DROPPED_UNATTRIBUTED
  | typeof ATTR_LK_TELEMETRY_HOLDS_CAPPED
  | typeof ATTR_LK_TELEMETRY_UPLOADS_BYTES
  | typeof ATTR_LK_TELEMETRY_UPLOADS_FAILED
  | typeof ATTR_LK_TELEMETRY_UPLOADS_SENT
  | typeof ATTR_LK_TELEMETRY_UPLOADS_TIMEOUTS
  | typeof ATTR_LK_TELEMETRY_UPLOADS_UNAUTHORIZED;
const reportedAs = (key: (typeof REPORTED)[number]): Reported => `lk.telemetry.${key}`;
/** A server URL's origin, for the local log: never its path, query or credentials. */
const originOf = (serverUrl: string) => {
  try {
    return new URL(serverUrl).host;
  } catch {
    return 'invalid';
  }
};
/** A hard hold: the browser says it has no network. */
const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;
const FLOOD_LIMIT = 300;
const FLOOD_WINDOW_MS = 10 * 60_000;
/** Distinct projects and distinct non-Cloud origins a long-lived process remembers. */
const MAX_PROJECTS = 32;

interface Project {
  token?: string;
  expiresAt?: number;
  /** `false` after a first token without the grant: the project never opted in. */
  granted?: boolean;
  pausedUntil: number;
  failures: number;
  /** `process` after the owner's opt-out answer; `token` after a 404, until a different usable token. */
  silent?: 'process' | 'token';
  /** The token that was current when the collector answered 404: seeing it again lifts nothing. */
  silentToken?: string;
}

export class Pipeline {
  readonly processTraceId = randomHex(16);

  resource: Attributes = {};

  private cache: TelemetryStorage = new MemoryStorage(MAX_CACHE_BYTES, MAX_CACHE_BATCHES);

  /** A host's store gets a bounded memory fallback for the batches it refuses (SPEC: kept in memory, counted as write errors). */
  set storage(store: TelemetryStorage) {
    this.cache = new WriteAheadCache(store, MAX_CACHE_BYTES, MAX_CACHE_BATCHES, () =>
      this.count('cache.write_errors'),
    );
  }

  get storage(): TelemetryStorage {
    return this.cache;
  }

  /** Local e2e runs point everything here (the `LK_TELEMETRY_ENDPOINT` of the native cores): no Cloud rules, no tokens. */
  endpoint?: string;

  /** Called each time a Room is routed to an ingest: the process-wide work starts with the first. */
  onIngest?: () => void;

  /** Test tap: every batch as it is cached. */
  onBatch?: (records: TelemetryRecord[]) => void;

  /** Rooms in a call, held strongly: they meter uploads and drive the cadence. */
  readonly scopes = new Set<TelemetryScope>();

  /**
   * Rooms from the start of a connect until `lk.room.disconnected` or a connect that failed. The
   * device state events are emitted only while there is one (SPEC "Device state events").
   */
  private active = new Set<TelemetryScope>();

  /** Batches the collector took but the store would not delete yet: never sent again, deleted at the next chance. */
  private deleting = new Set<string>();

  /** The opt-out: every capture path reads it, so nothing is registered or captured after it. */
  disabled = false;

  /**
   * `owner` is the trace id of the record's Room, never the Room: a queued record retains nothing.
   * `pin`: the join attempt that made the record, while the server did not accept that join yet.
   * The record waits for the answer, and goes out under the token of that join only when the
   * join never gets one.
   */
  private queue: Array<{ record: TelemetryRecord; owner?: string; pin?: Pin }> = [];

  /** Cached batch → the only token it may go out under (a join that the server never accepted). */
  private pinned = new Map<string, string>();

  /**
   * Tokens the collector refused → their expiry: never sent again, never forgotten before it. It
   * is kept apart from the projects, so that forgetting a project never forgets a refusal.
   */
  private refusedTokens = new Map<string, number>();

  /** At this many markers nothing new is sent: an accepted batch is never forgotten to make room. */
  private markerCap = MAX_DELETING;

  /** Times the next CPU-limited expiry, so cadence relief never waits for a tick. */
  private relief?: ReturnType<typeof setTimeout>;

  /**
   * The batches that the store could not split after a 413. Each waits for the next pass of the
   * upload timer. A local shortage is not an answer about the project, so only that batch waits.
   */
  private scarce = new Set<string>();

  /** Set by the upload timer: the next pass that starts asks the batches of `scarce` again. */
  private due = false;

  /** The upload pass that `wake()` asked for and that did not run yet. */
  private waking?: ReturnType<typeof setTimeout>;

  private wakingAt = 0;

  /** The last pass stopped at a hold or offline: the end of that block asks for a pass. */
  private stalled = false;

  private projects = new Map<string, Project>();

  private latestHost?: string;

  private warned = new Set<string>();

  private timer?: ReturnType<typeof setInterval>;

  private flushing?: Promise<void>;

  private inFlight?: AbortController;

  private allowance = MAX_BATCHES_PER_UPLOAD;

  private holds = new Set<object>();

  private holdSince = 0;

  private device: DeviceState = {};

  private cadence = 1;

  private counters: Record<string, number> = {};

  private reported: Record<string, number> = {};

  private reportDue = false;

  private floodCounts = [0, 0];

  private floodWindowStart = 0;

  private sequence = 0;

  /** SPEC's cadence factor right now: the device state × an encoder CPU-limited within the minute, capped at 4. */
  get factor(): number {
    const now = Date.now();
    const cpu = Array.from(this.scopes).some((scope) => scope.cpuLimitedUntil > now) ? 2 : 1;
    return Math.min(4, cadenceFactor(this.device) * cpu);
  }

  get statsWindowMs() {
    return STATS_WINDOW_MS * this.factor;
  }

  start() {
    if (this.timer || this.disabled) return;
    this.timer = unref(
      CriticalTimers.setInterval(() => this.tick(), FLUSH_INTERVAL_MS * this.cadence),
    );
  }

  stop() {
    CriticalTimers.clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick() {
    this.due = true;
    this.allowance = MAX_BATCHES_PER_UPLOAD;
    this.applyCadence();
    this.flush().catch(() => {});
  }

  /** @internal */
  count(key: string, by = 1) {
    this.counters[key] = (this.counters[key] ?? 0) + by;
    if (!key.startsWith('uploads.sent') && key !== 'uploads.bytes') this.reportDue = true;
  }

  emit(eventName: string, attributes?: Attributes, severity?: SeverityName) {
    this.record(
      eventRecord(
        eventName,
        this.processTraceId,
        {
          'session.id': this.processTraceId,
          ...attributes,
        },
        severity,
      ),
    );
  }

  /**
   * @internal Discrete events are rationed (SPEC flood guard); stats windows and the report are
   * exempt. A record keeps the decision stamped on its owner when it opened: a self-hosted owner's
   * record is dropped here and counted (a policy loss, local only — SPEC), a Cloud owner's goes to
   * that project, an unassigned one waits for its Room's first project (`adopt`). Process records
   * go to the latest project.
   */
  record(record: TelemetryRecord, scope?: TelemetryScope, exempt?: boolean, owner?: Owner) {
    if (this.disabled) return;
    // A Room without ingest, or a join that ended without the server's answer, collects nothing.
    if (owner?.collects === false || owner?.pin?.accepted === false) {
      this.count('policy.no_ingest');
      return;
    }
    // Plain log lines have a guard of their own (SPEC), so a burst of events never silences warnings.
    if (!exempt && !this.floodOk(record.kind === 'log' && !record.eventName ? 1 : 0)) return;
    record.host ??= owner ? owner.host : this.latestHost;
    this.queue.push({ record, owner: scope?.traceId, pin: owner?.pin });
    const overflow = this.queue.length - MAX_QUEUE;
    if (overflow > 0) {
      this.queue.splice(0, overflow);
      this.count('dropped.queue_full', overflow);
    }
  }

  /** `guard`: 0 for events and spans, 1 for plain log lines. */
  private floodOk(guard: number): boolean {
    if (Date.now() - this.floodWindowStart > FLOOD_WINDOW_MS) {
      this.floodWindowStart = Date.now();
      this.floodCounts = [0, 0];
    }
    this.floodCounts[guard] += 1;
    if (this.floodCounts[guard] <= FLOOD_LIMIT) return true;
    this.count('dropped.rate_limited');
    return false;
  }

  private project(host: string): Project {
    const known = this.projects.get(host);
    if (known) return known;
    // ponytail: at the bound the oldest project without a usable token goes, its pause with it. A
    // silenced project always stays: the collector's answer holds for as long as it said (the
    // owner's opt-out for the process), whatever happens to the bearer. A process that talks to
    // more than 32 live projects needs a real reaper.
    if (this.projects.size >= MAX_PROJECTS) {
      for (const [old, project] of this.projects) {
        if (project.silent || this.usableToken(project)) continue;
        this.projects.delete(old);
        break;
      }
    }
    const fresh: Project = { pausedUntil: 0, failures: 0 };
    this.projects.set(host, fresh);
    return fresh;
  }

  /** @internal The Room is in a call. */
  activate(scope: TelemetryScope) {
    this.scopes.add(scope);
  }

  /** @internal The Room left for good: no longer in a call, and its CPU weight leaves the cadence with it. */
  forget(scope: TelemetryScope) {
    this.scopes.delete(scope);
    this.applyCadence();
  }

  /**
   * A Room's server URL and token (SPEC "Destination and credentials"). Returns the project host
   * the Room is routed to, `''` under the collector override, `undefined` when the Room has no
   * ingest: a server that is not LiveKit Cloud, or a Room without a usable grant of its own.
   * `eligible`: this connection of the Room already had one. A token opts a Room in only when it
   * carries the grant, is not expired and was not refused; another Room's token on the same
   * project never does. `pin`: the join attempt that presents the token, while the server did not
   * accept it. A token's claims are unverified text until then: it opts its own Room in, so that
   * a failed join is reported, but it never becomes the project's bearer.
   */
  setServer(
    serverUrl: string,
    token: string,
    scope?: TelemetryScope,
    eligible?: boolean,
    pin?: Pin,
  ): string | undefined {
    if (this.disabled) return undefined; // no credential is taken after the opt-out
    if (this.endpoint !== undefined) {
      this.project('');
      this.adopt(scope, '');
      this.onIngest?.();
      return '';
    }
    const host = cloudHost(serverUrl);
    if (!host) {
      // One local line (SPEC): a self-hosted or OSS server has no ingest for this Room's records.
      // Only the origin is remembered and printed: a server URL can carry a query.
      const origin = originOf(serverUrl);
      if (!this.warned.has(origin) && this.warned.size < MAX_PROJECTS) {
        log.info('telemetry: no LiveKit Cloud ingest for this server', { origin });
        this.warned.add(origin);
      }
      this.adopt(scope, undefined);
      return undefined;
    }
    const project = this.project(host);
    const claims = readToken(token);
    const usable = claims.granted && !claims.expired && !this.refused(token);
    project.granted = project.granted || usable;
    if (usable && !pin) {
      // One bearer per project. A token that would only end sooner than the one in use does not
      // replace it: a second Room's short-lived token must not cut the first Room's uploads off.
      // A 404 silences the project until a different usable token: the engine re-emits its
      // current token on every reconnect, and that says nothing new about the project.
      const lifts = project.silent === 'token' && token !== project.silentToken;
      const current = this.usableToken(project);
      const later = (project.expiresAt ?? Infinity) <= (claims.expiresAt ?? Infinity);
      if (!current || later || lifts) {
        project.token = token;
        project.expiresAt = claims.expiresAt;
      }
      if (lifts) {
        project.silent = undefined;
        project.silentToken = undefined;
      }
    }
    if (!eligible && !usable) {
      this.adopt(scope, undefined);
      return undefined;
    }
    this.adopt(scope, host, pin);
    this.wake(0);
    this.onIngest?.();
    return host;
  }

  /**
   * A Room's records captured before it had a server are resolved by its first one (SPEC): a Cloud
   * project takes them, a self-hosted server has no ingest so they are dropped and counted now —
   * nothing unassigned outlives the first resolution. Process records take the latest project.
   * `pin`: the join attempt while the server did not accept it. The Room's records take it with
   * the project, and such a join names no project for the process.
   */
  private adopt(scope: TelemetryScope | undefined, host: string | undefined, pin?: Pin) {
    if (host !== undefined && !pin) this.latestHost = host;
    this.queue = this.queue.filter((entry) => {
      if (entry.record.host !== undefined) return true;
      if (scope !== undefined && entry.owner === scope.traceId) {
        if (host === undefined) {
          this.count('policy.no_ingest');
          return false;
        }
        entry.record.host = host;
        entry.pin = pin;
      } else if (entry.owner === undefined && host !== undefined && !pin) {
        entry.record.host = host;
      }
      return true;
    });
  }

  /**
   * @internal This join attempt ended before the server accepted it. Its records, and only its
   * records, are cached apart and go out under its own token, so the collector judges that token
   * itself. They never travel under another Room's bearer. Another attempt with the same token
   * keeps its own records.
   */
  abandon(pin: Pin) {
    const own = this.queue.filter((entry) => entry.pin === pin);
    this.queue = this.queue.filter((entry) => entry.pin !== pin);
    const { token } = pin;
    pin.token = undefined; // the cached batches keep it by id, the attempt does not
    if (!token) return;
    this.write(
      own.map((entry) => entry.record).filter((record) => this.allows(record.host)),
      token,
    );
  }

  /** The store's listing, or nothing while the store is unavailable (gauges and purges wait). */
  private listed(): string[] {
    try {
      return this.storage.pending();
    } catch {
      return [];
    }
  }

  /** The token to send, if it is still valid and was never refused. */
  private usableToken(project: Project): string | undefined {
    const { token, expiresAt } = project;
    const valid =
      token && !this.refused(token) && (expiresAt === undefined || expiresAt > Date.now());
    return valid ? token : undefined;
  }

  /**
   * A refused token is known until it expires — one without `exp` for the process — and never
   * forgotten before that (SPEC). The bound is the number of distinct refused tokens
   * still alive, a few per hour at the SFU's refresh cadence.
   */
  private refused(token: string): boolean {
    for (const [old, until] of Array.from(this.refusedTokens)) {
      if (until <= Date.now()) this.refusedTokens.delete(old);
    }
    return this.refusedTokens.has(token);
  }

  private refuse(token: string) {
    this.refusedTokens.set(token, readToken(token).expiresAt ?? Infinity);
  }

  /** A soft hold from a span that owns the uplink (`lk.connect`, `lk.reconnect`). */
  hold(owner: object, up: boolean) {
    if (up) this.holds.add(owner);
    else this.holds.delete(owner);
    this.resume();
  }

  /**
   * A pass that a hold or offline stopped runs again as soon as nothing blocks, not at the next
   * tick: a short-lived token can expire by then, and the pass at the end of a pause can be the
   * one that was stopped. Only the end of a block asks, so a block that stays never spins.
   */
  private resume() {
    if (this.holds.size || softHold(this.device)) return;
    this.holdSince = 0; // the last soft hold ended: the next one gets its own 60 s
    if (this.stalled && !offline()) this.wake(0);
  }

  /** Soft holds last at most 60 s on their own clock; then one batch goes out and the hold starts over. */
  private held(): boolean {
    if (this.holds.size === 0 && !softHold(this.device)) {
      this.holdSince = 0;
      return false;
    }
    const now = Date.now();
    if (!this.holdSince) this.holdSince = now;
    if (now - this.holdSince >= HOLD_CAP_MS) {
      this.count('holds.capped');
      this.holdSince = now;
      return false;
    }
    return true;
  }

  /** @internal The first active Room gets the latest device state once: its initial value (SPEC). */
  roomActive(scope: TelemetryScope, active: boolean) {
    if (!active) {
      this.active.delete(scope);
      return;
    }
    const first = this.active.size === 0;
    this.active.add(scope);
    if (first)
      for (const [event, attributes] of changes({}, this.device)) this.emit(event, attributes);
  }

  /**
   * What the platform now says about the device: events on change while a Room is active, the
   * cadence, a flush on background. The latest state is kept with or without a Room.
   */
  deviceState(state: DeviceState) {
    const next = { ...this.device, ...state };
    if (this.active.size > 0) {
      for (const [event, attributes] of changes(this.device, next)) this.emit(event, attributes);
    }
    const toBackground = next.appState === 'background' && this.device.appState !== 'background';
    this.device = next;
    this.applyCadence();
    if (toBackground) {
      for (const scope of this.scopes) scope.closeWindows();
      this.flush(true).catch(() => {});
    }
    this.resume(); // back online, or out of Low Data Mode
  }

  /** Re-arms the export timer and every Room's deadlines when the factor changed: a shorter period applies at once (SPEC). */
  applyCadence() {
    const { factor } = this;
    // The next CPU-limited expiry re-derives the factor by itself: relief never waits for a tick.
    CriticalTimers.clearTimeout(this.relief);
    const now = Date.now();
    const expiries = Array.from(this.scopes, (scope) => scope.cpuLimitedUntil).filter(
      (at) => at > now,
    );
    if (expiries.length > 0) {
      const wait = Math.min(...expiries) - now + 1;
      this.relief = unref(
        CriticalTimers.setTimeout(
          scheduled(() => this.applyCadence()),
          wait,
        ),
      );
    }
    if (factor === this.cadence) return;
    this.cadence = factor;
    for (const scope of Array.from(this.scopes)) scope.cadenceChanged();
    // Restarting the timer is what makes a shorter period apply at once (SPEC).
    if (this.timer) {
      this.stop();
      this.start();
    }
  }

  private inCall(): boolean {
    return Array.from(this.scopes).some((scope) => scope.inCall);
  }

  /**
   * One upload pass after `delay`. Only the earliest pass asked for is kept, and the opt-out cancels
   * it. The pass spends the interval allowance like any other. An earlier pass replaces the timer
   * of a pause end, and a hold can stop it before it reaches that project: after it, every pause
   * that did not end yet asks for its pass again.
   */
  private wake(delay: number) {
    const at = Date.now() + delay;
    if (this.disabled || (this.waking && this.wakingAt <= at)) return;
    CriticalTimers.clearTimeout(this.waking);
    this.wakingAt = at;
    this.waking = unref(
      CriticalTimers.setTimeout(() => {
        this.waking = undefined;
        this.flush()
          .catch(() => {})
          .then(() => this.projects.forEach((project) => this.wakeAfter(project)));
      }, delay),
    );
  }

  /** A paused project is asked again when its pause ends, not at the next tick: a short-lived token can expire by then. */
  private wakeAfter(project: Project) {
    const left = project.pausedUntil - Date.now();
    if (left > 0) this.wake(left + 1);
  }

  /** Cache what is queued, then send what the policy allows; `force` (background, page hide) drains without the budget, within every hold and pause. */
  async flush(force?: boolean): Promise<void> {
    // One pass at a time; a flush asked for during a pass runs right after it, never skipped.
    while (this.flushing) await this.flushing;
    if (this.disabled) return;
    // Marked before the pass runs: a forced pass reaches `fetch` without yielding, and a flush
    // asked for from inside that call must wait, not start a second pass.
    let done = () => {};
    this.flushing = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      await this.pass(force);
    } finally {
      this.flushing = undefined;
      done();
    }
  }

  private async pass(force?: boolean): Promise<void> {
    // At the start of the pass and not in the timer callback. A 413 that is still out when the
    // timer fires puts its batch in the set after the callback, and this pass runs after it.
    if (this.due) this.scarce.clear();
    this.due = false;
    this.stalled = false;
    if (force) this.reportDue = true;
    this.persist(force);
    let budget = force || !this.inCall() ? Infinity : this.allowance;
    let pending: string[];
    try {
      pending = this.storage.pending();
    } catch {
      this.count('cache.list_errors'); // the store is unavailable: nothing reconciled, nothing sent
      return;
    }
    // A marker whose batch left the store (evicted, or removed behind our back) is spent.
    for (const id of Array.from(this.deleting)) if (!pending.includes(id)) this.deleting.delete(id);
    for (const id of Array.from(this.pinned.keys()))
      if (!pending.includes(id)) this.pinned.delete(id);
    for (let i = 0; i < pending.length && budget > 0 && !this.disabled; i += 1) {
      const id = pending[i];
      if (this.deleting.has(id)) {
        this.discard(id); // taken by the collector already: deleted now if the store lets us, never re-sent
        continue;
      }
      const meta = parseBatchId(id);
      let body: Uint8Array | undefined;
      try {
        body = this.storage.read(id);
      } catch {
        this.count('cache.read_errors'); // the store cannot serve it right now: kept for the next pass
        continue;
      }
      const expired = meta && Date.now() - meta.timeMs > DAY_MS;
      if (!meta || body === undefined || expired) {
        this.discard(id);
        if (expired) this.count('dropped.expired', meta.records);
        continue;
      }
      // The policy is evaluated before every request (SPEC): holds pause everything, a project's
      // own pause, silence or missing token only its batches.
      // A forced pass drains without the allowance only: it stays within every hold and pause.
      if (offline() || this.held()) {
        this.stalled = true;
        break;
      }
      // The collector override (local test runs) and Cloud never mix: a batch that was cached for
      // a Cloud project is not sent to the override, and an override batch never goes to Cloud.
      // Each waits in the cache for its own destination, or for its expiry.
      if ((this.endpoint !== undefined) !== (meta.host === '')) continue;
      const project = this.project(meta.host);
      // A pinned batch has one token. Without it (another launch wrote the batch), or once that
      // token is expired, the batch can never go out: it is dropped and counted.
      const own = this.pinned.get(id);
      if (meta.pinned && (!own || readToken(own).expired)) {
        this.discard(id);
        this.count('dropped.unattributed', meta.records);
        continue;
      }
      const token = this.endpoint === undefined ? (own ?? this.usableToken(project)) : undefined;
      const paused = project.silent || !token || project.pausedUntil > Date.now();
      if (this.endpoint === undefined && paused) {
        this.wakeAfter(project);
        continue;
      }
      if (this.scarce.has(id)) continue; // the batches behind it go out
      let records: TelemetryRecord[];
      let encoded: Uint8Array;
      try {
        // A cached batch can come from an earlier launch: one that does not decode, or that the
        // encoder cannot write, is corrupt. It goes, and the batches behind it are not held up.
        records = decodeBatch(body);
        encoded = encode(records, this.resource);
      } catch {
        this.discard(id);
        this.count('dropped.corrupt', meta.records);
        continue;
      }
      // At the marker cap nothing new goes out: an accepted batch is never forgotten to make room.
      if (this.deleting.size >= this.markerCap) break;
      budget -= 1;
      this.allowance = Math.max(0, this.allowance - 1);
      const url =
        this.endpoint !== undefined
          ? `${this.endpoint.replace(/\/$/, '')}/v1/${meta.kind}`
          : ingestUrl(meta.host, meta.kind);
      const answer = await this.send(url, encoded, token, force);
      // An answer that lands after the opt-out is dropped: the purge already ran.
      if (this.disabled) break;
      // The answer is applied to the host's entry of now: the one from before the request can be
      // evicted by then, and the owner's opt-out answer must not land on a forgotten object.
      const halves = this.settle(id, meta, records, this.project(meta.host), token, answer);
      if (halves) pending.splice(i + 1, 0, ...halves);
    }
  }

  private persist(force?: boolean) {
    const ready: TelemetryRecord[] = [];
    const waiting: typeof this.queue = [];
    for (const entry of this.queue) {
      // Only the owner stamped at capture routes a record; a Room's records wait for its first
      // project, a non-Cloud Room's are dropped at the door.
      // A record of a join that the server did not answer yet waits for that answer.
      const { host } = entry.record;
      if (host === undefined || (entry.pin && !entry.pin.accepted)) waiting.push(entry);
      else if (this.allows(host)) ready.push(entry.record); // else: never opted in, or opted out
    }
    this.queue = waiting;
    // The self-report rides in the next logs batch, never a request of its own — except the
    // session summary at shutdown (SPEC).
    if (this.reportDue) {
      const fallback = this.endpoint !== undefined ? '' : this.latestHost;
      const host =
        ready.find((record) => record.kind === 'log')?.host ?? (force ? fallback : undefined);
      if (host !== undefined) ready.push({ ...this.report(), host });
    }
    this.write(ready);
  }

  private allows(host?: string): boolean {
    const project = host === undefined ? undefined : this.projects.get(host);
    return project?.granted !== false && project?.silent !== 'process';
  }

  /** Caches records batch by batch, one project and kind each; `pin`: the only token they may go out under. */
  private write(records: TelemetryRecord[], pin?: string) {
    const groups = new Map<string, TelemetryRecord[]>();
    for (const record of records) {
      const key = `${record.host}|${record.kind === 'span' ? 'traces' : 'logs'}`;
      const group = groups.get(key);
      if (group) group.push(record);
      else groups.set(key, [record]);
    }
    for (const [key, group] of groups) {
      const [host, kind] = key.split('|') as [string, BatchMeta['kind']];
      for (let i = 0; i < group.length; i += MAX_BATCH) {
        const batch = group.slice(i, i + MAX_BATCH);
        this.onBatch?.(batch);
        const meta = { timeMs: Date.now(), records: batch.length, kind, host, pinned: !!pin };
        const id = this.store(meta, batch);
        if (id && pin) this.pinned.set(id, pin);
      }
    }
  }

  /** Stores one batch, counting losses from eviction or a failed write. */
  private store(meta: BatchMeta, records: TelemetryRecord[]): string | undefined {
    if (this.disabled) return undefined;
    try {
      const id = batchId(meta, (this.sequence += 1));
      for (const evicted of this.storage.put(id, encodeBatch(records))) {
        // The store's eviction list is the authority: an uploaded batch leaving it is no loss.
        if (!this.deleting.delete(evicted)) {
          this.count('dropped.cache_full', parseBatchId(evicted)?.records ?? 0);
        }
      }
      return id;
    } catch {
      if (!this.disabled) this.count('dropped.cache_error', records.length);
      return undefined;
    }
  }

  private async send(
    url: string,
    encoded: Uint8Array,
    token: string | undefined,
    urgent?: boolean,
  ): Promise<Answer & { bytes: number }> {
    if (encoded.byteLength > MAX_BATCH_BYTES) return { kind: 'oversized', bytes: 0 }; // halved like a 413, before any request
    const controller = new AbortController();
    this.inFlight = controller;
    const timeout = unref(
      CriticalTimers.setTimeout(() => controller.abort('timeout'), EXPORT_TIMEOUT_MS),
    );
    try {
      const raw = await post(url, encoded, token, controller.signal, urgent);
      let rejected = 0;
      try {
        if (raw.status < 300) rejected = rejectedRecords(raw.body);
      } catch {
        // an unreadable success body is still a success
      }
      const body = raw.status >= 400 ? new TextDecoder().decode(raw.body) : '';
      return { ...classify(raw.status, raw.retryAfter, body, rejected), bytes: raw.sent };
    } catch {
      if (controller.signal.reason === 'timeout') this.count('uploads.timeouts');
      return { kind: 'retry', bytes: 0 };
    } finally {
      CriticalTimers.clearTimeout(timeout);
      this.inFlight = undefined;
    }
  }

  /** Applies the collector's answer (SPEC table); returns the ids of a 413 split's halves. */
  private settle(
    id: string,
    meta: BatchMeta,
    records: TelemetryRecord[],
    project: Project,
    token: string | undefined,
    answer: Answer & { bytes: number },
  ): string[] | undefined {
    switch (answer.kind) {
      case 'accepted':
        this.discard(id);
        this.count('uploads.sent');
        this.count('uploads.bytes', answer.bytes);
        if (answer.rejected > 0) this.count('dropped.rejected', answer.rejected);
        project.failures = 0;
        break;
      case 'rejected':
        this.discard(id);
        this.count('dropped.rejected', records.length);
        break;
      case 'oversized': {
        if (records.length === 1) {
          this.discard(id);
          this.count('dropped.oversized', records.length);
          break;
        }
        // One step: both halves take the parent's place, or nothing changes and the parent stays
        // whole — nothing else is evicted in between (SPEC). A parent the cache cannot split now
        // waits alone.
        const half = Math.ceil(records.length / 2);
        const parts = [records.slice(0, half), records.slice(half)].map(
          (part): [string, Uint8Array] => [
            batchId({ ...meta, records: part.length }, (this.sequence += 1)),
            encodeBatch(part),
          ],
        );
        let replaced: boolean;
        try {
          replaced = !this.disabled && (this.storage.replace?.(id, parts) ?? false);
        } catch {
          replaced = false;
        }
        if (replaced) {
          // The halves of a pinned batch keep its token: their ids say "pinned" like the parent's.
          if (token && meta.pinned) parts.forEach(([partId]) => this.pinned.set(partId, token));
          return parts.map(([partId]) => partId);
        }
        if (this.cache instanceof WriteAheadCache && !this.cache.splits(id)) {
          // The host's store cannot split at all, so the same body would get the same 413 on
          // every retry until it expires: dropped now, and counted.
          this.discard(id);
          this.count('dropped.oversized', records.length);
          break;
        }
        // No room for the halves right now, or the store failed: the parent stays whole, with
        // its token when it is a failed join's. The shortage is local, so only this batch waits,
        // for the next pass of the upload timer. The batches behind it still go out now, and
        // that can make the room. A wait with a clock of its own can miss that pass.
        this.scarce.add(id);
        this.count('uploads.failed');
        break;
      }
      case 'disabled':
      case 'gone':
        // A 404 is about the token that asked. When the project got another bearer while the
        // request was in flight, that bearer gets its own answer: nothing is purged or silenced.
        // A pinned batch never speaks for the project.
        if (answer.kind === 'gone' && token !== project.token) {
          if (meta.pinned) this.discard(id);
          break;
        }
        this.purgeProject(meta.host);
        project.silent = answer.kind === 'disabled' ? 'process' : 'token';
        project.silentToken = token;
        break;
      case 'unauthorized':
        // A pinned batch is a failed join's: the answer ends that batch and says nothing about the
        // token at another host, where the same token can be the right one.
        if (meta.pinned) this.discard(id);
        else if (token) this.refuse(token);
        this.count('uploads.unauthorized');
        break;
      default:
        if (answer.kind === 'retry') project.failures += 1;
        project.pausedUntil =
          Date.now() + (answer.kind === 'pause' ? answer.forMs : backoffMs(project.failures));
        this.wakeAfter(project);
        this.count('uploads.failed');
    }
    return undefined;
  }

  private purgeProject(host: string) {
    for (const id of this.listed()) {
      if (parseBatchId(id)?.host === host) this.discard(id);
    }
  }

  /** Deletes a batch, or remembers to: a batch the collector took is never sent twice from this launch. */
  private discard(id: string) {
    this.pinned.delete(id);
    try {
      this.storage.remove(id);
      this.deleting.delete(id);
    } catch {
      if (!this.deleting.has(id)) this.count('cache.delete_errors');
      this.deleting.add(id);
    }
  }

  /** `lk.telemetry.report`: counts since the previous report, plus the cache gauge (SPEC). */
  private report(): LogRecord {
    this.reportDue = false;
    const attributes: Attributes = {
      'session.id': this.processTraceId,
      'otel.event.name': EVENT_LK_TELEMETRY_REPORT,
      [ATTR_LK_TELEMETRY_CACHE_BATCHES]: this.listed().length,
    };
    const always = ['uploads.sent', 'uploads.bytes', 'uploads.failed'];
    // Only a counter that the registry names is reported. Losses by policy are local only (SPEC).
    for (const key of REPORTED) {
      const delta = (this.counters[key] ?? 0) - (this.reported[key] ?? 0);
      if (delta || always.includes(key)) attributes[reportedAs(key)] = delta;
    }
    this.reported = { ...this.counters };
    return eventRecord(EVENT_LK_TELEMETRY_REPORT, this.processTraceId, attributes);
  }

  /** The opt-out, in effect when this returns: nothing is captured, everything unsent is deleted, no credential is kept. */
  disable() {
    this.disabled = true;
    this.stop();
    CriticalTimers.clearTimeout(this.waking);
    this.waking = undefined;
    CriticalTimers.clearTimeout(this.relief);
    this.queue = [];
    this.holds.clear();
    this.inFlight?.abort('disabled');
    for (const scope of Array.from(this.scopes)) scope.purge();
    this.scopes.clear();
    this.active.clear();
    this.deleting.clear();
    this.projects.clear();
    this.latestHost = undefined;
    this.pinned.clear();
    this.scarce.clear();
    this.refusedTokens.clear();
    try {
      this.storage.clear();
    } catch {
      // The store could not delete everything at once: delete batch by batch, and say so locally
      // when something stays. Nothing is sent from this launch either way. A host's store must
      // make `clear()` durable, because the opt-out is not remembered across launches.
      let left = 0;
      for (const id of this.listed()) {
        try {
          this.storage.remove(id);
        } catch {
          left += 1;
        }
      }
      log.warn('telemetry: the cache could not delete every batch at the opt-out', { left });
    }
  }

  stats(): Record<string, number> {
    return { ...this.counters, queued: this.queue.length, cached: this.listed().length };
  }
}

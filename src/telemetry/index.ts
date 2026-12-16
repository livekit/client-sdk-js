/**
 * Client telemetry: the pipeline the native SDKs get from the Rust core (`livekit-telemetry/SPEC.md`
 * in rust-sdks is the contract), in TypeScript. One pipeline per process, started by the first
 * Room that installs the `telemetry` extension (`./extension`); one scope per Room. Public API:
 * `disableTelemetry()`, `Room.emitTelemetryEvent()`, `Room.setTelemetryAttribute()`;
 * `configureTelemetryHost()` is the one internal seam React Native wires.
 */
import { LogLevel, setLogCapture } from '../logger';
import { getBrowser } from '../utils/browserParser';
import { version } from '../version';
import { type DeviceState, observeBrowser } from './device';
import { clip, mask } from './otlp';
import { Pipeline } from './pipeline';
import { type PeerStatsSource, StatsPoller } from './poller';
import { TelemetryScope, errorType, guarded, safe } from './scope';
import type { TelemetryStorage } from './storage';

export type { DeviceState } from './device';
export type { Attributes } from './otlp';
export type { PeerStatsSource, StatsPoller } from './poller';
export type { TelemetryScope, TelemetrySpan, SpanTrack } from './scope';
export type { TelemetryStorage } from './storage';
export type { TrackRef } from './webrtc';

/**
 * @internal
 * What a non-browser host supplies, once at app start before its first Room: React Native sets
 * `sdk` (resource names), `storage` (a file-backed cache) and `observeDevice` (the state a phone
 * can see, reported on change with its initial value).
 * Local e2e runs set `endpoint`, a collector base URL that receives everything without Cloud rules
 * or tokens (the `LK_TELEMETRY_ENDPOINT` of the native cores).
 */
export interface TelemetryHost {
  sdk?: { name: string; version: string; os?: string; osVersion?: string; deviceModel?: string };
  storage?: TelemetryStorage;
  /** Returns the stop function. Without it, the browser's visibility and connection are observed. */
  observeDevice?: (report: (state: DeviceState) => void) => (() => void) | void;
  endpoint?: string;
}

// Created at first use, never at module load: an app that imports no Room, or only
// `disableTelemetry()`, drops the pipeline and everything it reaches.
let created: Pipeline | undefined;
let optedOut = false;
function getPipeline(): Pipeline {
  if (!created) {
    created = new Pipeline();
    if (optedOut) created.disable();
  }
  return created;
}
let host: TelemetryHost = {};
let installed = false;
let started = false;
let stopDevice: (() => void) | undefined;

const MAX_LOG_BODY_BYTES = 1024;

function onLog(
  level: LogLevel,
  message: unknown,
  _context: object | undefined,
  logger: string,
  carried: unknown,
) {
  // Only a warning or error that a Room with telemetry wrote through its own loggers gets here:
  // the logger hands over a line that carries the Room, before any log extension of the app runs.
  // The public `getLogger()` hands an app the SDK's named loggers too, and a room without
  // telemetry uses them. Such a line carries no Room and stays local.
  const pipeline = getPipeline();
  if (pipeline.disabled) return;
  // The body is the message when it is text: the SDK's messages are fixed templates
  // (`log-messages.test.ts` keeps them so). Anything else, an error object for example, exports
  // its type name only. The local log keeps the full line.
  const body =
    typeof message === 'string' ? clip(mask(message), MAX_LOG_BODY_BYTES) : errorType(message);
  const severity = level === LogLevel.error ? 'error' : 'warn';
  // A line is its Room's by identity only: the Room's loggers carry its scope's trace id, and
  // only a Room in a call has a scope to find. A line from a Room that is not in a call is
  // nobody's: dropped and counted.
  const owner = Array.from(pipeline.scopes).find((scope) => scope.traceId === carried);
  if (owner) owner.log(severity, body, logger);
  else pipeline.count('dropped.unattributed');
}

function applyHost() {
  const pipeline = getPipeline();
  pipeline.endpoint = host.endpoint;
  if (host.storage) pipeline.storage = host.storage;
  const browser = host.sdk ? undefined : getBrowser();
  pipeline.resource = {
    'service.name': `livekit-client-${host.sdk?.name ?? 'js'}`,
    'service.version': host.sdk?.version ?? version,
    'telemetry.sdk.name': 'livekit-telemetry',
    'telemetry.sdk.language': 'webjs',
    'telemetry.sdk.version': '0.1.0',
    'os.name': host.sdk?.os,
    'os.version': host.sdk?.osVersion,
    'device.model.identifier': host.sdk?.deviceModel,
    'browser.name': browser?.name,
    'browser.version': browser?.version,
  };
  if (started) observeDevice();
}

function observeDevice() {
  stopDevice?.();
  const report = (state: DeviceState) => getPipeline().deviceState(state);
  stopDevice = (host.observeDevice?.(report) ?? observeBrowser(report)) || undefined;
}

function install() {
  if (installed) return;
  installed = true;
  const pipeline = getPipeline();
  if (pipeline.disabled) return;
  safe(() => {
    applyHost();
    pipeline.onIngest = start;
  }, undefined);
}

/**
 * What runs for the whole process starts with the first Room that has an ingest: the upload timer,
 * the device listeners and the log capture. An app whose Rooms are all self-hosted gets none.
 */
function start() {
  if (started) return;
  started = true;
  const pipeline = getPipeline();
  safe(() => {
    observeDevice();
    setLogCapture(onLog);
    pipeline.start();
    if (typeof window !== 'undefined') {
      // The page's last chance; `fetch(keepalive)` makes it best effort.
      window.addEventListener('pagehide', () => pipeline.flush(true).catch(() => {}));
    }
  }, undefined);
}

/** @internal */
export function configureTelemetryHost(next: TelemetryHost) {
  host = next;
  if (getPipeline().disabled)
    safe(() => next.storage?.clear(), undefined); // opted out: nothing cached survives
  else if (installed) safe(applyHost, undefined);
}

/**
 * Opts this process out of client telemetry. In effect when the call returns: no Room collects
 * anything more, nothing is uploaded, and everything not yet sent is deleted. Not remembered
 * across launches, so call it on every start before the first Room.
 *
 * TODO: final shape pending the token/consent discussion.
 */
export function disableTelemetry(): void {
  // Before the first Room the host's cache (a previous launch's batches) is not installed yet: it
  // is purged all the same.
  optedOut = true;
  if (created) {
    if (host.storage) created.storage = host.storage;
    created.disable();
  } else {
    // No pipeline yet, and this call must not be what creates one: the purge is the store's own.
    safe(() => host.storage?.clear(), undefined);
  }
  installed = true;
  safe(() => {
    stopDevice?.();
    stopDevice = undefined;
    setLogCapture(undefined);
  }, undefined);
}

/** @internal What the SDK calls: every entry point and every object handed out is guarded. */
export const runtime = {
  get pipeline() {
    return getPipeline();
  },

  scope(): TelemetryScope {
    install();
    return guarded(new TelemetryScope(getPipeline()));
  },

  poller(scope: TelemetryScope, source: PeerStatsSource): StatsPoller {
    return guarded(new StatsPoller(scope, getPipeline(), source));
  },
};

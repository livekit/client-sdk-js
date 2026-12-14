/**
 * Client telemetry: the pipeline the native SDKs get from the Rust core (`livekit-telemetry/SPEC.md`
 * in rust-sdks is the contract), in TypeScript. One pipeline per process, started by the first
 * Room that installs the `telemetry` extension (`./extension`); one scope per Room. Public API:
 * `disableTelemetry()`, `Room.emitTelemetryEvent()`, `Room.setTelemetryAttribute()`;
 * `configureTelemetryHost()` is the one internal seam React Native wires.
 */
import { LogLevel, LoggerNames, setLogCapture } from '../logger';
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

const pipeline = new Pipeline();
let host: TelemetryHost = {};
let installed = false;
let stopDevice: (() => void) | undefined;

const SDK_LOGGERS = new Set<string>(Object.values(LoggerNames));
const MAX_LOG_BODY_BYTES = 1024;

function onLog(
  level: LogLevel,
  message: unknown,
  context?: object,
  logger?: string,
  carried?: unknown,
) {
  if (pipeline.disabled || level < LogLevel.warn) return;
  // Only the SDK's own lines: a logger of the SDK's named set, or one that a Room made (it
  // carries the Room). The public `getLogger()` gives an app loggers too, and those stay local.
  if (carried === undefined && !SDK_LOGGERS.has(logger ?? LoggerNames.Default)) return;
  // The body is the message when it is text: the SDK's messages are fixed templates
  // (`log-messages.test.ts` keeps them so). Anything else, an error object for example, exports
  // its type name only. The local log keeps the full line.
  const body =
    typeof message === 'string' ? clip(mask(message), MAX_LOG_BODY_BYTES) : errorType(message);
  const severity = level === LogLevel.error ? 'error' : 'warn';
  // A line is its Room's by identity only: the Room's loggers carry its scope's trace id, and
  // only a Room in a call has a scope to find. A line from a Room that is not in a call, or with a
  // Room-shaped context and no owner, is nobody's: dropped and counted. A line that names no
  // Room at all is the process's.
  const owner =
    carried === undefined
      ? undefined
      : Array.from(pipeline.scopes).find((scope) => scope.traceId === carried);
  const roomShaped = context !== undefined && ('roomID' in context || 'room' in context);
  if (owner) owner.log(severity, body, logger ?? 'livekit');
  else if (carried !== undefined || roomShaped) pipeline.count('dropped.unattributed');
  else pipeline.log(severity, body, logger ?? 'livekit');
}

function applyHost() {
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
  stopDevice?.();
  const report = (state: DeviceState) => pipeline.deviceState(state);
  stopDevice = (host.observeDevice?.(report) ?? observeBrowser(report)) || undefined;
}

function install() {
  if (installed) return;
  installed = true;
  if (pipeline.disabled) return;
  safe(() => {
    applyHost();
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
  if (pipeline.disabled)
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
  if (host.storage) pipeline.storage = host.storage;
  pipeline.disable();
  installed = true;
  safe(() => {
    stopDevice?.();
    stopDevice = undefined;
    setLogCapture(undefined);
  }, undefined);
}

/** @internal What the SDK calls: every entry point and every object handed out is guarded. */
export const runtime = {
  pipeline,

  scope(): TelemetryScope {
    install();
    return guarded(new TelemetryScope(pipeline));
  },

  poller(scope: TelemetryScope, source: PeerStatsSource): StatsPoller {
    return guarded(new StatsPoller(scope, pipeline, source));
  },
};

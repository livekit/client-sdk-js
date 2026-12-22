/**
 * Device state and the `lk.device.*` events, cadence factor and holds it drives (SPEC). The pipeline
 * measures nothing itself: a page says whether it is visible and (on Chromium) what it is connected
 * through; React Native reports the rest through the host hook.
 */
import {
  ATTR_LK_DEVICE_APP_STATE,
  ATTR_LK_DEVICE_LOW_POWER_ENABLED,
  ATTR_LK_DEVICE_MEMORY_PRESSURE,
  ATTR_LK_DEVICE_NETWORK_CONSTRAINED,
  ATTR_LK_DEVICE_NETWORK_EXPENSIVE,
  ATTR_LK_DEVICE_THERMAL_STATE,
  EVENT_LK_DEVICE_APP_STATE_CHANGED,
  EVENT_LK_DEVICE_LOW_POWER_CHANGED,
  EVENT_LK_DEVICE_MEMORY_CHANGED,
  EVENT_LK_DEVICE_NETWORK_CHANGED,
  EVENT_LK_DEVICE_THERMAL_CHANGED,
  LkDeviceAppState,
  LkDeviceCaptureReason,
  type LkDeviceMemoryPressure,
  type LkDeviceThermalState,
} from '@livekit/protocol/semconv';
import type { Attributes } from './otlp';

export type NetworkType =
  'wifi' | 'cell' | 'wired' | 'vpn' | 'bluetooth' | 'other' | 'unavailable' | 'unknown';

/**
 * What a host reports about the device; every field optional, reported on change. The unions are
 * spelled out so that the published types need no registry import; `changes()` stops compiling
 * when one of them has a value that the registry does not define.
 */
export interface DeviceState {
  appState?: 'foreground' | 'background';
  networkType?: NetworkType;
  /** Cellular or a hotspot; Low Data Mode, Data Saver, `navigator.connection.saveData`. */
  networkExpensive?: boolean;
  networkConstrained?: boolean;
  thermal?: 'nominal' | 'fair' | 'serious' | 'critical';
  lowPower?: boolean;
  memory?: 'normal' | 'warning' | 'critical';
}

/** SPEC's cadence table; factors multiply, capped at 4×. */
export function cadenceFactor(s: DeviceState): number {
  let factor = 1;
  if (s.appState === LkDeviceAppState.BACKGROUND) factor *= 2;
  if (s.networkConstrained) factor *= 2;
  if (s.lowPower) factor *= 2;
  factor *= { serious: 2, critical: 4 }[s.thermal as string] ?? 1;
  factor *= { warning: 2, critical: 4 }[s.memory as string] ?? 1;
  return Math.min(factor, 4);
}

/** The soft hold a device raises: Low Data Mode / Data Saver. */
export const softHold = (s: DeviceState) => s.networkConstrained === true;

/** What changed since the last state, as the records SPEC names — one per group, on change only. */
export function changes(prev: DeviceState, next: DeviceState): Array<[string, Attributes]> {
  const out: Array<[string, Attributes]> = [];
  const changed = (...keys: Array<keyof DeviceState>) =>
    keys.some((k) => next[k] !== undefined && next[k] !== prev[k]);
  if (changed('appState')) {
    out.push([
      EVENT_LK_DEVICE_APP_STATE_CHANGED,
      { [ATTR_LK_DEVICE_APP_STATE]: next.appState satisfies LkDeviceAppState | undefined },
    ]);
  }
  if (changed('networkType', 'networkExpensive', 'networkConstrained')) {
    out.push([
      EVENT_LK_DEVICE_NETWORK_CHANGED,
      {
        'network.connection.type': next.networkType,
        [ATTR_LK_DEVICE_NETWORK_EXPENSIVE]: next.networkExpensive,
        [ATTR_LK_DEVICE_NETWORK_CONSTRAINED]: next.networkConstrained,
      },
    ]);
  }
  if (changed('thermal')) {
    out.push([
      EVENT_LK_DEVICE_THERMAL_CHANGED,
      { [ATTR_LK_DEVICE_THERMAL_STATE]: next.thermal satisfies LkDeviceThermalState | undefined },
    ]);
  }
  if (changed('lowPower')) {
    out.push([
      EVENT_LK_DEVICE_LOW_POWER_CHANGED,
      { [ATTR_LK_DEVICE_LOW_POWER_ENABLED]: next.lowPower },
    ]);
  }
  if (changed('memory')) {
    out.push([
      EVENT_LK_DEVICE_MEMORY_CHANGED,
      {
        [ATTR_LK_DEVICE_MEMORY_PRESSURE]: next.memory satisfies LkDeviceMemoryPressure | undefined,
      },
    ]);
  }
  return out;
}

/** `NetworkInformation.type` → SPEC's enum. */
const NETWORK: Record<string, NetworkType> = {
  wifi: 'wifi',
  bluetooth: 'bluetooth',
  other: 'other',
  cellular: 'cell',
  ethernet: 'wired',
  none: 'unavailable',
};

/** Everything a page can answer: visibility, online/offline, and the connection on Chromium. Returns the stop function. */
export function observeBrowser(report: (state: DeviceState) => void): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
  const { connection } = navigator as {
    connection?: EventTarget & { type?: string; saveData?: boolean };
  };
  const update = () =>
    report({
      appState:
        document.visibilityState === 'hidden'
          ? LkDeviceAppState.BACKGROUND
          : LkDeviceAppState.FOREGROUND,
      networkType:
        navigator.onLine === false ? 'unavailable' : (NETWORK[connection?.type ?? ''] ?? 'unknown'),
      // Only a known connection type says whether the network costs: desktop Chrome gives none.
      networkExpensive: NETWORK[connection?.type ?? '']
        ? connection?.type === 'cellular'
        : undefined,
      networkConstrained: connection ? connection.saveData === true : undefined,
    });
  document.addEventListener('visibilitychange', update);
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  connection?.addEventListener('change', update);
  update();
  return () => {
    document.removeEventListener('visibilitychange', update);
    window.removeEventListener('online', update);
    window.removeEventListener('offline', update);
    connection?.removeEventListener('change', update);
  };
}

/** The getUserMedia failure taxonomy, from a `DOMException` name (SPEC `lk.device.capture.failed`). */
export const CAPTURE_REASONS: Record<string, LkDeviceCaptureReason> = {
  NotAllowedError: LkDeviceCaptureReason.PERMISSION_DENIED,
  PermissionDeniedError: LkDeviceCaptureReason.PERMISSION_DENIED,
  SecurityError: LkDeviceCaptureReason.PERMISSION_DENIED,
  NotFoundError: LkDeviceCaptureReason.NOT_FOUND,
  DevicesNotFoundError: LkDeviceCaptureReason.NOT_FOUND,
  OverconstrainedError: LkDeviceCaptureReason.NOT_FOUND,
  NotReadableError: LkDeviceCaptureReason.IN_USE,
  TrackStartError: LkDeviceCaptureReason.IN_USE,
  AbortError: LkDeviceCaptureReason.IN_USE,
};

export const captureFailureReason = (error: unknown): LkDeviceCaptureReason =>
  (error instanceof Error && CAPTURE_REASONS[error.name]) || LkDeviceCaptureReason.OTHER;

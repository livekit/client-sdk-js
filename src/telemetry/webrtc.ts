/**
 * One `getStats()` report → one reading per track in SPEC keys and units (ms), and the window that
 * folds readings into one `lk.rtc.stats.sample`: counters as the last reading, gauges as min/max/avg.
 */
import {
  ATTR_LK_RTC_AUDIO_LEVEL_AVG,
  type ATTR_LK_RTC_AUDIO_LEVEL_MAX,
  type ATTR_LK_RTC_AUDIO_LEVEL_MIN,
  ATTR_LK_RTC_BYTES,
  ATTR_LK_RTC_CODEC,
  ATTR_LK_RTC_CONCEALED_SAMPLES,
  ATTR_LK_RTC_CONCEALMENT_EVENTS,
  ATTR_LK_RTC_FPS_AVG,
  type ATTR_LK_RTC_FPS_MAX,
  type ATTR_LK_RTC_FPS_MIN,
  ATTR_LK_RTC_FREEZES_DURATION_MS,
  ATTR_LK_RTC_FREEZE_COUNT,
  ATTR_LK_RTC_INTERRUPTIONS_DURATION_MS,
  ATTR_LK_RTC_INTERRUPTION_COUNT,
  ATTR_LK_RTC_JITTER_BUFFER_DELAY_MS,
  ATTR_LK_RTC_JITTER_BUFFER_EMITTED_COUNT,
  ATTR_LK_RTC_JITTER_MS_AVG,
  type ATTR_LK_RTC_JITTER_MS_MAX,
  type ATTR_LK_RTC_JITTER_MS_MIN,
  ATTR_LK_RTC_PACKETS,
  ATTR_LK_RTC_PACKETS_LOST,
  ATTR_LK_RTC_PAUSES_DURATION_MS,
  ATTR_LK_RTC_PAUSE_COUNT,
  ATTR_LK_RTC_QUALITY_LIMITATION_BANDWIDTH_MS,
  ATTR_LK_RTC_QUALITY_LIMITATION_CPU_MS,
  ATTR_LK_RTC_QUALITY_LIMITATION_OTHER_MS,
  ATTR_LK_RTC_RTT_MS_AVG,
  type ATTR_LK_RTC_RTT_MS_MAX,
  type ATTR_LK_RTC_RTT_MS_MIN,
  ATTR_LK_RTC_SAMPLES,
  ATTR_LK_RTC_SILENT_CONCEALED_SAMPLES,
  ATTR_LK_RTC_WINDOW_MS,
  type LkTrackDirection,
  type LkTrackKind,
} from '@livekit/protocol/semconv';
import type { Attributes } from './otlp';

/**
 * The registry names a gauge as three attributes of one stem: `.min`, `.max` and `.avg`. A reading
 * is filed under the `.avg` name, and the two bounds are named from it.
 */
type Avg =
  | typeof ATTR_LK_RTC_FPS_AVG
  | typeof ATTR_LK_RTC_RTT_MS_AVG
  | typeof ATTR_LK_RTC_JITTER_MS_AVG
  | typeof ATTR_LK_RTC_AUDIO_LEVEL_AVG;
/** The generated registry names of the bounds: a derived name that is not one of them fails the build. */
type Bound =
  | typeof ATTR_LK_RTC_FPS_MIN
  | typeof ATTR_LK_RTC_FPS_MAX
  | typeof ATTR_LK_RTC_RTT_MS_MIN
  | typeof ATTR_LK_RTC_RTT_MS_MAX
  | typeof ATTR_LK_RTC_JITTER_MS_MIN
  | typeof ATTR_LK_RTC_JITTER_MS_MAX
  | typeof ATTR_LK_RTC_AUDIO_LEVEL_MIN
  | typeof ATTR_LK_RTC_AUDIO_LEVEL_MAX;
type Stem<A> = A extends `${infer S}avg` ? S : never;
const bound = (avg: string, end: 'min' | 'max') =>
  (avg.slice(0, -3) + end) as `${Stem<Avg>}${'min' | 'max'}` satisfies Bound;

/** Durations that each encoder counts for itself: across layers the maximum, not the sum. */
const PER_ENCODER = new Set<string>([
  ATTR_LK_RTC_QUALITY_LIMITATION_BANDWIDTH_MS,
  ATTR_LK_RTC_QUALITY_LIMITATION_CPU_MS,
  ATTR_LK_RTC_QUALITY_LIMITATION_OTHER_MS,
]);

export interface TrackRef {
  sid: string;
  kind: LkTrackKind;
  direction: LkTrackDirection;
}

export interface Sample {
  codec?: string;
  counters: Record<string, number>;
  gauges: Record<string, number>;
}

type Stat = Record<string, any>;

/** Gauges keep their precision; durations are integer counters. */
const ms = (seconds: number | undefined) => (seconds === undefined ? undefined : seconds * 1000);
const msInt = (seconds: number | undefined) =>
  seconds === undefined ? undefined : Math.round(seconds * 1000);

/** One track's layers (simulcast: by rid, else ssrc, else the stat id — SPEC `RtcStatsSample.layer`), each a reading. */
export type Layers = Map<string, Sample>;

/** The report's RTP streams, each resolved to a published or subscribed track by its `MediaStreamTrack` id. */
export function peerSamples(
  report: RTCStatsReport,
  tracks: Map<string, TrackRef>,
): Map<string, { ref: TrackRef; layers: Layers }> {
  const stats = new Map<string, Stat>();
  report.forEach((stat: Stat) => stats.set(stat.id, stat));
  const all = Array.from(stats.values());
  // The transport's selected pair, else the nominated succeeded one (not every browser names it).
  const selectedId = all.find(
    (s) => s.type === 'transport' && s.selectedCandidatePairId,
  )?.selectedCandidatePairId;
  const pair =
    (selectedId && stats.get(selectedId)) ??
    all.find(
      (s) =>
        s.type === 'candidate-pair' && (s.selected || (s.nominated && s.state === 'succeeded')),
    );
  const pairRtt = ms(pair?.currentRoundTripTime);
  const out = new Map<string, { ref: TrackRef; layers: Layers }>();
  for (const stat of all) {
    const outbound = stat.type === 'outbound-rtp';
    if (!outbound && stat.type !== 'inbound-rtp') continue;
    const trackId = outbound
      ? (stats.get(stat.mediaSourceId)?.trackIdentifier ?? stat.trackIdentifier)
      : stat.trackIdentifier;
    // An entry that names no media track belongs to no publication, whatever the map holds.
    const ref = trackId && tracks.get(trackId);
    if (!ref || (ref.direction === 'outbound') !== outbound) continue;
    let entry = out.get(ref.sid);
    if (!entry) {
      entry = { ref, layers: new Map() };
      out.set(ref.sid, entry);
    }
    const counters: Record<string, number> = {};
    const gauges: Record<string, number> = {};
    const set = (target: Record<string, number>, key: string, value: number | undefined) => {
      if (value !== undefined && Number.isFinite(value)) target[key] = value;
    };
    if (outbound) {
      set(counters, ATTR_LK_RTC_BYTES, stat.bytesSent);
      set(counters, ATTR_LK_RTC_PACKETS, stat.packetsSent);
      set(gauges, ATTR_LK_RTC_FPS_AVG, stat.framesPerSecond);
      // The remote-inbound stream the stat names, else the one naming the stat (`localId`).
      const remote =
        stats.get(stat.remoteId) ??
        all.find((s) => s.type === 'remote-inbound-rtp' && s.localId === stat.id);
      set(gauges, ATTR_LK_RTC_RTT_MS_AVG, ms(remote?.roundTripTime));
      const limits = stat.qualityLimitationDurations;
      if (limits) {
        set(counters, ATTR_LK_RTC_QUALITY_LIMITATION_BANDWIDTH_MS, msInt(limits.bandwidth));
        set(counters, ATTR_LK_RTC_QUALITY_LIMITATION_CPU_MS, msInt(limits.cpu));
        set(counters, ATTR_LK_RTC_QUALITY_LIMITATION_OTHER_MS, msInt(limits.other));
      }
    } else {
      set(counters, ATTR_LK_RTC_BYTES, stat.bytesReceived);
      set(counters, ATTR_LK_RTC_PACKETS, stat.packetsReceived);
      set(counters, ATTR_LK_RTC_PACKETS_LOST, stat.packetsLost);
      set(counters, ATTR_LK_RTC_FREEZE_COUNT, stat.freezeCount);
      set(counters, ATTR_LK_RTC_FREEZES_DURATION_MS, msInt(stat.totalFreezesDuration));
      set(counters, ATTR_LK_RTC_PAUSE_COUNT, stat.pauseCount);
      set(counters, ATTR_LK_RTC_PAUSES_DURATION_MS, msInt(stat.totalPausesDuration));
      set(counters, ATTR_LK_RTC_CONCEALED_SAMPLES, stat.concealedSamples);
      set(counters, ATTR_LK_RTC_CONCEALMENT_EVENTS, stat.concealmentEvents);
      set(counters, ATTR_LK_RTC_SILENT_CONCEALED_SAMPLES, stat.silentConcealedSamples);
      set(counters, ATTR_LK_RTC_INTERRUPTION_COUNT, stat.interruptionCount);
      set(counters, ATTR_LK_RTC_INTERRUPTIONS_DURATION_MS, msInt(stat.totalInterruptionDuration));
      set(counters, ATTR_LK_RTC_JITTER_BUFFER_DELAY_MS, msInt(stat.jitterBufferDelay));
      set(counters, ATTR_LK_RTC_JITTER_BUFFER_EMITTED_COUNT, stat.jitterBufferEmittedCount);
      set(gauges, ATTR_LK_RTC_JITTER_MS_AVG, ms(stat.jitter));
      set(gauges, ATTR_LK_RTC_FPS_AVG, stat.framesPerSecond);
      set(gauges, ATTR_LK_RTC_AUDIO_LEVEL_AVG, stat.audioLevel);
      set(gauges, ATTR_LK_RTC_RTT_MS_AVG, pairRtt);
    }
    const codec = stats.get(stat.codecId)?.mimeType;
    entry.layers.set(String(stat.rid ?? stat.ssrc ?? stat.id), { codec, counters, gauges });
  }
  return out;
}

/**
 * One track's layers folded into one reading, as the core does: cumulative counters summed across
 * every layer ever seen (quality-limitation durations are per encoder: the maximum), gauges and
 * codec only from the layers in this reading (`fresh`), the maximum across them.
 */
export function foldLayers(layers: Layers, fresh: Iterable<string> = layers.keys()): Sample {
  const sample: Sample = { counters: {}, gauges: {} };
  for (const layer of layers.values()) {
    for (const [key, value] of Object.entries(layer.counters)) {
      const current = sample.counters[key];
      sample.counters[key] = PER_ENCODER.has(key)
        ? Math.max(current ?? -Infinity, value)
        : (current ?? 0) + value;
    }
  }
  for (const id of fresh) {
    const layer = layers.get(id);
    if (!layer) continue;
    sample.codec ??= layer.codec;
    for (const [key, value] of Object.entries(layer.gauges)) {
      sample.gauges[key] = Math.max(sample.gauges[key] ?? -Infinity, value);
    }
  }
  return sample;
}

interface Gauge {
  min: number;
  max: number;
  sum: number;
  count: number;
}

export class StatsWindow {
  readonly started = Date.now();

  samples = 0;

  codec?: string;

  private counters: Record<string, number> = {};

  private gauges = new Map<string, Gauge>();

  add(sample: Sample) {
    this.samples += 1;
    this.codec = sample.codec ?? this.codec;
    Object.assign(this.counters, sample.counters);
    for (const [key, value] of Object.entries(sample.gauges)) {
      if (!Number.isFinite(value)) continue;
      const gauge = this.gauges.get(key);
      if (!gauge) {
        this.gauges.set(key, { min: value, max: value, sum: value, count: 1 });
      } else {
        gauge.min = Math.min(gauge.min, value);
        gauge.max = Math.max(gauge.max, value);
        gauge.sum += value;
        gauge.count += 1;
      }
    }
  }

  attributes(): Attributes {
    const attributes: Attributes = {
      [ATTR_LK_RTC_WINDOW_MS]: Date.now() - this.started,
      [ATTR_LK_RTC_SAMPLES]: this.samples,
      [ATTR_LK_RTC_CODEC]: this.codec,
      ...this.counters,
    };
    for (const [avg, gauge] of this.gauges) {
      attributes[bound(avg, 'min')] = gauge.min;
      attributes[bound(avg, 'max')] = gauge.max;
      attributes[avg] = gauge.sum / gauge.count;
    }
    return attributes;
  }
}

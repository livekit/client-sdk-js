/**
 * One `getStats()` per peer connection, paced by the scope — never per track, never while opted
 * out, never for a Room whose records have no ingest. A read without an answer in 5 s is skipped;
 * a wake-up only ever moves the next read closer.
 */
import CriticalTimers from '../room/timers';
import { unref } from './otlp';
import type { Pipeline } from './pipeline';
import type { TelemetryScope } from './scope';
import type { TrackRef } from './webrtc';

const READ_TIMEOUT_MS = 5000;

export interface PeerStatsSource {
  /** The Room's publisher and subscriber connections, whichever exist right now. */
  peers(): Array<{ getStats(): Promise<RTCStatsReport> | undefined } | undefined>;
  /** `MediaStreamTrack` id → the Room's published or subscribed track. */
  tracks(): Map<string, TrackRef>;
}

export class StatsPoller {
  private timer?: ReturnType<typeof setTimeout>;

  private deadline = Infinity;

  private reading = false;

  /** The poll in flight, or the last one. */
  private polling: Promise<void> = Promise.resolve();

  /** Ends the wait on the `getStats()` in flight: its timeout goes, and the poll sees a stopped poller. */
  private endRead?: () => void;

  private running = false;

  /** Bumped by start and stop: a read that returns after either is not this connection's. */
  private generation = 0;

  constructor(
    private scope: TelemetryScope,
    private pipeline: Pipeline,
    private source: PeerStatsSource,
  ) {
    scope.onWake = () => this.arm();
    scope.onRead = () => {
      if (!this.reading) this.run();
      return this.polling;
    };
    scope.onStop = () => this.stop();
  }

  start() {
    this.generation += 1;
    this.running = true;
    this.arm();
  }

  stop() {
    this.generation += 1;
    this.running = false;
    CriticalTimers.clearTimeout(this.timer);
    this.timer = undefined;
    this.deadline = Infinity;
    this.endRead?.(); // a read in flight is given up now: no timer of it stays
  }

  private arm() {
    if (!this.running || this.reading || this.pipeline.disabled || this.scope.collects === false)
      return;
    const delay = this.scope.statsPollIntervalMs();
    const at = Date.now() + delay;
    if (at >= this.deadline) return; // an earlier deadline stands
    CriticalTimers.clearTimeout(this.timer);
    this.deadline = at;
    this.timer = unref(CriticalTimers.setTimeout(() => this.run(), delay));
  }

  private run() {
    CriticalTimers.clearTimeout(this.timer);
    this.polling = this.poll().catch(() => {});
  }

  private async poll() {
    this.timer = undefined;
    this.deadline = Infinity;
    if (!this.running || this.pipeline.disabled) return;
    this.reading = true;
    // One poll belongs to one connection: its peers, its generation. The gate runs before every
    // read and after every answer, so neither an old answer nor an old peer's next read lands
    // under a later connection, and no `getStats()` follows `disableTelemetry()`.
    const { generation } = this;
    const { connection } = this.scope; // a connect accepted meanwhile ends this poll too
    const current = () =>
      generation === this.generation &&
      connection === this.scope.connection &&
      this.running &&
      !this.pipeline.disabled;
    try {
      for (const peer of this.source.peers()) {
        if (!current()) break;
        let report: RTCStatsReport | undefined;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        // The track map and the number of the read are of one moment, the start of this peer's
        // read. A track that is attached while an earlier peer answers is read under its new
        // media track, and a track that is attached during this read is not read at all.
        const tracks = this.source.tracks();
        const read = this.scope.readStarted();
        try {
          const pending = peer?.getStats();
          if (!pending) continue;
          report = await Promise.race([
            pending,
            new Promise<undefined>((resolve) => {
              this.endRead = () => {
                CriticalTimers.clearTimeout(timeout);
                resolve(undefined);
              };
              timeout = unref(CriticalTimers.setTimeout(this.endRead, READ_TIMEOUT_MS));
            }),
          ]);
        } catch {
          continue; // one connection's failing read never costs the other its reading
        } finally {
          CriticalTimers.clearTimeout(timeout);
        }
        if (!current()) break;
        if (report) this.scope.recordPeerStats(report, tracks, read);
      }
    } finally {
      this.reading = false;
      this.arm();
    }
  }
}

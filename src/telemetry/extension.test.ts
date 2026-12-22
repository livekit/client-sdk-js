import { describe, expect, test, vi } from 'vitest';
import { configureTelemetryHost, runtime } from '.';
import { setLogExtension } from '../logger';
import { Room } from '../room/Room';
import { createRoom } from '../room/createRoom';
import LocalDataTrack from '../room/data-track/LocalDataTrack';
import type { RoomDiagnostic } from '../room/extensions';
import { Track } from '../room/track/Track';
import { TrackPublication } from '../room/track/TrackPublication';
import { telemetry } from './extension';
import type { LogRecord, SpanRecord, TelemetryRecord } from './otlp';
import type { TelemetryScope } from './scope';

/** What core reports reaches telemetry only through the extension: the room's own diagnostics. */
const diagnose = (room: { localParticipant: { diagnose?: (event: RoomDiagnostic) => void } }) =>
  room.localParticipant.diagnose!;

/** The room's scope, by the key its log lines carry. Only a room in a call has one to find. */
const scopeOf = (room: { logOwner?: string }): TelemetryScope =>
  Array.from(runtime.pipeline.scopes).find((scope) => scope.traceId === room.logOwner)!;

async function recorded(run: () => void): Promise<TelemetryRecord[]> {
  const records: TelemetryRecord[] = [];
  runtime.pipeline.onBatch = (batch) => records.push(...batch);
  run();
  await runtime.pipeline.flush(true);
  return records;
}

describe('telemetry extension', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('', { status: 200 })),
  );
  configureTelemetryHost({ endpoint: 'http://127.0.0.1:1' }); // the local collector override: no Cloud rules

  test('the full Room carries it; a light room has no telemetry unless it lists the extension', async () => {
    expect(typeof new Room().emitTelemetryEvent).toBe('function');
    const light = createRoom();
    expect('emitTelemetryEvent' in light).toBe(false);
    const listed = createRoom(undefined, [telemetry]);
    expect(typeof listed.setTelemetryAttribute).toBe('function');
    const records = await recorded(() => {
      diagnose(light)({ type: 'connectStarted', url: 'ws://localhost:7880', token: 'light' });
      diagnose(light)({ type: 'connectEnded', error: new TypeError('light') });
      diagnose(listed)({ type: 'connectStarted', url: 'ws://localhost:7880', token: 'listed' });
      diagnose(listed)({ type: 'connectEnded', error: new RangeError('listed') });
    });
    const connects = records.filter((r) => r.kind === 'span' && r.name === 'lk.connect');
    expect(connects.map((r) => r.attributes['error.type'])).toEqual(['RangeError']);
  });

  test('a failed screen share is a screen share failure, and overlapping publishes never cross', async () => {
    const room = new Room();
    const report = diagnose(room);
    const [first, second] = [{}, {}];
    const records = await recorded(() => {
      report({ type: 'connectStarted', url: 'ws://localhost:7880', token: 't' });
      report({
        type: 'captureFailed',
        source: Track.Source.ScreenShare,
        error: new DOMException('denied', 'NotAllowedError'),
      });
      report({
        type: 'publishStarted',
        publish: first,
        kind: 'video',
        source: Track.Source.Camera,
      });
      report({ type: 'publishStarted', publish: second, kind: 'audio' });
      report({ type: 'publishEnded', publish: second, error: new TypeError('second') });
      report({
        type: 'publishEnded',
        publish: first,
        publication: { trackSid: 'TR_first', source: Track.Source.Camera } as TrackPublication,
      });
    });
    const failure = records.find(
      (r): r is LogRecord => r.kind === 'log' && r.eventName === 'lk.device.capture.failed',
    );
    expect(failure?.attributes).toMatchObject({
      'lk.device.capture.device': 'screen_share',
      'lk.device.capture.reason': 'permission_denied',
    });
    const publishes = records.filter(
      (r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.publish',
    );
    expect(publishes.map((span) => span.attributes)).toEqual([
      expect.objectContaining({ 'lk.track.kind': 'audio', 'lk.outcome': 'error' }),
      expect.objectContaining({
        'lk.track.kind': 'video',
        'lk.track_id': 'TR_first',
        'lk.track_source': 'SOURCE_CAMERA',
        'lk.outcome': 'ok',
      }),
    ]);
    expect(publishes[0].attributes['error.type']).toBe('TypeError');
  });

  test('a late media removal does not end a newer subscribe intent, and a failing handler never throws into the room', async () => {
    const room = new Room();
    const report = diagnose(room);
    const publication = { trackSid: 'TR_remote', kind: Track.Kind.Video, source: 'camera' };
    const subscription = {
      type: 'subscriptionStatus' as const,
      publication: publication as never,
      participant: { identity: 'remote' } as never,
    };
    const { Desired, Unsubscribed } = TrackPublication.SubscriptionStatus;
    const records = await recorded(() => {
      report({ type: 'connectStarted', url: 'ws://localhost:7880', token: 't' });
      report({ ...subscription, status: Desired });
      report({ ...subscription, status: Unsubscribed }); // the app changed its mind: cancelled
      report({ ...subscription, status: Desired }); // and asked again before the media was removed
      report({ type: 'trackEnded', trackSid: 'TR_remote', desired: true }); // the first one's removal
      expect(() =>
        report({ type: 'subscribed', publication: null as never } as never),
      ).not.toThrow();
      report({ type: 'subscribeFailed', trackSid: 'TR_remote', error: 2 });
      // A subscribed track that plays, then its publisher leaves: the media goes (the status falls
      // back to Desired), then the publication. That is no new intent, so no second span.
      const left = {
        ...subscription,
        publication: { ...publication, trackSid: 'TR_left' } as never,
      };
      report({ type: 'subscribed', publication: left.publication, participant: left.participant });
      scopeOf(room).recordPeerStats(
        new Map([['in', { type: 'inbound-rtp', trackIdentifier: 'media', bytesReceived: 1 }]]),
        new Map([['media', { sid: 'TR_left', kind: 'video', direction: 'inbound' }]]),
      );
      report({ type: 'trackEnded', trackSid: 'TR_left', desired: true });
      report({ ...left, status: Desired });
      report({ type: 'trackEnded', trackSid: 'TR_left' });
    });
    const subscribes = records.filter(
      (r): r is SpanRecord => r.kind === 'span' && r.name === 'lk.subscribe',
    );
    expect(
      subscribes.map((span) => [span.attributes['lk.track_id'], span.attributes['lk.outcome']]),
    ).toEqual([
      ['TR_remote', 'cancelled'],
      ['TR_remote', 'error'],
      ['TR_left', 'ok'],
    ]);
    expect(subscribes[1].attributes).toMatchObject({
      'lk.track_id': 'TR_remote',
      'lk.track_source': 'SOURCE_CAMERA',
      'lk.pii.remote_participant_identity': 'remote',
      'error.type': 'track_notfound',
    });
  });

  test('a publish that comes back through its own reservation is one attempt, reported once', async () => {
    const participant = new Room().localParticipant as unknown as {
      diagnose: (event: RoomDiagnostic) => void;
      publishSpanned: (
        track: object,
        options: undefined,
        republish: boolean,
        plan?: object,
      ) => Promise<unknown>;
      publishOrRepublishTrack: () => Promise<unknown>;
    };
    const events: string[] = [];
    participant.diagnose = (event) => events.push(event.type);
    const track = { kind: 'audio', mediaStreamTrack: {} };
    const publishing = vi
      .spyOn(participant, 'publishOrRepublishTrack')
      // the pre-connect path: the reservation's attachment re-enters with the same media
      .mockImplementationOnce(() => participant.publishSpanned(track, undefined, false, {}))
      .mockResolvedValueOnce({ trackSid: 'TR_once' });
    await participant.publishSpanned(track, undefined, false);
    expect(publishing).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['publishStarted', 'publishEnded']);
    // and the next publish of the same media is a new attempt
    publishing.mockResolvedValueOnce({ trackSid: 'TR_again' });
    await participant.publishSpanned(track, undefined, true);
    expect(events).toHaveLength(4);
  });

  test('a publish whose media a processor replaces before the reservation returns is still one attempt', async () => {
    const participant = new Room().localParticipant as unknown as {
      diagnose: (event: RoomDiagnostic) => void;
      publishSpanned: (
        track: object,
        options: undefined,
        republish: boolean,
        plan?: object,
      ) => Promise<unknown>;
      publishOrRepublishTrack: () => Promise<unknown>;
    };
    const events: string[] = [];
    participant.diagnose = (event) => events.push(event.type);
    const track = { kind: 'audio', mediaStreamTrack: {} };
    vi.spyOn(participant, 'publishOrRepublishTrack')
      .mockImplementationOnce(() => {
        track.mediaStreamTrack = {}; // a processor: the getter now returns its output
        return participant.publishSpanned(track, undefined, false, {});
      })
      .mockResolvedValueOnce({ trackSid: 'TR_processed' });
    await participant.publishSpanned(track, undefined, false);
    expect(events).toEqual(['publishStarted', 'publishEnded']);
  });

  test('a warning of a module that names no Room stays local, with its detail', async () => {
    const room = new Room(); // installs the log capture
    const marker = 'PRIVATE-marker-7f3a';
    const local: string[] = [];
    setLogExtension((_level, msg, context) => local.push(msg + JSON.stringify(context)));
    let unpublished: Promise<void> | undefined;
    const records = await recorded(() => {
      diagnose(room)({ type: 'connectStarted', url: 'ws://localhost:7880', token: 't' });
      unpublished = new LocalDataTrack({ name: marker }, { on() {} } as never).unpublish();
    });
    await unpublished;
    expect(local.join()).toContain('Data track is not published');
    expect(local.join()).toContain(marker);
    // The line carries no Room, so nothing says whose project it is about: it is not exported.
    expect(records.filter((r) => r.kind === 'log' && !r.eventName)).toEqual([]);
    expect(JSON.stringify(records)).not.toContain(marker);
  });
});

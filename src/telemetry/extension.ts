/**
 * Client telemetry as a room extension: the one place that turns what a room does into spans, RTC
 * windows and events. Core reports diagnostics and knows nothing else about telemetry, so a room
 * built from `livekit-client/core` carries none of this unless the app lists the extension.
 */
import { DisconnectReason, SubscriptionError } from '@livekit/protocol';
import {
  ATTR_LK_TRACK_ID,
  ATTR_LK_TRACK_KIND,
  ATTR_LK_TRACK_SOURCE,
  CHECKPOINT_PC_CREATED,
  CHECKPOINT_ROOM_CONNECTED,
  CHECKPOINT_SIGNAL,
  CHECKPOINT_WS_OPEN,
  LkDeviceCaptureDevice,
  type LkTrackKind,
  LkTrackSource,
  SPAN_LK_PUBLISH,
} from '@livekit/protocol/semconv';
import { runtime } from '.';
import type { CoreRoom } from '../room/CoreRoom';
import { ConnectionError, ConnectionErrorReason } from '../room/errors';
import { EngineEvent } from '../room/events';
import type {
  DiagnosticsHooks,
  Disposable,
  EngineHooks,
  RoomApiProvider,
  RoomDiagnostic,
  RoomExtension,
  SlotProvider,
} from '../room/extensions';
import type RemoteParticipant from '../room/participant/RemoteParticipant';
import { Track } from '../room/track/Track';
import { TrackPublication } from '../room/track/TrackPublication';
import {
  type SpanTrack,
  type TelemetrySpan,
  disconnectReasonName,
  enumName,
  errorType,
  safe,
} from './scope';
import type { TrackRef } from './webrtc';

/** Methods the `telemetry` extension adds to the room. */
export interface TelemetryRoomApi {
  /**
   * Reports an app-defined telemetry event under this room's session, exported as `custom.<name>`.
   * Names and keys up to 128 bytes, string values up to 1024 bytes, 64 attributes at most. Keys
   * the SDK owns (`lk.*`, `otel.*`, `code.*`, `session.id`, `error.type`,
   * `network.connection.type`) are refused. Anything refused is dropped and counted, never
   * truncated.
   */
  emitTelemetryEvent(name: string, attributes?: Record<string, string>): void;

  /**
   * Sets a correlation attribute (`app.call_id`, `enduser.id`, …) carried by this room's subsequent
   * telemetry records; `null` removes it. Same limits as {@link emitTelemetryEvent}.
   *
   * The attributes end with the connection: after a disconnect the room carries none, so that a
   * room that connects again, maybe for another user or project, does not repeat them. Set them
   * again before or after the next `connect()`.
   */
  setTelemetryAttribute(key: string, value: string | null): void;
}

const kindOf = (kind: string): LkTrackKind => (kind === Track.Kind.Audio ? 'audio' : 'video');

/** `Track.Source` → the registry value (`camera` → `SOURCE_CAMERA`). */
const SOURCES: Record<string, string> = {
  [Track.Source.Camera]: LkTrackSource.SOURCE_CAMERA,
  [Track.Source.Microphone]: LkTrackSource.SOURCE_MICROPHONE,
  [Track.Source.ScreenShare]: LkTrackSource.SOURCE_SCREENSHARE,
  [Track.Source.ScreenShareAudio]: LkTrackSource.SOURCE_SCREENSHARE_AUDIO,
};
const sourceOf = (source?: string) =>
  source === undefined ? undefined : (SOURCES[source] ?? LkTrackSource.SOURCE_UNKNOWN);

const CAPTURE_DEVICES: Record<string, LkDeviceCaptureDevice> = {
  [Track.Source.Camera]: LkDeviceCaptureDevice.CAMERA,
  [Track.Source.Microphone]: LkDeviceCaptureDevice.MICROPHONE,
  [Track.Source.ScreenShare]: LkDeviceCaptureDevice.SCREEN_SHARE,
  [Track.Source.ScreenShareAudio]: LkDeviceCaptureDevice.SCREEN_SHARE,
};

const spanTrack = (pub: TrackPublication, participant: RemoteParticipant): SpanTrack => ({
  sid: pub.trackSid,
  kind: kindOf(pub.kind),
  source: sourceOf(pub.source),
  remoteIdentity: participant.identity,
});

/**
 * Client telemetry for LiveKit Cloud: connect, reconnect, publish and subscribe spans, RTC quality
 * windows, device state and the SDK's own warnings, sent to the project the room connects to when
 * the room's token carries the observability grant. The full `Room` installs it; a room built with
 * `createRoom()` collects nothing unless this is listed. `disableTelemetry()` opts the process out.
 */
export const telemetry = {
  key: /* @__PURE__ */ Symbol('lk.extension.telemetry'),
  install(
    room: CoreRoom,
  ): RoomApiProvider<TelemetryRoomApi> &
    Partial<SlotProvider<'logOwner'>> &
    EngineHooks &
    DiagnosticsHooks &
    Disposable {
    const scope = runtime.scope();
    /** `MediaStreamTrack` id → the room's published and subscribed tracks. */
    const tracks = () => {
      const all = new Map<string, TrackRef>();
      const add = (pub: TrackPublication, direction: TrackRef['direction']) => {
        if (pub.track)
          all.set(pub.track.mediaStreamTrack.id, {
            sid: pub.trackSid,
            kind: kindOf(pub.kind),
            direction,
          });
      };
      room.localParticipant.trackPublications.forEach((pub) => add(pub, 'outbound'));
      room.remoteParticipants.forEach((p) =>
        p.trackPublications.forEach((pub) => add(pub, 'inbound')),
      );
      return all;
    };
    const poller = runtime.poller(scope, {
      peers: () => [room.engine?.pcManager?.publisher, room.engine?.pcManager?.subscriber],
      tracks,
    });
    /** One span per publish attempt, keyed by the attempt, so overlapping publishes never cross. */
    const publishes = new WeakMap<object, TelemetrySpan>();
    // Publications whose media arrived. Losing it (the publisher left, or the server moved the
    // stream) is not a new intent to subscribe: only a subscribe call is.
    const subscribedOnce = new WeakSet();

    const observe = (event: RoomDiagnostic) => {
      switch (event.type) {
        case 'connectStarted':
          scope.connectStarted(event.url, event.token);
          break;
        case 'connectStep':
          scope.connectStep(event.step);
          break;
        case 'joined':
          scope.setRoom({
            participantSid: room.localParticipant.sid,
            participantIdentity: room.localParticipant.identity,
          });
          // Tracks already in the room: the intent to subscribe exists from the join (SPEC `lk.subscribe`).
          room.remoteParticipants.forEach((participant) =>
            participant.trackPublications.forEach((pub) => {
              if (pub.isDesired && !pub.isSubscribed)
                scope.subscribeStarted(spanTrack(pub, participant));
            }),
          );
          break;
        case 'roomInfo':
          scope.setRoom({ sid: event.sid, name: event.name });
          break;
        case 'connectEnded': {
          if (event.error === undefined) {
            scope.connectStep(CHECKPOINT_ROOM_CONNECTED);
            scope.connectEnded('ok');
            poller.start();
            break;
          }
          const { error } = event;
          const cancelled =
            error instanceof ConnectionError && error.reason === ConnectionErrorReason.Cancelled;
          // A thrown value is reported as its type name, never as itself.
          scope.connectEnded(cancelled ? 'cancelled' : 'error', errorType(error));
          break;
        }
        case 'reconnected':
          scope.reconnectEnded('ok');
          break;
        case 'subscribeStarted':
          scope.subscribeStarted(spanTrack(event.publication, event.participant));
          break;
        case 'subscribed':
          subscribedOnce.add(event.publication);
          scope.subscribed(
            spanTrack(event.publication, event.participant),
            event.publication.track?.mediaStreamTrack.id,
          );
          break;
        case 'subscriptionStatus':
          // A manual `setSubscribed(true)` is an intent; `setSubscribed(false)` before media ends it.
          if (event.status === TrackPublication.SubscriptionStatus.Desired) {
            if (!subscribedOnce.has(event.publication))
              scope.subscribeStarted(spanTrack(event.publication, event.participant));
          } else if (event.status === TrackPublication.SubscriptionStatus.Unsubscribed) {
            subscribedOnce.delete(event.publication);
            scope.trackEnded(event.publication.trackSid);
          }
          break;
        case 'subscribeFailed':
          scope.subscribeFailed(
            event.trackSid,
            enumName(SubscriptionError, event.error ?? 0, /^SE_/),
          );
          break;
        case 'trackEnded':
          scope.trackEnded(event.trackSid, event.desired);
          break;
        case 'trackPublished':
          scope.trackPublished(event.trackSid);
          break;
        case 'publishStarted':
          publishes.set(
            event.publish,
            scope.start(SPAN_LK_PUBLISH, {
              parent: scope.uplink(),
              attributes: {
                [ATTR_LK_TRACK_KIND]: event.kind,
                [ATTR_LK_TRACK_SOURCE]: sourceOf(event.source),
              },
            }),
          );
          break;
        case 'publishEnded': {
          const span = publishes.get(event.publish);
          publishes.delete(event.publish);
          if (!event.publication) {
            span?.fail(event.error);
            break;
          }
          span?.setAttribute(ATTR_LK_TRACK_ID, event.publication.trackSid);
          span?.setAttribute(ATTR_LK_TRACK_SOURCE, sourceOf(event.publication.source));
          span?.end('ok');
          break;
        }
        case 'captureFailed': {
          // The Room's own event: it goes to the Room's project, or nowhere.
          const device = CAPTURE_DEVICES[event.source];
          if (device) scope.captureFailed(event.error, device, event.startedAt);
          break;
        }
        case 'disconnected': {
          // An engine that gave up reconnecting reports no reason of its own (SPEC `RECONNECT_FAILED`).
          const gaveUp = event.reason === undefined && scope.reconnecting;
          const outcome =
            event.reason === DisconnectReason.CLIENT_INITIATED ? 'cancelled' : 'error';
          const cause = gaveUp ? 'reconnect_failed' : disconnectReasonName(event.reason);
          poller.stop();
          scope.connectEnded(outcome, cause); // ends an open reconnect span too
          scope.disconnected(event.reason, gaveUp);
          break;
        }
        default:
      }
    };

    return {
      room: {
        emitTelemetryEvent: (name, attributes = {}) => scope.emitCustom(name, attributes),
        setTelemetryAttribute: (key, value) => scope.setAttribute(key, value),
      },
      // Telemetry files a warning under the room that logged it, by identity, not by name. The
      // key is a plain string, so a log context that something retains keeps no room alive.
      logOwner: scope.traceId,
      onEngineCreated(engine) {
        // An engine that the room replaced can still emit: only the current one speaks for it.
        const current =
          <A extends unknown[]>(handle: (...args: A) => void) =>
          (...args: A) => {
            if (room.engine === engine) handle(...args);
          };
        engine
          .on(
            EngineEvent.SignalOpened,
            current(() => {
              // The join request goes out on the open socket; its answer is `join_recv`.
              scope.connectStep(CHECKPOINT_WS_OPEN);
              scope.connectStep(CHECKPOINT_SIGNAL);
            }),
          )
          .on(
            EngineEvent.TransportsCreated,
            current(() => scope.connectStep(CHECKPOINT_PC_CREATED)),
          )
          .on(
            EngineEvent.Resuming,
            current((reason) => scope.reconnectAttempt('quick', reason)),
          )
          .on(
            EngineEvent.Restarting,
            current((reason) => scope.reconnectAttempt('full', reason)),
          )
          .on(
            EngineEvent.Resumed,
            current(() => scope.reconnectEnded('ok')),
          )
          .on(
            EngineEvent.TokenRefreshed,
            current((token) => scope.refreshToken(token)),
          )
          .on(
            EngineEvent.RoomMoved,
            current((moved) => {
              if (moved.token) scope.refreshToken(moved.token);
              if (moved.participant) scope.setRoom({ participantSid: moved.participant.sid });
            }),
          );
      },
      // Telemetry never throws into the room: a failing handler is dropped and logged at debug.
      onDiagnostic: (event) => safe(() => observe(event), undefined),
      dispose() {
        poller.stop();
      },
    };
  },
} satisfies RoomExtension<TelemetryRoomApi>;

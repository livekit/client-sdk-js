import type { E2EEOptions } from './e2ee/types';
import type { FrameMetadataOptions } from './frameMetadata/FrameMetadataManager';
import type { ReconnectPolicy } from './room/ReconnectPolicy';
import type RemoteTrackPublication from './room/track/RemoteTrackPublication';
import type {
  AudioCaptureOptions,
  AudioOutputOptions,
  TrackPublishDefaults,
  VideoCaptureOptions,
} from './room/track/options';
import type { AdaptiveStreamSettings } from './room/track/types';

export interface WebAudioSettings {
  audioContext: AudioContext;
}

/** The resolved room options. `RoomOptions` is the partial form apps pass in. */
export interface InternalRoomOptions {
  /**
   * AdaptiveStream lets LiveKit automatically manage quality of subscribed
   * video tracks to optimize for bandwidth and CPU.
   * When attached video elements are visible, it'll choose an appropriate
   * resolution based on the size of largest video element it's attached to.
   *
   * When none of the video elements are visible, it'll temporarily pause
   * the data flow until they are visible again.
   */
  adaptiveStream: AdaptiveStreamSettings | boolean;

  /**
   * enable Dynacast, off by default. With Dynacast dynamically pauses
   * video layers that are not being consumed by any subscribers, significantly
   * reducing publishing CPU and bandwidth usage.
   *
   * Dynacast will be enabled if SVC codecs (VP9/AV1) are used. Multi-codec simulcast
   * requires dynacast
   */
  dynacast: boolean;

  /**
   * default options to use when capturing user's audio
   */
  audioCaptureDefaults?: AudioCaptureOptions;

  /**
   * default options to use when capturing user's video
   */
  videoCaptureDefaults?: VideoCaptureOptions;

  /**
   * default options to use when publishing tracks
   */
  publishDefaults?: TrackPublishDefaults;

  /**
   * audio output for the room
   */
  audioOutput?: AudioOutputOptions;

  /**
   * should local tracks be stopped when they are unpublished. defaults to true
   * set this to false if you would prefer to clean up unpublished local tracks manually.
   */
  stopLocalTrackOnUnpublish: boolean;

  /**
   * policy to use when attempting to reconnect
   */
  reconnectPolicy: ReconnectPolicy;

  /**
   * specifies whether the sdk should automatically disconnect the room
   * on 'pagehide' and 'beforeunload' events
   */
  disconnectOnPageLeave: boolean;

  /**
   * @internal
   * experimental flag, introduce a delay before sending signaling messages
   */
  expSignalLatency?: number;

  /**
   * mix all audio tracks in web audio, helps to tackle some audio auto playback issues
   * allows for passing in your own AudioContext instance, too
   */

  webAudioMix: boolean | WebAudioSettings;

  /**
   * @deprecated Use `encryption` field instead.
   */
  e2ee?: E2EEOptions;

  /**
   * @experimental
   * Options for enabling end-to-end encryption.
   */
  encryption?: E2EEOptions;

  loggerName?: string;

  /**
   * @experimental
   * Options for enabling frame metadata on video tracks.
   * Frame metadata carries frame-level information such as user timestamps and frame IDs.
   */
  frameMetadata?: FrameMetadataOptions;

  /**
   * @deprecated Use {@link InternalRoomOptions.frameMetadata} instead.
   */
  packetTrailer?: FrameMetadataOptions;

  /**
   * will attempt to connect via single peer connection mode.
   * falls back to dual peer connection mode if not available.
   *
   * @default true
   */
  singlePeerConnection: boolean;

  /**
   * When to refresh the list of LiveKit Cloud regions that a failed connection attempt fails
   * over to.
   *
   * - `background`: refetch the list every few seconds while the room is connected, so that a
   *   failover has a current list also when the request for a new one fails.
   * - `on-demand`: send no requests while connected. A failover fetches the list if the cached
   *   one expired, and uses the cached one if that request fails.
   *
   * @default 'background'
   */
  regionRefresh: 'background' | 'on-demand';

  /**
   * Negotiate FlexFEC for received video.
   *
   * When enabled, every subscribed video track requests adaptive FlexFEC repair packets from the
   * server until changed with {@link RemoteTrackPublication.setFecProtection}. When disabled,
   * `flexfec-03` is left out of what video receivers negotiate where the browser supports
   * `RTCRtpTransceiver.setCodecPreferences`, and per-track FEC protection is ignored.
   *
   * Browsers do not send FlexFEC, so this has no effect on published tracks.
   *
   * @default true
   */
  flexFec: boolean;

  /**
   * Options controlling data stream behavior for this room.
   */
  dataStream?: RoomDataStreamOptions;
}

/**
 * Options controlling data stream behavior for a room.
 */
export interface RoomDataStreamOptions {
  /**
   * Maximum size, in bytes, of the payload this client accepts from a single incoming data stream.
   *
   * A compressed stream can inflate to an arbitrarily large payload, so the decompressed output is
   * bounded rather than trusting the size declared on the wire. An incoming stream that exceeds the
   * cap fails with a `DataStreamErrorReason.PayloadTooLarge` error on the next read instead of
   * buffering without bound.
   *
   * This is enforced on the receiving side only: raising it on a sender has no effect.
   *
   * @default 5_000_000_000 (5 GB)
   */
  maxPayloadByteLength?: number;

  /**
   * Maximum number of incoming data streams a single remote participant may have open at once.
   *
   * Each open stream holds state on this client until its trailer arrives or the sender
   * disconnects. Headers for new streams beyond this limit are dropped with an error log, so a
   * participant can't exhaust this client's memory by opening streams it never closes.
   *
   * This is enforced on the receiving side only: raising it on a sender has no effect.
   *
   * @default 500
   */
  maxOpenStreamsPerParticipant?: number;
}

/**
 * Options for when creating a new room
 */
export interface RoomOptions extends Partial<InternalRoomOptions> {}

/** The resolved connect options. `RoomConnectOptions` is the partial form apps pass in. */
export interface InternalRoomConnectOptions {
  /** autosubscribe to room tracks after joining, defaults to true */
  autoSubscribe: boolean;

  /** amount of time for PeerConnection to be established, defaults to 15s */
  peerConnectionTimeout: number;

  /**
   * use to override any RTCConfiguration options.
   */
  rtcConfig?: RTCConfiguration;

  /**
   * when the server runs ICE lite, asks it to use a full ICE agent for this participant.
   * this is a server-side setting that the server may ignore, defaults to false
   */
  disableIceLite: boolean;

  /**
   * whether the SFU may pause subscribed video tracks when this participant's downstream
   * connection is congested, so that other tracks can continue to stream smoothly.
   * paused tracks resume automatically when conditions allow, and `RoomEvent.TrackStreamStateChanged`
   * fires on each transition.
   * when left undefined, the server's default applies (the project setting on LiveKit Cloud,
   * or `rtc.congestion_control.allow_pause` when self-hosting)
   */
  subscriberAllowPause?: boolean;

  /** specifies how often an initial join connection is allowed to retry (only applicable if server is not reachable) */
  maxRetries: number;

  /** amount of time for Websocket connection to be established, defaults to 15s */
  websocketTimeout: number;
}

/**
 * Options for Room.connect()
 */
export interface RoomConnectOptions extends Partial<InternalRoomConnectOptions> {}

/**
 * The options of a room from `createRoom()`: `RoomOptions` without the slices that the `e2ee`,
 * `frameMetadata` and `dataStreams` extensions take directly.
 * @experimental
 */
export type CoreRoomOptions = Omit<
  RoomOptions,
  'e2ee' | 'encryption' | 'frameMetadata' | 'packetTrailer' | 'dataStream'
>;

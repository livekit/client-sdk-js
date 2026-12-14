import type {
  DataPacket,
  DisconnectReason,
  Encryption_Type,
  ParticipantInfo,
  PublishDataTrackResponse,
  Room as RoomModel,
  Transcription as TranscriptionModel,
} from '@livekit/protocol';
import type { BaseE2EEManager } from '../e2ee/E2eeManager';
import type { FrameMetadataOptions } from '../frameMetadata/FrameMetadataManager';
import type { StructuredLogger } from '../logger';
import type { CoreRoom } from './CoreRoom';
import type RTCEngine from './RTCEngine';
import type { ByteStreamWriter } from './data-stream/outgoing/StreamWriter';
import type { VideoPublisher } from './participant/LocalParticipant';
import type RemoteParticipant from './participant/RemoteParticipant';
import type RemoteTrackPublication from './track/RemoteTrackPublication';
import type { Track } from './track/Track';
import type { TrackPublication } from './track/TrackPublication';
import type { StreamBytesOptions } from './types';

/**
 * A feature that `createRoom(options, [...])` (or the full `Room`) installs on a room. The
 * methods returned from `install` are copied onto the room (`room`) and its local participant
 * (`local`) under the same names the full SDK uses, so code moves between the light and full
 * builds unchanged.
 *
 * `install` runs synchronously right after the room is constructed, before any user code, so
 * handlers registered there are in place before `connect()`.
 * @experimental
 */
export interface RoomExtension<RoomApi = {}, LocalParticipantApi = {}> {
  readonly key: symbol;
  /** Hard dependencies. They install first; an instance the app lists explicitly wins over them. */
  readonly requires?: readonly RoomExtension<any, any>[];
  install(room: CoreRoom, ctx: ExtensionContext): ExtensionResult<RoomApi, LocalParticipantApi>;
}

/**
 * What an extension contributes to the engine.
 * @experimental
 */
export interface EngineHooks {
  /**
   * Runs once every extension of the list is installed, with the current engine, and again
   * whenever the room replaces it (after a close). The room's own engine listeners are registered
   * first, so a listener on the same engine event sees room state already updated.
   */
  onEngineCreated?(engine: RTCEngine): void;
}

/**
 * What an extension contributes to the connection lifecycle.
 * @experimental
 */
export interface ConnectionHooks {
  /**
   * Runs at the start of every disconnect, including one that reaches an already disconnected
   * room, before the room emits `RoomEvent.Disconnected`.
   */
  onDisconnect?(): void;
}

/**
 * A moment in a room's life that only core sees, for an extension that observes the room
 * (`telemetry`). `publish` is one object per publish attempt, so its two events pair up.
 * @experimental
 */
export type RoomDiagnostic =
  | { type: 'connectStarted'; url: string; token: string }
  | { type: 'connectStep'; step: 'join_recv' | 'pc_connected' }
  /** A join response was applied: the room and local participant ids are known. */
  | { type: 'joined' }
  | { type: 'roomInfo'; sid: string; name: string }
  /** `error` absent: connected. */
  | { type: 'connectEnded'; error?: unknown }
  /** A full reconnect completed. A resume is the engine's `Resumed`. */
  | { type: 'reconnected' }
  /** The intent to subscribe exists: a remote publication under autoSubscribe, or `setSubscribed(true)`. */
  | {
      type: 'subscribeStarted';
      publication: RemoteTrackPublication;
      participant: RemoteParticipant;
    }
  | { type: 'subscribed'; publication: RemoteTrackPublication; participant: RemoteParticipant }
  /** A manual `setSubscribed(true)` is an intent; `setSubscribed(false)` before media ends it. */
  | {
      type: 'subscriptionStatus';
      publication: RemoteTrackPublication;
      status: TrackPublication.SubscriptionStatus;
      participant: RemoteParticipant;
    }
  | { type: 'subscribeFailed'; trackSid: string; error?: number }
  /**
   * A track left the room, or its media was removed. `desired`: the app still wants the track, so
   * a late removal must not end a newer subscribe intent.
   */
  | { type: 'trackEnded'; trackSid: string; desired?: boolean }
  | { type: 'trackPublished'; trackSid: string }
  | { type: 'publishStarted'; publish: object; kind: string; source?: Track.Source }
  | { type: 'publishEnded'; publish: object; publication?: TrackPublication; error?: unknown }
  /** `startedAt`: when the capture began (`performance.now()`). A permission prompt can outlive a connection. */
  | { type: 'captureFailed'; source: Track.Source; error: unknown; startedAt?: number }
  /** The room left connected for good; `reason` is absent when the engine gave up reconnecting. */
  | { type: 'disconnected'; reason?: DisconnectReason };

/**
 * What an extension that observes the room receives.
 * @experimental
 */
export interface DiagnosticsHooks {
  /** Runs synchronously at each {@link RoomDiagnostic}. Must not throw. */
  onDiagnostic?(event: RoomDiagnostic): void;
}

/**
 * What an extension contributes to remote participant bookkeeping.
 * @experimental
 */
export interface ParticipantHooks {
  /** Runs after the room creates a remote participant from a `ParticipantInfo`. */
  onParticipantCreated?(participant: RemoteParticipant, info: ParticipantInfo): void;
  /** Runs after the room applied a participant update (join, update, reconnect). */
  onParticipantUpdates?(infos: ParticipantInfo[]): void;
}

/**
 * An extension that owns `DataPacket` oneof cases. A second owner of a case throws at install.
 * @experimental
 */
export interface DataPacketOwner {
  dataPackets?: { [C in DataPacketCase]?: DataPacketHandler<C> };
}

/**
 * An extension that contributes to the sync state the room sends on resume.
 * @experimental
 */
export interface SyncStateProvider {
  /** Local data track publications. */
  syncState?(): PublishDataTrackResponse[];
}

/**
 * An extension that adds methods to the room, copied onto it under the SDK's method names.
 * @experimental
 */
export interface RoomApiProvider<RoomApi = {}> {
  room: RoomApi;
}

/**
 * An extension that adds methods to the local participant, copied onto it.
 * @experimental
 */
export interface LocalParticipantApiProvider<LocalParticipantApi = {}> {
  localParticipant: LocalParticipantApi;
}

/**
 * An extension with something to release.
 * @experimental
 */
export interface Disposable {
  /** Called from `Room.dispose()`, in reverse install order. Must be synchronous. */
  dispose(): void;
}

/**
 * What `install` returns: the APIs plus every contribution to core an extension can opt into,
 * all optional. An extension declares the narrower type it uses, such as
 * `RoomApiProvider<RpcRoomApi> & LocalParticipantApiProvider<RpcLocalParticipantApi> & DataPacketOwner`, so a missing
 * API or an undeclared contribution is a type error. Extra members are not copied anywhere;
 * dependent extensions read them through `ctx.get(extension)`. The room's own typing
 * (`ExtensionApis`) comes from the `RoomExtension<RoomApi, LocalParticipantApi>` generics, which each
 * extension pins with `satisfies`.
 * @experimental
 */
export type ExtensionResult<RoomApi = {}, LocalParticipantApi = {}> = Partial<
  RoomApiProvider<RoomApi> & LocalParticipantApiProvider<LocalParticipantApi> & Disposable
> &
  EngineHooks &
  ConnectionHooks &
  DiagnosticsHooks &
  ParticipantHooks &
  DataPacketOwner &
  Partial<CoreSlots> &
  SyncStateProvider;

/** @experimental */
export type DataPacketHandler<C extends DataPacketCase> = (
  value: DataPacketValue<C>,
  packet: DataPacket,
  encryptionType: Encryption_Type,
  participant: RemoteParticipant | undefined,
) => void;

/**
 * The values core reads from extensions. Core copies them off every install result into one
 * store that it and the local participant read; `ctx.slot()` reads it too. Adding one is a
 * member here, its key in `SLOT_KEYS`, and the read in core.
 * @experimental
 */
export interface CoreSlots {
  /** The E2EE manager `RTCEngine` and the publish path encrypt through (`e2ee`). */
  e2eeManager: BaseE2EEManager;
  /**
   * The frame metadata options the engine's sender transform, the join capability and
   * `publishTrack` read (`frameMetadata`).
   */
  frameMetadataOptions: FrameMetadataOptions;
  /** Opens an outgoing byte stream (`dataStreams`); the preconnect audio buffer goes through it. */
  byteStreamOpener: (options?: StreamBytesOptions) => Promise<ByteStreamWriter>;
  /** The video publish pipeline (`video`). Without one, publishing a video track throws. */
  videoPublisher: VideoPublisher;
  /**
   * What the room's log contexts carry under `LOG_OWNER` (`telemetry`), so a warning is filed
   * under the room that logged it. A plain value, never an object that could keep the room alive.
   */
  logOwner: string;
}

/**
 * An extension that supplies the named slots: `SlotProvider<'byteStreamOpener'>`. A provider
 * whose value is conditional declares `Partial<SlotProvider<...>>`.
 * @experimental
 */
export type SlotProvider<K extends keyof CoreSlots> = Pick<CoreSlots, K>;

/** @internal the keys core copies off an install result */
export const SLOT_KEYS = [
  'e2eeManager',
  'frameMetadataOptions',
  'byteStreamOpener',
  'videoPublisher',
  'logOwner',
] as const satisfies readonly (keyof CoreSlots)[];

/** @experimental */
export type DataPacketCase = NonNullable<DataPacket['value']['case']>;
/** @experimental */
export type DataPacketValue<C extends DataPacketCase> = Extract<
  DataPacket['value'],
  { case: C }
>['value'];

/**
 * What core exposes to an extension at install time. Everything the extension contributes goes
 * through its install result instead. Everything else it needs (`remoteParticipants`,
 * `localParticipant`, `emit`, `options`, `engine`) is public on the room already.
 * @experimental
 */
export interface ExtensionContext {
  log: StructuredLogger;
  /** The `install` result of an already installed extension (a hard dependency). */
  get<E extends RoomExtension<any, any>>(ext: E): ReturnType<E['install']>;
  /** Reads a slot. Slots of the whole list are filled before any `onEngineCreated` runs. */
  slot<K extends keyof CoreSlots>(slot: K): CoreSlots[K] | undefined;
  /** Returns the remote participant for an identity, creating it from `info` when new. */
  getOrCreateParticipant(identity: string, info: ParticipantInfo): RemoteParticipant;
  /** Puts the room into the connected state without a server (`simulatedParticipants`). */
  simulateConnected(roomInfo: RoomModel, localParticipantInfo: ParticipantInfo): void;
  /** A silent audio track the room hands back to the shared source on disconnect. */
  acquireEmptyAudioStreamTrack(): MediaStreamTrack;
  /** Emits the transcription events for a transcription rebuilt from `lk.transcription` streams. */
  handleTranscription(transcription: TranscriptionModel): void;
}

type UnionToIntersection<U> = (U extends any ? (x: U) => void : never) extends (x: infer I) => void
  ? I
  : never;

// An extension without a room or participant API infers `unknown` there, which would swallow the
// other extensions' APIs in the union below, so it counts as `{}`.
type Known<T> = unknown extends T ? {} : T;
type ApiOf<E> = E extends RoomExtension<infer R, any> ? Known<R> : never;
type LocalOf<E> = E extends RoomExtension<any, infer L> ? Known<L> : never;
type Deps<E> = E extends { requires: readonly (infer D)[] } ? D | Deps<D> : never;
type All<E> = E | Deps<E>;

/**
 * The methods a set of extensions (and their dependencies) adds to a room and its local participant.
 * @experimental
 */
export type ExtensionApis<E> = UnionToIntersection<ApiOf<All<E>>> & {
  localParticipant: UnionToIntersection<LocalOf<All<E>>>;
};

/**
 * An extension with its options bound.
 * @experimental
 */
export type ConfiguredExtension<
  Result extends ExtensionResult<any, any>,
  Requires extends readonly RoomExtension<any, any>[],
> = {
  readonly key: symbol;
  readonly requires: Requires;
  install(room: CoreRoom, ctx: ExtensionContext): Result;
};

/**
 * An extension that takes options. Listed bare (`[e2ee]`) it installs from the room options the
 * full `Room` uses today; called (`[e2ee(options)]`) it installs with those options. A function
 * (`e2ee(() => options)`) is evaluated inside each room's constructor, for resources such as
 * workers that must be per room.
 * @experimental
 */
export type ConfigurableExtension<
  Result extends ExtensionResult<any, any>,
  Options,
  Requires extends readonly RoomExtension<any, any>[],
> = ConfiguredExtension<Result, Requires> &
  ((options: Options | (() => Options)) => ConfiguredExtension<Result, Requires>);

/**
 * Builds a {@link ConfigurableExtension}. The option type comes from the `options` parameter.
 * @experimental
 */
export function defineExtension<
  Result extends ExtensionResult<any, any>,
  Options,
  const Requires extends readonly RoomExtension<any, any>[] = [],
>(
  name: string,
  requires: Requires,
  install: (room: CoreRoom, ctx: ExtensionContext, options: Options | undefined) => Result,
): ConfigurableExtension<Result, Options, Requires> {
  const key = Symbol(`lk.extension.${name}`);
  const configure = (
    options?: Options | (() => Options),
  ): ConfiguredExtension<Result, Requires> => ({
    key,
    requires,
    install: (room, ctx) =>
      install(room, ctx, typeof options === 'function' ? (options as () => Options)() : options),
  });
  return Object.assign((options: Options | (() => Options)) => configure(options), configure());
}

/**
 * Installs extensions on a room: dependencies first, each key once. An extension the caller
 * lists explicitly wins over the default a dependency would pull in, whatever the order.
 * @experimental
 */
export function installExtensions(
  room: CoreRoom,
  extensions: readonly RoomExtension<any, any>[],
): void {
  const explicit = new Map<symbol, RoomExtension<any, any>>();
  for (const ext of extensions) {
    if (explicit.has(ext.key)) {
      // @throws-transformer ignore - programmer error
      throw new Error(`extension '${String(ext.key)}' is listed twice`);
    }
    explicit.set(ext.key, ext);
  }
  const resolved: RoomExtension<any, any>[] = [];
  const resolvedKeys = new Set<symbol>();
  const add = (ext: RoomExtension<any, any>, stack: symbol[]) => {
    const chosen = explicit.get(ext.key) ?? ext;
    if (stack.includes(chosen.key)) {
      // @throws-transformer ignore - programmer error
      throw new Error(`extension '${String(chosen.key)}' depends on itself`);
    }
    if (resolvedKeys.has(chosen.key)) {
      return;
    }
    resolvedKeys.add(chosen.key);
    chosen.requires?.forEach((dep) => add(dep, [...stack, chosen.key]));
    resolved.push(chosen);
  };
  extensions.forEach((ext) => add(ext, []));
  room.installExtensions(resolved);
}

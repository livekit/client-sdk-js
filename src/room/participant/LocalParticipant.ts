import { Mutex } from '@livekit/mutex';
import {
  AddTrackRequest,
  AudioTrackFeature,
  BackupCodecPolicy,
  Codec,
  DataPacket,
  DataPacket_Kind,
  Encryption_Type,
  JoinResponse,
  PacketTrailerFeature,
  ParticipantInfo,
  RequestResponse,
  RequestResponse_Reason,
  SimulcastCodec,
  SipDTMF,
  TrackInfo,
  TrackUnpublishedResponse,
  UserPacket,
} from '@livekit/protocol';
import { SignalConnectionState } from '../../api/SignalClient';
import {
  getFrameMetadataFeatures,
  getFrameMetadataPublishOptions,
  getPublishFrameMetadata,
  hasFrameMetadataPublishOptions,
  isFrameMetadataSupported,
  setPublishFrameMetadata,
} from '../../frameMetadata/utils';
import type { InternalRoomOptions } from '../../options';
import type { NonSharedUint8Array } from '../../type-polyfills/non-shared-typed-arrays';
import TypedPromise from '../../utils/TypedPromise';
import { cloneDeep } from '../../utils/cloneDeep';
import DeviceManager from '../DeviceManager';
import { PCTransportState } from '../PCTransportManager';
import {
  type PreparePublicationOptions,
  PreparedPublicationState,
  snapshotPublishOptions,
} from '../PreparedPublication';
import type RTCEngine from '../RTCEngine';
import { DataChannelKind } from '../RTCEngine';
import {
  LivekitError,
  NegotiationError,
  PublishTrackError,
  SignalRequestError,
  TrackInvalidError,
  UnexpectedConnectionState,
} from '../errors';
import { EngineEvent, ParticipantEvent, TrackEvent } from '../events';
import type { CoreSlots, RoomDiagnostic } from '../extensions';
import LocalAudioTrack from '../track/LocalAudioTrack';
import LocalTrack from '../track/LocalTrack';
import LocalTrackPublication from '../track/LocalTrackPublication';
import type LocalVideoTrack from '../track/LocalVideoTrack';
import { Track } from '../track/Track';
import { createLocalTracks, getVideoCapture } from '../track/create';
import type {
  AudioCaptureOptions,
  AudioCodecOptions,
  CreateLocalTracksOptions,
  ScreenShareCaptureOptions,
  TrackPublishOptions,
  VideoCaptureOptions,
  VideoCodec,
} from '../track/options';
import {
  getLogContextFromTrack,
  getTrackSourceFromProto,
  mergeDefaultOptions,
  sourceToKind,
} from '../track/utils';
import type { DataPublishOptions } from '../types';
import {
  Future,
  isAudioTrack,
  isDeviceAcquisitionFailure,
  isFireFox,
  isLocalAudioTrack,
  isLocalTrack,
  isLocalVideoTrack,
  isPermissionDeniedError,
  isReactNative,
  isVideoTrack,
  isWeb,
  sleep,
} from '../utils';
import Participant from './Participant';
import type { ParticipantTrackPermission } from './ParticipantTrackPermission';
import { trackPermissionToProto } from './ParticipantTrackPermission';
import type RemoteParticipant from './RemoteParticipant';

function isG711Codec(
  selection: AudioCodecOptions | undefined,
): selection is Extract<AudioCodecOptions, { codec: 'pcma' | 'pcmu' }> {
  return selection?.codec === 'pcma' || selection?.codec === 'pcmu';
}

function applyAudioCodecOptions(opts: TrackPublishOptions): AudioCodecOptions | undefined {
  const preference = opts.audioCodec;
  const selection: AudioCodecOptions | undefined =
    typeof preference === 'string' ? { codec: preference } : preference;
  if (!selection) return;
  opts.audioCodec = selection;
  opts.red = selection.codec === 'red';
  if (isG711Codec(selection)) {
    opts.dtx = false;
    opts.forceStereo = false;
  } else {
    opts.dtx = selection.dtx ?? opts.dtx;
    opts.forceStereo = selection.stereo ?? opts.forceStereo;
  }
  return selection;
}

function audioEncoding(
  opts: TrackPublishOptions,
  selection: AudioCodecOptions | undefined,
): RTCRtpEncodingParameters {
  const preset = opts.audioPreset;
  const priority = preset?.priority ?? 'high';
  return {
    maxBitrate: isG711Codec(selection) ? undefined : (selection?.maxBitrate ?? preset?.maxBitrate),
    priority,
    networkPriority: priority,
  };
}

/**
 * The video publish pipeline. The `video` extension sets it on the local participant; without it,
 * publishing a video track throws.
 * @experimental
 */
export interface VideoPublisher {
  /** Computes a conservative, device-free initial video envelope. Unsupported configurations defer. */
  prepareInitial?(
    format: { width: number; height: number; frameRate?: number },
    opts: TrackPublishOptions,
    req: AddTrackRequest,
  ): { encodings: RTCRtpEncodingParameters[]; startBitrate: number } | undefined;

  /**
   * Chooses the codec, settles simulcast and SVC and fills `req` (dimensions, layers, codecs).
   * Returns the encodings for the sender.
   */
  prepare(
    track: LocalVideoTrack,
    opts: TrackPublishOptions,
    req: AddTrackRequest,
  ): Promise<RTCRtpEncodingParameters[]>;
  /** Runs once the sender exists: degradation preference and start bitrate. */
  senderCreated(
    track: LocalVideoTrack,
    opts: TrackPublishOptions,
    encodings: RTCRtpEncodingParameters[] | undefined,
    req: AddTrackRequest,
  ): void;
  /** The server may answer with another primary codec. Returns recomputed encodings when it did. */
  serverCodecChanged(
    track: LocalVideoTrack,
    opts: TrackPublishOptions,
    info: TrackInfo,
    req: AddTrackRequest,
  ): RTCRtpEncodingParameters[] | undefined;
  createScreenTracks(options?: ScreenShareCaptureOptions): Promise<LocalTrack[]>;
}

export class LocalParticipant extends Participant {
  audioTrackPublications: Map<string, LocalTrackPublication>;

  videoTrackPublications: Map<string, LocalTrackPublication>;

  /** map of track sid => all published tracks */
  trackPublications: Map<string, LocalTrackPublication>;

  /** @internal */
  engine: RTCEngine;

  /** @internal */
  activeDeviceMap: Map<MediaDeviceKind, string>;

  /** @internal */
  pendingPublishing = new Set<Track.Source>();

  /**
   * Set by the room: reserves a sender for a publication whose media is not attached yet, so it is
   * announced without waiting for capture or for the connection. @internal
   */
  reservePublication?: (options: PreparePublicationOptions) => PreparedPublicationState | undefined;

  /** @internal Set by the room: hands a diagnostic to the extensions that observe it. */
  diagnose?: (event: RoomDiagnostic) => void;

  private pendingPublishPromises = new Map<LocalTrack, Promise<LocalTrackPublication>>();

  /** Tracks published before the signal connected, while their reservation is pending. */
  private pendingReservations = new Map<
    LocalTrack,
    { prepared: PreparedPublicationState; publishing: Promise<LocalTrackPublication> }
  >();

  private republishPromise: Promise<void> | undefined;

  private cameraError: Error | undefined;

  private microphoneError: Error | undefined;

  private participantTrackPermissions: Array<ParticipantTrackPermission> = [];

  private allParticipantsAllowedToSubscribe: boolean = true;

  // keep a pointer to room options
  private roomOptions: InternalRoomOptions;

  private encryptionType: Encryption_Type = Encryption_Type.NONE;

  private e2eeStateMutex = new Mutex();

  private reconnectFuture?: Future<void, Error>;

  private signalConnectedFuture?: Future<void, Error>;

  private activeAgentFuture?: Future<RemoteParticipant, Error>;

  private firstActiveAgent?: RemoteParticipant;

  private pendingSignalRequests: Map<
    number,
    {
      resolve: (arg: any) => void;
      reject: (reason: LivekitError) => void;
      values: Partial<Record<keyof LocalParticipant, any>>;
    }
  >;

  /** @internal */
  enabledPublishVideoCodecs: Codec[] = [];

  /** The room's extension slots; the install result of an extension fills them. */
  private readonly slots: Partial<CoreSlots>;

  /** @internal */
  constructor(
    sid: string,
    identity: string,
    engine: RTCEngine,
    options: InternalRoomOptions,
    slots: Partial<CoreSlots> = {},
  ) {
    super(sid, identity, undefined, undefined, undefined, {
      loggerName: options.loggerName,
      loggerContextCb: () => this.engine.logContext,
    });
    this.slots = slots;
    this.audioTrackPublications = new Map();
    this.videoTrackPublications = new Map();
    this.trackPublications = new Map();
    this.engine = engine;
    this.roomOptions = options;
    this.setupEngine(engine);
    this.activeDeviceMap = new Map([
      ['audioinput', 'default'],
      ['videoinput', 'default'],
      ['audiooutput', 'default'],
    ]);
    this.pendingSignalRequests = new Map();
  }

  get lastCameraError(): Error | undefined {
    return this.cameraError;
  }

  get lastMicrophoneError(): Error | undefined {
    return this.microphoneError;
  }

  get isE2EEEnabled(): boolean {
    return this.encryptionType !== Encryption_Type.NONE;
  }

  getTrackPublication(source: Track.Source): LocalTrackPublication | undefined {
    const track = super.getTrackPublication(source);
    if (track) {
      return track as LocalTrackPublication;
    }
  }

  getTrackPublicationByName(name: string): LocalTrackPublication | undefined {
    const track = super.getTrackPublicationByName(name);
    if (track) {
      return track as LocalTrackPublication;
    }
  }

  /**
   * @internal
   */
  setupEngine(engine: RTCEngine) {
    this.engine = engine;
    this.engine.on(EngineEvent.RemoteMute, (trackSid: string, muted: boolean) => {
      const pub = this.trackPublications.get(trackSid);
      if (!pub || !pub.track) {
        return;
      }
      if (muted) {
        pub.mute();
      } else {
        pub.unmute();
      }
    });

    if (this.signalConnectedFuture?.isResolved) {
      this.signalConnectedFuture = undefined;
    }

    this.engine
      .on(EngineEvent.Connected, this.handleReconnected)
      .on(EngineEvent.SignalConnected, this.handleSignalConnected)
      .on(EngineEvent.SignalRestarted, this.handleReconnected)
      .on(EngineEvent.SignalResumed, this.handleReconnected)
      .on(EngineEvent.Restarting, this.handleReconnecting)
      .on(EngineEvent.Resuming, this.handleReconnecting)
      .on(EngineEvent.LocalTrackUnpublished, this.handleLocalTrackUnpublished)
      .on(EngineEvent.Closing, this.handleClosing)
      .on(EngineEvent.SignalRequestResponse, this.handleSignalRequestResponse);
  }

  private handleReconnecting = () => {
    if (!this.reconnectFuture) {
      this.reconnectFuture = new Future<void, Error>();
    }
  };

  private handleReconnected = () => {
    this.reconnectFuture?.resolve?.();
    this.reconnectFuture = undefined;
    this.updateTrackSubscriptionPermissions();
  };

  private handleClosing = () => {
    if (this.reconnectFuture) {
      // @throws-transformer ignore - introduced due to adding Throws into Future, investigate this
      // further
      this.reconnectFuture.promise.catch((e) =>
        this.log.warn('reconnect attempt was interrupted', { error: e }),
      );
      this.reconnectFuture?.reject?.(new Error('Got disconnected during reconnection attempt'));
      this.reconnectFuture = undefined;
    }
    if (this.signalConnectedFuture) {
      this.signalConnectedFuture.reject?.(new Error('Got disconnected without signal connected'));
      this.signalConnectedFuture = undefined;
    }

    this.activeAgentFuture?.reject?.(new Error('Got disconnected without active agent present'));
    this.activeAgentFuture = undefined;
    this.firstActiveAgent = undefined;
  };

  private handleSignalConnected = (joinResponse: JoinResponse) => {
    const { participant } = joinResponse;
    if (participant && this.identity !== '' && participant.identity !== this.identity) {
      // the room rejects a join that assigns another identity: apply nothing and release no
      // publish that waits for the engine
      return;
    }
    if (participant) {
      this.updateInfo(participant);
    }
    if (!this.signalConnectedFuture) {
      this.signalConnectedFuture = new Future<void, Error>();
    }

    this.signalConnectedFuture.resolve?.();
  };

  private handleSignalRequestResponse = (response: RequestResponse) => {
    const { requestId, reason, message } = response;
    const targetRequest = this.pendingSignalRequests.get(requestId);
    if (targetRequest) {
      if (reason !== RequestResponse_Reason.OK) {
        targetRequest.reject(new SignalRequestError(message, reason));
      }
      this.pendingSignalRequests.delete(requestId);
    }
  };

  /**
   * Sets and updates the metadata of the local participant.
   * Note: this requires `canUpdateOwnMetadata` permission.
   * method will throw if the user doesn't have the required permissions
   * @param metadata
   */
  async setMetadata(metadata: string): Promise<void> {
    await this.requestMetadataUpdate({ metadata });
  }

  /**
   * Sets and updates the name of the local participant.
   * Note: this requires `canUpdateOwnMetadata` permission.
   * method will throw if the user doesn't have the required permissions
   * @param metadata
   */
  async setName(name: string): Promise<void> {
    await this.requestMetadataUpdate({ name });
  }

  /**
   * Set or update participant attributes. It will make updates only to keys that
   * are present in `attributes`, and will not override others.
   * Note: this requires `canUpdateOwnMetadata` permission.
   * @param attributes attributes to update
   */
  async setAttributes(attributes: Record<string, string>) {
    await this.requestMetadataUpdate({ attributes });
  }

  private async requestMetadataUpdate({
    metadata,
    name,
    attributes,
  }: {
    metadata?: string;
    name?: string;
    attributes?: Record<string, string>;
  }) {
    return new TypedPromise<void, Error>(async (resolve, reject) => {
      try {
        let isRejected = false;
        const requestId = await this.engine.client.sendUpdateLocalMetadata(
          metadata ?? this.metadata ?? '',
          name ?? this.name ?? '',
          attributes,
        );
        const startTime = performance.now();
        this.pendingSignalRequests.set(requestId, {
          resolve,
          reject: (error: LivekitError) => {
            reject(error);
            isRejected = true;
          },
          values: { name, metadata, attributes },
        });
        while (performance.now() - startTime < 5_000 && !isRejected) {
          if (
            (!name || this.name === name) &&
            (!metadata || this.metadata === metadata) &&
            (!attributes ||
              Object.entries(attributes).every(
                ([key, value]) =>
                  this.attributes[key] === value || (value === '' && !this.attributes[key]),
              ))
          ) {
            this.pendingSignalRequests.delete(requestId);
            resolve();
            return;
          }
          await sleep(50);
        }
        reject(
          new SignalRequestError('Request to update local metadata timed out', 'TimeoutError'),
        );
      } catch (e: unknown) {
        if (e instanceof Error) {
          reject(e);
        } else {
          reject(new Error(String(e)));
        }
      }
    });
  }

  /**
   * Enable or disable a participant's microphone track.
   *
   * If a track has already published, it'll mute or unmute the track.
   * Resolves with a `LocalTrackPublication` instance if successful and `undefined` otherwise
   */
  setMicrophoneEnabled(
    enabled: boolean,
    options?: AudioCaptureOptions,
    publishOptions?: TrackPublishOptions,
  ): Promise<LocalTrackPublication | undefined> {
    return this.setTrackEnabled(Track.Source.Microphone, enabled, options, publishOptions);
  }

  /** @internal */
  async setE2EEEnabled(enabled: boolean) {
    const unlock = await this.e2eeStateMutex.lock();
    try {
      this.encryptionType = enabled ? Encryption_Type.GCM : Encryption_Type.NONE;
      await Promise.all(this.pendingPublishPromises.values());
      if (
        this.trackPublications.size === 0 ||
        Array.from(this.trackPublications.values()).every((pub) => pub.isEncrypted === enabled)
      ) {
        return;
      }
      await this.republishAllTracks(undefined, false);
    } finally {
      unlock();
    }
  }

  /**
   * Enable or disable publishing for a track by source. This serves as a simple
   * way to manage the common tracks (camera, mic, or screen share).
   * Resolves with LocalTrackPublication if successful and void otherwise
   * @internal
   */
  async setTrackEnabled(
    source: Extract<Track.Source, Track.Source.Camera>,
    enabled: boolean,
    options?: VideoCaptureOptions,
    publishOptions?: TrackPublishOptions,
  ): Promise<LocalTrackPublication | undefined>;
  async setTrackEnabled(
    source: Extract<Track.Source, Track.Source.Microphone>,
    enabled: boolean,
    options?: AudioCaptureOptions,
    publishOptions?: TrackPublishOptions,
  ): Promise<LocalTrackPublication | undefined>;
  async setTrackEnabled(
    source: Extract<Track.Source, Track.Source.ScreenShare>,
    enabled: boolean,
    options?: ScreenShareCaptureOptions,
    publishOptions?: TrackPublishOptions,
  ): Promise<LocalTrackPublication | undefined>;
  async setTrackEnabled(
    source: Track.Source,
    enabled: true,
    options?: VideoCaptureOptions | AudioCaptureOptions | ScreenShareCaptureOptions,
    publishOptions?: TrackPublishOptions,
  ) {
    this.log.debug('setTrackEnabled', { source, enabled });
    if (this.republishPromise) {
      await this.republishPromise;
    }
    let track = this.getTrackPublication(source);
    if (enabled) {
      if (track) {
        await track.unmute();
      } else {
        let localTracks: Array<LocalTrack> | undefined;
        if (this.pendingPublishing.has(source)) {
          const pendingTrack = await this.waitForPendingPublicationOfSource(source);
          if (!pendingTrack) {
            this.log.info('waiting for pending publication promise timed out', { source });
          }
          await pendingTrack?.unmute();
          return pendingTrack;
        }
        this.pendingPublishing.add(source);
        let prepared: PreparedPublicationState | undefined;
        let settleReservation: ((error: unknown) => unknown) | undefined;
        const startedAt = performance.now();
        try {
          switch (source) {
            case Track.Source.Camera:
              localTracks = await this.createTracks({
                video: (options as VideoCaptureOptions | undefined) ?? true,
              });

              break;
            case Track.Source.Microphone: {
              prepared = this.reservePublication?.({
                source: Track.Source.Microphone,
                publishOptions: { ...publishOptions },
              });
              settleReservation = prepared && this.limitRegistration(prepared);
              localTracks = await this.createTracks({
                audio: (options as AudioCaptureOptions | undefined) ?? true,
              });
              break;
            }
            case Track.Source.ScreenShare:
              localTracks = await this.requireVideoPublisher().createScreenTracks({
                ...(options as ScreenShareCaptureOptions | undefined),
              });
              break;
            default:
              throw new TrackInvalidError(source);
          }
        } catch (e: unknown) {
          localTracks?.forEach((tr) => {
            tr.stop();
          });
          if (e instanceof Error) {
            this.diagnose?.({ type: 'captureFailed', source, error: e, startedAt });
            this.emit(ParticipantEvent.MediaDevicesError, e, sourceToKind(source));
          }
          prepared?.cancel().catch(() => {});
          this.pendingPublishing.delete(source);
          throw e;
        }

        for (const localTrack of localTracks) {
          const opts: TrackPublishOptions = {
            ...this.roomOptions.publishDefaults,
            ...publishOptions,
          };
          if (
            source === Track.Source.Microphone &&
            isAudioTrack(localTrack) &&
            opts.preConnectBuffer
          ) {
            this.log.info('starting preconnect buffer for microphone');
            localTrack.startPreConnectBuffer();
          }
        }

        try {
          const publishPromises: Array<Promise<LocalTrackPublication>> = [];
          for (const localTrack of localTracks) {
            this.log.info('publishing track', getLogContextFromTrack(localTrack));

            publishPromises.push(
              prepared && localTrack.kind === Track.Kind.Audio
                ? prepared.attachTrack(localTrack)
                : this.publishTrack(localTrack, publishOptions),
            );
          }
          const publishedTracks = await Promise.all(publishPromises);

          // for screen share publications including audio, this will only return the screen share publication, not the screen share audio one
          // revisit if we want to return an array of tracks instead for v2
          [track] = publishedTracks;
        } catch (e) {
          localTracks?.forEach((tr) => {
            tr.stop();
          });
          throw settleReservation ? settleReservation(e) : e;
        } finally {
          this.pendingPublishing.delete(source);
        }
      }
    } else {
      if (!track?.track && this.pendingPublishing.has(source)) {
        // if there's no track available yet first wait for pending publishing promises of that source to see if it becomes available
        track = await this.waitForPendingPublicationOfSource(source);
        if (!track) {
          this.log.info('waiting for pending publication promise timed out', { source });
        }
      }
      if (track && track.track) {
        // screenshare cannot be muted, unpublish instead
        if (source === Track.Source.ScreenShare) {
          const unpublishPromises = [this.unpublishTrack(track.track)];
          const screenAudioTrack = this.getTrackPublication(Track.Source.ScreenShareAudio);
          if (screenAudioTrack && screenAudioTrack.track) {
            unpublishPromises.push(this.unpublishTrack(screenAudioTrack.track));
          }
          [track] = await Promise.all(unpublishPromises);
        } else {
          await track.mute();
        }
      }
    }
    return track;
  }

  /**
   * Create local camera and/or microphone tracks
   * @param options
   * @returns
   */
  async createTracks(options?: CreateLocalTracksOptions): Promise<LocalTrack[]> {
    options ??= {};

    const mergedOptionsWithProcessors = mergeDefaultOptions(
      options,
      this.roomOptions?.audioCaptureDefaults,
      this.roomOptions?.videoCaptureDefaults,
    );

    try {
      const tracks = await createLocalTracks(mergedOptionsWithProcessors, {
        loggerName: this.roomOptions.loggerName,
        loggerContextCb: () => this.logContext,
      });
      const localTracks = await Promise.all(
        tracks.map(async (track) => {
          if (isAudioTrack(track)) {
            this.microphoneError = undefined;
            await track.setAudioContext(this.audioContext);
            track.source = Track.Source.Microphone;
            this.emit(ParticipantEvent.AudioStreamAcquired);
          }
          if (isVideoTrack(track)) {
            this.cameraError = undefined;
            track.source = Track.Source.Camera;
          }
          return track;
        }),
      );
      return localTracks;
    } catch (err) {
      if (err instanceof Error) {
        if (options.audio) {
          this.microphoneError = err;
        }
        if (options.video) {
          this.cameraError = err;
        }
      }

      throw err;
    }
  }

  /** @internal logger options for tracks this participant creates */
  get trackLoggerOptions() {
    return { loggerName: this.roomOptions.loggerName, loggerContextCb: () => this.logContext };
  }

  private requireVideoPublisher(): VideoPublisher {
    if (!this.slots.videoPublisher) {
      throw new TrackInvalidError(
        'video publishing is not available in this build, add the video extension',
      );
    }
    return this.slots.videoPublisher;
  }

  /** Builds a room-owned, device-free publication plan. @internal */
  preparePublication(
    input: PreparePublicationOptions,
    release: (prepared: PreparedPublicationState) => void,
  ): PreparedPublicationState {
    const specification = cloneDeep(input);
    if (input.publishOptions)
      specification.publishOptions = snapshotPublishOptions(input.publishOptions);
    const opts: TrackPublishOptions = snapshotPublishOptions({
      ...this.roomOptions.publishDefaults,
      ...specification.publishOptions,
      source: specification.source,
    });
    if (
      specification.source !== Track.Source.Microphone &&
      specification.source !== Track.Source.Camera
    ) {
      throw new TrackInvalidError('only microphone and camera publications can be prepared');
    }
    let audioCodec: AudioCodecOptions | undefined;
    if (specification.source === Track.Source.Microphone) {
      if (
        specification.format &&
        specification.publishOptions?.forceStereo !== undefined &&
        specification.publishOptions.forceStereo !== (specification.format.channelCount === 2)
      ) {
        throw new TrackInvalidError('audio format and forceStereo disagree');
      }
      opts.forceStereo = specification.format
        ? specification.format.channelCount === 2
        : (opts.forceStereo ?? false);
      audioCodec = applyAudioCodecOptions(opts);
      if (opts.forceStereo) {
        opts.dtx ??= false;
        opts.red ??= false;
      }
    }
    const req = new AddTrackRequest();
    const video = specification.source === Track.Source.Camera;
    if (
      video &&
      (![specification.format.width, specification.format.height].every(
        (n) => Number.isFinite(n) && n > 0,
      ) ||
        (specification.format.frameRate !== undefined &&
          (!Number.isFinite(specification.format.frameRate) ||
            specification.format.frameRate <= 0)))
    ) {
      throw new TrackInvalidError(
        'video format must have positive finite dimensions and frame rate',
      );
    }
    const initialVideo =
      specification.source === Track.Source.Camera
        ? this.slots.videoPublisher?.prepareInitial?.(specification.format, opts, req)
        : undefined;
    const encodings = video ? initialVideo?.encodings : [audioEncoding(opts, audioCodec)];
    const codec = video ? (opts.videoCodec ?? 'vp8') : 'opus';
    const available =
      typeof RTCRtpSender !== 'undefined' &&
      RTCRtpSender.getCapabilities?.(video ? 'video' : 'audio')?.codecs.some(
        (c) => c.mimeType.toLowerCase() === `${video ? 'video' : 'audio'}/${codec}`,
      );
    // The initial sender pins a codec. Use ordinary publication for G.711 to retain SFU fallback.
    const eligible =
      !isG711Codec(audioCodec) &&
      !!available &&
      !!encodings &&
      !isReactNative() &&
      !this.slots.e2eeManager &&
      !this.slots.frameMetadataOptions &&
      !opts.frameMetadata;
    const prepared = new PreparedPublicationState(
      specification.source === Track.Source.Camera
        ? { ...specification, format: { ...specification.format } }
        : { ...specification },
      opts,
      encodings ?? [],
      codec,
      eligible,
      (track, plan) => this.publishSpanned(track, opts, false, plan),
      release,
    );
    if (specification.source === Track.Source.Camera) {
      prepared.startBitrate = initialVideo?.startBitrate;
      prepared.request.width = req.width;
      prepared.request.height = req.height;
      prepared.request.layers = req.layers;
      prepared.request.simulcastCodecs = req.simulcastCodecs;
    } else {
      if (opts.forceStereo) prepared.request.audioFeatures.push(AudioTrackFeature.TF_STEREO);
      if (opts.dtx === false) prepared.request.audioFeatures.push(AudioTrackFeature.TF_NO_DTX);
      if (opts.preConnectBuffer)
        prepared.request.audioFeatures.push(AudioTrackFeature.TF_PRECONNECT_BUFFER);
    }
    return prepared;
  }

  /** The LocalTrack to publish for `track`, wrapping a MediaStreamTrack. Synchronous. */
  private toLocalTrack(track: LocalTrack | MediaStreamTrack): LocalTrack {
    let defaultConstraints: MediaTrackConstraints | undefined;
    if (track instanceof MediaStreamTrack) {
      defaultConstraints = track.getConstraints();
    } else {
      // we want to access constraints directly as `track.mediaStreamTrack`
      // might be pointing to a non-device track (e.g. processed track) already
      defaultConstraints = track.constraints;
      let deviceKind: MediaDeviceKind | undefined = undefined;
      switch (track.source) {
        case Track.Source.Microphone:
          deviceKind = 'audioinput';
          break;
        case Track.Source.Camera:
          deviceKind = 'videoinput';
        default:
          break;
      }
      if (deviceKind && this.activeDeviceMap.has(deviceKind)) {
        defaultConstraints = {
          ...defaultConstraints,
          deviceId: this.activeDeviceMap.get(deviceKind),
        };
      }
    }
    // convert raw media track into audio or video track
    if (track instanceof MediaStreamTrack) {
      switch (track.kind) {
        case 'audio':
          track = new LocalAudioTrack(track, defaultConstraints, true, this.audioContext, {
            loggerName: this.roomOptions.loggerName,
            loggerContextCb: () => this.logContext,
          });
          break;
        case 'video':
          track = getVideoCapture().createTrack(
            track,
            defaultConstraints,
            true,
            this.trackLoggerOptions,
          );
          break;
        default:
          throw new TrackInvalidError(`unsupported MediaStreamTrack kind ${track.kind}`);
      }
    } else {
      track.updateLoggerOptions({
        loggerName: this.roomOptions.loggerName,
        loggerContextCb: () => this.logContext,
      });
    }
    return track;
  }

  /** The publish options for `track` and whether it publishes stereo. Synchronous. */
  private publishOptionsFor(track: LocalTrack, options?: TrackPublishOptions) {
    const opts: TrackPublishOptions = {
      ...this.roomOptions.publishDefaults,
      ...options,
    };
    if (track.kind === Track.Kind.Audio) applyAudioCodecOptions(opts);
    const isStereoInput =
      ('channelCount' in track.mediaStreamTrack.getSettings() &&
        // @ts-ignore `channelCount` on getSettings() is currently only available for Safari, but is generally the best way to determine a stereo track https://developer.mozilla.org/en-US/docs/Web/API/MediaTrackSettings/channelCount
        track.mediaStreamTrack.getSettings().channelCount === 2) ||
      track.mediaStreamTrack.getConstraints().channelCount === 2;
    const isStereo = opts.forceStereo ?? isStereoInput;

    // disable dtx for stereo track if not enabled explicitly
    if (isStereo) {
      if (opts.dtx === undefined) {
        this.log.debug(
          `Opus DTX will be disabled for stereo tracks by default. Enable them explicitly to make it work.`,
          getLogContextFromTrack(track),
        );
      }
      if (opts.red === undefined) {
        this.log.debug(
          `Opus RED will be disabled for stereo tracks by default. Enable them explicitly to make it work.`,
        );
      }
      opts.dtx ??= false;
      opts.red ??= false;
    }

    if (opts.source) {
      track.source = opts.source;
    }
    return { opts, isStereo };
  }

  /**
   * Reserves the publication of a microphone or camera track that exists before the signal
   * connects. The format comes from the track itself, so the reservation matches it exactly, and
   * the reservation carries the track's own mute state. Returns undefined when the track cannot be
   * reserved; it then publishes once the signal connects.
   */
  private reserveTrack(
    track: LocalTrack,
    opts: TrackPublishOptions,
    isStereo: boolean,
  ): Promise<LocalTrackPublication> | undefined {
    const settings = track.getSourceTrackSettings();
    const audio = track.kind === Track.Kind.Audio;
    const source = audio ? Track.Source.Microphone : Track.Source.Camera;
    // A track without a source (a custom feed) stays untagged and publishes as usual, so the device
    // controls never take it over.
    if (track.source !== source) return;
    let specification: PreparePublicationOptions;
    if (audio) {
      // stereo as publishTrack() decides it for the same track
      specification = {
        source: Track.Source.Microphone,
        publishOptions: { ...opts, forceStereo: isStereo },
      };
    } else {
      const { width, height, frameRate } = settings;
      if (!width || !height) return;
      specification = {
        source: Track.Source.Camera,
        format: { width, height, ...(frameRate ? { frameRate } : {}) },
        publishOptions: opts,
      };
    }
    const prepared = this.reservePublication?.(specification);
    if (!prepared) return;
    prepared.request.muted = track.isMuted;
    const settle = this.limitRegistration(prepared, () => track.stop());
    const publishing = prepared
      .attachTrack(track)
      .catch((error: unknown) => {
        throw settle(error);
      })
      .finally(() => this.pendingReservations.delete(track));
    // not in pendingPublishPromises: the publish continuation inside attachTrack() waits on those
    this.pendingReservations.set(track, { prepared, publishing });
    return publishing;
  }

  /**
   * Gives up on a reservation that is not registered within 15 s, as any publication made before
   * the signal connects does. Returns a function that turns the attachment's error into the
   * timeout error when the limit ran out.
   */
  private limitRegistration(prepared: PreparedPublicationState, onTimeout?: () => void) {
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      onTimeout?.();
      prepared.cancel().catch(() => {});
    }, 15_000);
    prepared.registration.then(
      () => clearTimeout(timeout),
      () => clearTimeout(timeout),
    );
    return (error: unknown) =>
      timedOut
        ? new PublishTrackError('publishing rejected as engine not connected within timeout', 408)
        : error;
  }

  /**
   * Publish a new track to the room
   * @param track
   * @param options
   */
  async publishTrack(track: LocalTrack | MediaStreamTrack, options?: TrackPublishOptions) {
    return this.publishSpanned(track, options, false);
  }

  /** Media whose publish attempt is being reported: a publish that re-enters reports once. */
  private reportedPublishes = new WeakSet();

  /** Reports each publish attempt, republishes included, to the extensions that observe the room. */
  private async publishSpanned(
    track: LocalTrack | MediaStreamTrack,
    options: TrackPublishOptions | undefined,
    isRepublish: boolean,
    prepared?: PreparedPublicationState,
  ) {
    // Before the signal connects, `publishTrack` reserves a sender, and the reservation's
    // attachment comes back here for the same track: that is one attempt, reported once. The
    // track is the identity, because a processor replaces its media in between. The media is the
    // identity of a raw `MediaStreamTrack`, which comes back wrapped in a new `LocalTrack`.
    const media = 'mediaStreamTrack' in track ? track.mediaStreamTrack : track;
    if (this.reportedPublishes.has(track) || this.reportedPublishes.has(media)) {
      return this.publishOrRepublishTrack(track, options, isRepublish, false, prepared);
    }
    this.reportedPublishes.add(track).add(media);
    const publish = {};
    this.diagnose?.({
      type: 'publishStarted',
      publish,
      kind: track.kind,
      source: 'source' in track ? track.source : undefined,
    });
    try {
      const publication = await this.publishOrRepublishTrack(
        track,
        options,
        isRepublish,
        false,
        prepared,
      );
      this.diagnose?.({ type: 'publishEnded', publish, publication });
      return publication;
    } catch (error) {
      this.diagnose?.({ type: 'publishEnded', publish, error });
      throw error;
    } finally {
      this.reportedPublishes.delete(track);
      this.reportedPublishes.delete(media);
    }
  }

  /**
   * Waits for the engine's next `Restarted` event. Unlike `engine.waitForRestarted`, this does
   * not short-circuit when `pcState === Connected` — at the point this is called (right after a
   * `NegotiationError`) the PC transport is still connected, but `fullReconnectOnNext` has been
   * set and `attemptReconnect` is queued via setTimeout. We need to wait for that restart to
   * actually complete (which clears `pendingTrackResolvers` via `cleanupClient`) before retrying.
   */
  private waitForNextEngineRestart(timeoutMs = 15_000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        this.engine.off(EngineEvent.Restarted, onRestarted);
        this.engine.off(EngineEvent.Closing, onClosing);
      };
      const onRestarted = () => {
        cleanup();
        resolve();
      };
      const onClosing = () => {
        cleanup();
        reject(new Error('engine closed before restart completed'));
      };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('timed out waiting for engine restart'));
      }, timeoutMs);
      this.engine.once(EngineEvent.Restarted, onRestarted);
      this.engine.once(EngineEvent.Closing, onClosing);
    });
  }

  private async publishOrRepublishTrack(
    track: LocalTrack | MediaStreamTrack,
    options?: TrackPublishOptions,
    isRepublish = false,
    hasRetriedAfterNegotiationError = false,
    prepared?: PreparedPublicationState,
  ): Promise<LocalTrackPublication> {
    // Before the signal connects, reserve here, ahead of every await below. connect() builds the
    // JOIN offer only after awaits of its own, so even Promise.all([connect(), publishTrack()])
    // puts the track into the JOIN.
    if (
      !prepared &&
      !isRepublish &&
      this.engine.client.currentState !== SignalConnectionState.CONNECTED
    ) {
      track = this.toLocalTrack(track);
      const pending = this.pendingReservations.get(track);
      if (pending) return pending.publishing;
      const publishing =
        this.pendingPublishPromises.has(track) ||
        [...this.trackPublications.values()].some((pub) => pub.track === track);
      if (!publishing) {
        const { opts, isStereo } = this.publishOptionsFor(track, options);
        const reserved = this.reserveTrack(track, opts, isStereo);
        if (reserved) return reserved;
      }
    }
    if (isLocalAudioTrack(track)) {
      await track.setAudioContext(this.audioContext);
    }

    await this.reconnectFuture?.promise;
    if (this.republishPromise && !isRepublish) {
      await this.republishPromise;
    }
    if (isLocalTrack(track) && this.pendingPublishPromises.has(track)) {
      await this.pendingPublishPromises.get(track);
    }
    track = this.toLocalTrack(track);

    // is it already published? if so skip
    let existingPublication: LocalTrackPublication | undefined;
    this.trackPublications.forEach((publication) => {
      if (!publication.track) {
        return;
      }
      if (publication.track === track) {
        existingPublication = <LocalTrackPublication>publication;
      }
    });

    if (existingPublication) {
      this.log.warn(
        'track has already been published, skipping',
        getLogContextFromTrack(existingPublication),
      );
      return existingPublication;
    }

    const { opts, isStereo } = this.publishOptionsFor(track, options);
    const publishPromise = new Promise<LocalTrackPublication>(async (resolve, reject) => {
      try {
        if (this.engine.client.currentState !== SignalConnectionState.CONNECTED) {
          this.log.debug('deferring track publication until signal is connected', {
            track: getLogContextFromTrack(track),
          });

          let publicationTimedOut = false;

          const timeout = setTimeout(() => {
            publicationTimedOut = true;
            if (!prepared) track.stop();
            reject(
              new PublishTrackError(
                'publishing rejected as engine not connected within timeout',
                408,
              ),
            );
          }, 15_000);
          try {
            await this.waitUntilEngineConnected();
          } finally {
            clearTimeout(timeout);
          }
          if (publicationTimedOut) {
            return;
          }
          const publication = await this.publish(track, opts, isStereo, prepared);
          resolve(publication);
        } else {
          try {
            const publication = await this.publish(track, opts, isStereo, prepared);
            resolve(publication);
          } catch (e) {
            reject(e);
          }
        }
      } catch (e) {
        reject(e);
      }
    });
    this.pendingPublishPromises.set(track, publishPromise);
    try {
      const publication = await publishPromise;
      return publication;
    } catch (e) {
      // The reservation owns a prepared attempt's retry/cancellation lifecycle. Do not
      // leave it waiting indefinitely for an unrelated future engine restart.
      if (!prepared && !hasRetriedAfterNegotiationError && e instanceof NegotiationError) {
        this.log.warn('negotiation due to track publish failed, retrying after reconnect', {
          error: e,
        });
        this.pendingPublishPromises.delete(track);
        await this.waitForNextEngineRestart();
        return await this.publishOrRepublishTrack(track, options, isRepublish, true);
      }
      throw e;
    } finally {
      this.pendingPublishPromises.delete(track);
    }
  }

  private waitUntilEngineConnected() {
    if (!this.signalConnectedFuture) {
      this.signalConnectedFuture = new Future<void, Error>();
    }
    return this.signalConnectedFuture.promise;
  }

  private hasPermissionsToPublish(track: LocalTrack): boolean {
    if (!this.permissions) {
      this.log.warn('no permissions present for publishing track', getLogContextFromTrack(track));
      return false;
    }
    const { canPublish, canPublishSources } = this.permissions;
    if (
      canPublish &&
      (canPublishSources.length === 0 ||
        canPublishSources.map((source) => getTrackSourceFromProto(source)).includes(track.source))
    ) {
      return true;
    }
    this.log.warn('insufficient permissions to publish', getLogContextFromTrack(track));
    return false;
  }

  private async publish(
    track: LocalTrack,
    opts: TrackPublishOptions,
    isStereo: boolean,
    prepared?: PreparedPublicationState,
  ) {
    const engine = this.engine;
    try {
      return await this.publishImpl(track, opts, isStereo, prepared);
    } catch (error) {
      if (prepared && !prepared.isCommitted) {
        track.off(TrackEvent.Muted, this.onTrackMuted);
        track.off(TrackEvent.Unmuted, this.onTrackUnmuted);
        track.off(TrackEvent.Ended, this.handleTrackEnded);
        track.off(TrackEvent.UpstreamPaused, this.onTrackUpstreamPaused);
        track.off(TrackEvent.UpstreamResumed, this.onTrackUpstreamResumed);
        track.off(TrackEvent.AudioTrackFeatureUpdate, this.onTrackFeatureUpdate);
        engine.cancelPendingTrack(track.mediaStreamTrack.id);
        engine.cancelPendingTrack(prepared.request.cid);
        const sender = track.sender;
        track.sender = undefined;
        if (sender && !engine.isClosed) {
          try {
            engine.removeTrack(sender);
            await engine.negotiate();
          } catch (cleanupError) {
            this.log.warn('failed to reconcile cancelled publication', { error: cleanupError });
          }
        }
      }
      throw error;
    }
  }

  private async publishImpl(
    track: LocalTrack,
    opts: TrackPublishOptions,
    isStereo: boolean,
    prepared?: PreparedPublicationState,
  ) {
    const engine = this.engine;
    const reserved = prepared ? await prepared.senderFor(track, engine) : undefined;
    if (!this.hasPermissionsToPublish(track)) {
      throw new PublishTrackError('failed to publish track, insufficient permissions', 403);
    }
    const existingTrackOfSource = Array.from(this.trackPublications.values()).find(
      (publishedTrack) => isLocalTrack(track) && publishedTrack.source === track.source,
    );
    if (existingTrackOfSource && track.source !== Track.Source.Unknown) {
      this.log.info(
        `publishing a second track with the same source: ${track.source}`,
        getLogContextFromTrack(track),
      );
    }
    if (opts.stopMicTrackOnMute && isAudioTrack(track)) {
      track.stopOnMute = true;
    }

    // handle track actions
    track.on(TrackEvent.Muted, this.onTrackMuted);
    track.on(TrackEvent.Unmuted, this.onTrackUnmuted);
    track.on(TrackEvent.Ended, this.handleTrackEnded);
    track.on(TrackEvent.UpstreamPaused, this.onTrackUpstreamPaused);
    track.on(TrackEvent.UpstreamResumed, this.onTrackUpstreamResumed);
    track.on(TrackEvent.AudioTrackFeatureUpdate, this.onTrackFeatureUpdate);

    const audioFeatures: AudioTrackFeature[] = [];
    const disableDtx = !(opts.dtx ?? true);

    const settings = track.getSourceTrackSettings();

    if (settings.autoGainControl) {
      audioFeatures.push(AudioTrackFeature.TF_AUTO_GAIN_CONTROL);
    }
    if (settings.echoCancellation) {
      audioFeatures.push(AudioTrackFeature.TF_ECHO_CANCELLATION);
    }
    if (settings.noiseSuppression) {
      audioFeatures.push(AudioTrackFeature.TF_NOISE_SUPPRESSION);
    }
    if (settings.channelCount && settings.channelCount > 1) {
      audioFeatures.push(AudioTrackFeature.TF_STEREO);
    }
    if (disableDtx) {
      audioFeatures.push(AudioTrackFeature.TF_NO_DTX);
    }
    if (isLocalAudioTrack(track) && track.hasPreConnectBuffer) {
      audioFeatures.push(AudioTrackFeature.TF_PRECONNECT_BUFFER);
    }
    const packetTrailerFeatures: PacketTrailerFeature[] =
      this.normalizeRequestedFrameMetadataOptions(track, opts);

    // create track publication from track
    const req = reserved
      ? prepared!.request
      : new AddTrackRequest({
          // get local track id for use during publishing
          cid: track.mediaStreamTrack.id,
          name: opts.name,
          type: Track.kindToProto(track.kind),
          muted: track.isMuted,
          source: Track.sourceToProto(track.source),
          disableDtx,
          encryption: this.encryptionType,
          stereo: isStereo,
          disableRed: this.isE2EEEnabled || !(opts.red ?? true),
          stream: opts?.stream,
          backupCodecPolicy: opts?.backupCodecPolicy as BackupCodecPolicy,
          audioFeatures,
          packetTrailerFeatures,
        });

    // compute encodings and layers for video
    let encodings: RTCRtpEncodingParameters[] | undefined;
    if (reserved) {
      encodings = prepared!.encodings;
    } else if (isLocalVideoTrack(track)) {
      encodings = await this.requireVideoPublisher().prepare(track, opts, req);
    } else if (track.kind === Track.Kind.Audio) {
      const audioCodec = typeof opts.audioCodec === 'object' ? opts.audioCodec : undefined;
      if (isG711Codec(audioCodec)) {
        req.simulcastCodecs = [new SimulcastCodec({ codec: audioCodec.codec, cid: req.cid })];
      }
      encodings = [audioEncoding(opts, audioCodec)];
    }

    if (!engine || engine.isClosed) {
      throw new UnexpectedConnectionState('cannot publish track when not connected');
    }

    const negotiate = async () => {
      if (!engine.pcManager) {
        throw new UnexpectedConnectionState('pcManager is not ready');
      }

      if (reserved) {
        prepared!.assertActive();
        // The SFU drops media of a track it thinks is muted. Unmute before the first packet goes
        // out, so both travel together. senderFor() already awaited the acceptance.
        const { sid } = await reserved.accepted;
        if (track.isMuted !== prepared!.request.muted) engine.updateMuteStatus(sid, track.isMuted);
        await reserved.transceiver.sender.replaceTrack(track.mediaStreamTrack);
        prepared!.assertActive();
        if (
          engine !== reserved.engine ||
          engine.isClosed ||
          engine.pcManager?.publisher !== reserved.transport
        ) {
          throw new UnexpectedConnectionState('connection changed while attaching prepared media');
        }
        track.sender = reserved.transceiver.sender;
        if (isLocalVideoTrack(track)) track.codec = prepared!.codec as VideoCodec;
      } else {
        track.sender = await engine.createSender(track, opts, encodings);
      }
      if (isLocalVideoTrack(track)) {
        track.publishOptions = opts;
      }
      this.emit(ParticipantEvent.LocalSenderCreated, track.sender, track);

      if (isLocalVideoTrack(track)) {
        this.requireVideoPublisher().senderCreated(track, opts, encodings, req);
      }

      if (encodings) {
        if (isFireFox() && track.kind === Track.Kind.Audio) {
          /* Refer to RFC https://datatracker.ietf.org/doc/html/rfc7587#section-6.1,
             livekit-server uses maxaveragebitrate=510000 in the answer sdp to permit client to
             publish high quality audio track. But firefox always uses this value as the actual
             bitrates, causing the audio bitrates to rise to 510Kbps in any stereo case unexpectedly.
             So the client need to modify maxaverragebitrates in answer sdp to user provided value to
             fix the issue.
           */
          let trackTransceiver: RTCRtpTransceiver | undefined = undefined;
          for (const transceiver of engine.pcManager.publisher.getTransceivers()) {
            if (transceiver.sender === track.sender) {
              trackTransceiver = transceiver;
              break;
            }
          }
          if (trackTransceiver) {
            engine.pcManager.publisher.setTrackCodecBitrate({
              transceiver: trackTransceiver,
              codec: 'opus',
              maxbr: encodings[0]?.maxBitrate ? encodings[0].maxBitrate / 1000 : 0,
            });
          }
        }
      }

      if (!reserved) await engine.negotiate();
    };

    let ti: TrackInfo;
    const addTrackPromise = new Promise<TrackInfo>(async (resolve, reject) => {
      try {
        ti = await (reserved ? reserved.accepted : engine.addTrack(req));
        resolve(ti);
      } catch (err) {
        if (track.sender && engine.pcManager?.publisher) {
          try {
            // the pending resolver of this request is gone before this catch runs, so
            // engine.removeTrack does not reject it again
            engine.removeTrack(track.sender);
          } catch (e) {
            this.log.error('could not remove the track sender', { error: e });
          }
          // as in unpublishTrack: a stopped sender rejects replaceTrack, which mute and
          // restartTrack call
          track.sender = undefined;
          await engine.negotiate().catch((negotiateErr) => {
            this.log.error(
              'failed to negotiate after removing track due to failed add track request',
              {
                ...getLogContextFromTrack(track),
                error: negotiateErr,
              },
            );
          });
        }
        reject(err);
      }
    });
    if (
      reserved ||
      (this.enabledPublishVideoCodecs.length > 0 && packetTrailerFeatures.length === 0)
    ) {
      // A prepared attempt owns both operations until they settle: cleanup must
      // not race a sender that createSender() has not returned yet.
      if (prepared) {
        const settle = <T>(promise: Promise<T>) =>
          promise.then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );
        const [registration, negotiation] = await Promise.all([
          settle(addTrackPromise),
          settle(negotiate()),
        ]);
        if (!registration.ok) throw registration.error;
        if (!negotiation.ok) throw negotiation.error;
        ti = registration.value;
      } else {
        const rets = await Promise.all([addTrackPromise, negotiate()]);
        ti = rets[0];
      }
    } else {
      ti = await addTrackPromise;
      if (isLocalVideoTrack(track)) {
        // the server may answer with another primary codec
        encodings =
          this.requireVideoPublisher().serverCodecChanged(track, opts, ti, req) ?? encodings;
      }
      await negotiate();
    }

    prepared?.assertActive();
    if (prepared && (this.engine !== engine || engine.isClosed)) {
      throw new UnexpectedConnectionState('connection changed while publishing prepared media');
    }
    const publication = new LocalTrackPublication(track.kind, ti, track, {
      loggerName: this.roomOptions.loggerName,
      loggerContextCb: () => this.logContext,
    });
    publication.on(TrackEvent.CpuConstrained, (constrainedTrack) =>
      this.onTrackCpuConstrained(constrainedTrack, publication),
    );
    // save options for when it needs to be republished again
    publication.options = opts;
    track.sid = ti.sid;
    if (reserved) {
      // Capture-dependent features are unknown when the sender is reserved.
      if (track.kind === Track.Kind.Audio)
        engine.client.sendUpdateLocalAudioTrack(ti.sid, audioFeatures);
    }

    // keep publish options on the video track so that it can recompute encoding
    // parameters when the MediaStreamTrack is restarted (e.g. after switching cameras).
    // Seed the dimensions we encoded at publish time so the first no-op restart
    // (e.g. unmute with unchanged constraints) can skip the recompute.
    if (isLocalVideoTrack(track)) {
      track.publishOptions = opts;
      if (req.width && req.height) {
        track.lastEncodedDimensions = { width: req.width, height: req.height };
      }
    }

    this.log.debug(`publishing ${track.kind} with encodings`, { encodings, trackInfo: ti });

    if (isLocalVideoTrack(track)) {
      track.startMonitor(engine.client);
    } else if (isLocalAudioTrack(track)) {
      track.startMonitor();
    }

    prepared?.commit();
    this.addTrackPublication(publication);
    if (
      isLocalAudioTrack(track) &&
      ti.audioFeatures.includes(AudioTrackFeature.TF_PRECONNECT_BUFFER)
    ) {
      const stream = track.getPreConnectBuffer();
      const mimeType = track.getPreConnectBufferMimeType();
      const finishBuffer = () => {
        this.off(ParticipantEvent.LocalTrackSubscribed, onSubscribed);
        this.off(ParticipantEvent.LocalTrackUnpublished, onUnpublished);
        track.stopPreConnectBuffer();
      };
      const onSubscribed = (pub: LocalTrackPublication) => {
        if (pub.trackSid === ti.sid) finishBuffer();
      };
      const onUnpublished = (pub: LocalTrackPublication) => {
        if (pub.trackSid === ti.sid) finishBuffer();
      };
      this.on(ParticipantEvent.LocalTrackSubscribed, onSubscribed);
      this.on(ParticipantEvent.LocalTrackUnpublished, onUnpublished);

      if (stream) {
        const bufferStreamPromise = new Promise<void>(async (resolve, reject) => {
          try {
            this.log.debug('waiting for agent', getLogContextFromTrack(track));
            const agentActiveTimeout = setTimeout(() => {
              reject(new Error('agent not active within 10 seconds'));
            }, 10_000);
            const agent = await this.waitUntilActiveAgentPresent();
            clearTimeout(agentActiveTimeout);
            this.log.debug('sending preconnect buffer', getLogContextFromTrack(track));
            if (!this.slots.byteStreamOpener) {
              throw new Error(
                'the dataStreams extension is required to send the preconnect buffer',
              );
            }
            const writer = await this.slots.byteStreamOpener({
              name: 'preconnect-buffer',
              mimeType,
              topic: 'lk.agent.pre-connect-audio-buffer',
              destinationIdentities: [agent.identity],
              attributes: {
                trackId: publication.trackSid,
                sampleRate: String(settings.sampleRate ?? '48000'),
                channels: String(settings.channelCount ?? '1'),
              },
            });
            for await (const chunk of stream) {
              await writer.write(chunk);
            }
            await writer.close();
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        bufferStreamPromise
          .then(() => {
            this.log.debug('preconnect buffer sent successfully', getLogContextFromTrack(track));
          })
          .catch((e) => {
            this.log.error('error sending preconnect buffer', {
              ...getLogContextFromTrack(track),
              error: e,
            });
          });
      }
    }
    // A subscription that arrived before the media attached is replayed by the room synchronously here.
    // Install buffer listeners first so that replay cannot be missed.
    this.emit(ParticipantEvent.LocalTrackPublished, publication);
    return publication;
  }

  private canPublishFrameMetadata() {
    return !!this.engine.e2eeManager || isFrameMetadataSupported(this.engine.frameMetadataOptions);
  }

  /** @internal */
  normalizeRequestedFrameMetadataOptions(track: LocalTrack, opts: TrackPublishOptions) {
    const fmOpts = getPublishFrameMetadata(opts);
    if (track.kind !== Track.Kind.Video || !hasFrameMetadataPublishOptions(fmOpts)) {
      setPublishFrameMetadata(opts, undefined);
      return [];
    }

    if (!this.canPublishFrameMetadata()) {
      this.log.warn('frame metadata transform not supported; not advertising features', {
        ...this.logContext,
        ...getLogContextFromTrack(track),
      });
      setPublishFrameMetadata(opts, undefined);
      return [];
    }

    const features = getFrameMetadataFeatures(fmOpts);
    const normalized = getFrameMetadataPublishOptions(features);
    setPublishFrameMetadata(opts, normalized);
    return features;
  }

  override get isLocal(): boolean {
    return true;
  }

  async unpublishTrack(
    track: LocalTrack | MediaStreamTrack,
    stopOnUnpublish?: boolean,
  ): Promise<LocalTrackPublication | undefined> {
    if (isLocalTrack(track)) {
      // A track published before the signal connected keeps out of the room once its reservation
      // is cancelled. If it already committed, it is unpublished below like any other.
      const reservation = this.pendingReservations.get(track);
      if (reservation) {
        await reservation.prepared.cancel();
        await reservation.publishing.catch(() => {});
      }
      const publishPromise = this.pendingPublishPromises.get(track);
      if (publishPromise) {
        this.log.debug(
          'awaiting publish promise before attempting to unpublish',
          getLogContextFromTrack(track),
        );
        await publishPromise;
      }
    }
    // look through all published tracks to find the right ones
    const publication = this.getPublicationForTrack(track);

    const pubLogContext = publication ? getLogContextFromTrack(publication) : undefined;

    this.log.info('unpublishing track', pubLogContext);

    if (!publication || !publication.track) {
      this.log.warn('track was not unpublished because no publication was found', pubLogContext);
      return undefined;
    }

    track = publication.track;
    track.off(TrackEvent.Muted, this.onTrackMuted);
    track.off(TrackEvent.Unmuted, this.onTrackUnmuted);
    track.off(TrackEvent.Ended, this.handleTrackEnded);
    track.off(TrackEvent.UpstreamPaused, this.onTrackUpstreamPaused);
    track.off(TrackEvent.UpstreamResumed, this.onTrackUpstreamResumed);
    track.off(TrackEvent.AudioTrackFeatureUpdate, this.onTrackFeatureUpdate);

    if (stopOnUnpublish === undefined) {
      stopOnUnpublish = this.roomOptions?.stopLocalTrackOnUnpublish ?? true;
    }
    if (stopOnUnpublish) {
      track.stop();
    } else {
      track.stopMonitor();
    }

    let negotiationNeeded = false;
    const trackSender = track.sender;
    track.sender = undefined;
    if (
      this.engine.pcManager &&
      this.engine.pcManager.currentState < PCTransportState.FAILED &&
      trackSender
    ) {
      try {
        for (const transceiver of this.engine.pcManager.publisher.getTransceivers()) {
          // if sender is not currently sending (after replaceTrack(null))
          // removeTrack would have no effect.
          // to ensure we end up successfully removing the track, manually set
          // the transceiver to inactive
          if (transceiver.sender === trackSender) {
            transceiver.direction = 'inactive';
            negotiationNeeded = true;
          }
        }
        try {
          negotiationNeeded = this.engine.removeTrack(trackSender);
        } catch (e) {
          this.log.warn('could not remove the track sender', { error: e });
          negotiationNeeded = true;
        }

        if (isLocalVideoTrack(track)) {
          for (const [, trackInfo] of track.simulcastCodecs) {
            if (trackInfo.sender) {
              try {
                negotiationNeeded = this.engine.removeTrack(trackInfo.sender);
              } catch (e) {
                this.log.warn('could not remove the track sender', { error: e });
                negotiationNeeded = true;
              }
              trackInfo.sender = undefined;
            }
          }
          track.simulcastCodecs.clear();
        }
      } catch (e) {
        this.log.warn('failed to unpublish track', { ...pubLogContext, error: e });
      }
    }

    // remove from our maps
    this.trackPublications.delete(publication.trackSid);
    switch (publication.kind) {
      case Track.Kind.Audio:
        this.audioTrackPublications.delete(publication.trackSid);
        break;
      case Track.Kind.Video:
        this.videoTrackPublications.delete(publication.trackSid);
        break;
      default:
        break;
    }

    this.emit(ParticipantEvent.LocalTrackUnpublished, publication);
    publication.setTrack(undefined);

    if (negotiationNeeded) {
      await this.engine.negotiate();
    }
    return publication;
  }

  async unpublishTracks(
    tracks: LocalTrack[] | MediaStreamTrack[],
  ): Promise<LocalTrackPublication[]> {
    const results = await Promise.all(tracks.map((track) => this.unpublishTrack(track)));
    return results.filter((track) => !!track);
  }

  async republishAllTracks(options?: TrackPublishOptions, restartTracks: boolean = true) {
    if (this.republishPromise) {
      await this.republishPromise;
    }
    this.republishPromise = new TypedPromise<void, Error>(async (resolve, reject) => {
      try {
        const localPubs: LocalTrackPublication[] = [];
        this.trackPublications.forEach((pub) => {
          if (pub.track) {
            if (options) {
              pub.options = { ...pub.options, ...options };
            }
            localPubs.push(pub);
          }
        });

        await Promise.all(
          localPubs.map(async (pub) => {
            const track = pub.track!;
            await this.unpublishTrack(track, false);
            if (
              restartTracks &&
              !track.isMuted &&
              track.source !== Track.Source.ScreenShare &&
              track.source !== Track.Source.ScreenShareAudio &&
              (isLocalAudioTrack(track) || isLocalVideoTrack(track)) &&
              !track.isUserProvided
            ) {
              // generally we need to restart the track before publishing, often a full reconnect
              // is necessary because computer had gone to sleep.
              this.log.debug('restarting existing track', { track: pub.trackSid });
              await track.restartTrack();
            }
            await this.publishSpanned(track, pub.options, true);
          }),
        );
        resolve();
      } catch (error: unknown) {
        if (error instanceof Error) {
          reject(error);
        } else {
          reject(new Error(String(error)));
        }
      } finally {
        this.republishPromise = undefined;
      }
    });

    await this.republishPromise;
  }

  /**
   * Publish a new data payload to the room. Data will be forwarded to each
   * participant in the room if the destination field in publishOptions is empty
   *
   * @param data Uint8Array of the payload. To send string data, use TextEncoder.encode
   * @param options optionally specify a `reliable`, `topic` and `destination`
   */
  async publishData(data: NonSharedUint8Array, options: DataPublishOptions = {}): Promise<void> {
    const kind = options.reliable ? DataChannelKind.RELIABLE : DataChannelKind.LOSSY;
    const dataPacketKind = options.reliable ? DataPacket_Kind.RELIABLE : DataPacket_Kind.LOSSY;
    const destinationIdentities = options.destinationIdentities;
    const topic = options.topic;

    let userPacket = new UserPacket({
      participantIdentity: this.identity,
      payload: data,
      destinationIdentities,
      topic,
    });

    const packet = new DataPacket({
      kind: dataPacketKind,
      value: {
        case: 'user',
        value: userPacket,
      },
    });

    await this.engine.sendDataPacket(packet, kind);
  }

  /**
   * Publish SIP DTMF message to the room.
   *
   * @param code DTMF code
   * @param digit DTMF digit
   */
  async publishDtmf(code: number, digit: string): Promise<void> {
    const packet = new DataPacket({
      kind: DataPacket_Kind.RELIABLE,
      value: {
        case: 'sipDtmf',
        value: new SipDTMF({
          code: code,
          digit: digit,
        }),
      },
    });

    await this.engine.sendDataPacket(packet, DataChannelKind.RELIABLE);
  }

  /**
   * Control who can subscribe to LocalParticipant's published tracks.
   *
   * By default, all participants can subscribe. This allows fine-grained control over
   * who is able to subscribe at a participant and track level.
   *
   * Note: if access is given at a track-level (i.e. both [allParticipantsAllowed] and
   * [ParticipantTrackPermission.allTracksAllowed] are false), any newer published tracks
   * will not grant permissions to any participants and will require a subsequent
   * permissions update to allow subscription.
   *
   * @param allParticipantsAllowed Allows all participants to subscribe all tracks.
   *  Takes precedence over [[participantTrackPermissions]] if set to true.
   *  By default this is set to true.
   * @param participantTrackPermissions Full list of individual permissions per
   *  participant/track. Any omitted participants will not receive any permissions.
   */
  setTrackSubscriptionPermissions(
    allParticipantsAllowed: boolean,
    participantTrackPermissions: ParticipantTrackPermission[] = [],
  ) {
    this.participantTrackPermissions = participantTrackPermissions;
    this.allParticipantsAllowedToSubscribe = allParticipantsAllowed;
    if (!this.engine.client.isDisconnected) {
      this.updateTrackSubscriptionPermissions();
    }
  }

  /** @internal */
  setEnabledPublishCodecs(codecs: Codec[]) {
    this.enabledPublishVideoCodecs = codecs.filter(
      (c) => c.mime.split('/')[0].toLowerCase() === 'video',
    );
  }

  /** @internal */
  updateInfo(info: ParticipantInfo): boolean {
    if (!super.updateInfo(info)) {
      return false;
    }

    // reconcile track mute status.
    // if server's track mute status doesn't match actual, we'll have to update
    // the server's copy
    info.tracks.forEach((ti) => {
      const pub = this.trackPublications.get(ti.sid);

      if (pub) {
        const mutedOnServer = pub.isMuted || (pub.track?.isUpstreamPaused ?? false);
        if (mutedOnServer !== ti.muted) {
          this.log.debug('updating server mute state after reconcile', {
            ...getLogContextFromTrack(pub),
            mutedOnServer,
          });
          this.engine.client.sendMuteTrack(ti.sid, mutedOnServer);
        }
      }
    });
    return true;
  }

  private updateTrackSubscriptionPermissions = () => {
    this.log.debug('updating track subscription permissions', {
      allParticipantsAllowed: this.allParticipantsAllowedToSubscribe,
      participantTrackPermissions: this.participantTrackPermissions,
    });
    this.engine.client.sendUpdateSubscriptionPermissions(
      this.allParticipantsAllowedToSubscribe,
      this.participantTrackPermissions.map((p) => trackPermissionToProto(p)),
    );
  };

  /** @internal */
  setActiveAgent(agent: RemoteParticipant | undefined) {
    this.firstActiveAgent = agent;
    if (agent && !this.firstActiveAgent) {
      this.firstActiveAgent = agent;
    }
    if (agent) {
      this.activeAgentFuture?.resolve?.(agent);
    } else {
      this.activeAgentFuture?.reject?.(new Error('Agent disconnected'));
    }
    this.activeAgentFuture = undefined;
  }

  private waitUntilActiveAgentPresent() {
    if (this.firstActiveAgent) {
      return Promise.resolve(this.firstActiveAgent);
    }
    if (!this.activeAgentFuture) {
      this.activeAgentFuture = new Future<RemoteParticipant, Error>();
    }
    return this.activeAgentFuture.promise;
  }

  /** @internal */
  private onTrackUnmuted = (track: LocalTrack) => {
    this.onTrackMuted(track, track.isUpstreamPaused);
  };

  // when the local track changes in mute status, we'll notify server as such
  /** @internal */
  private onTrackMuted = (track: LocalTrack, muted?: boolean) => {
    if (muted === undefined) {
      muted = true;
    }

    if (!track.sid) {
      this.log.error(
        'could not update mute status for unpublished track',
        getLogContextFromTrack(track),
      );
      return;
    }

    this.engine.updateMuteStatus(track.sid, muted);
  };

  private onTrackUpstreamPaused = (track: LocalTrack) => {
    this.log.debug('upstream paused', getLogContextFromTrack(track));
    this.onTrackMuted(track, true);
  };

  private onTrackUpstreamResumed = (track: LocalTrack) => {
    this.log.debug('upstream resumed', getLogContextFromTrack(track));
    this.onTrackMuted(track, track.isMuted);
  };

  private onTrackFeatureUpdate = (track: LocalAudioTrack) => {
    const pub = this.audioTrackPublications.get(track.sid!);
    if (!pub) {
      this.log.warn(
        `Could not update local audio track settings, missing publication for track ${track.sid}`,
      );
      return;
    }
    this.engine.client.sendUpdateLocalAudioTrack(pub.trackSid, pub.getTrackFeatures());
  };

  private onTrackCpuConstrained = (track: LocalVideoTrack, publication: LocalTrackPublication) => {
    this.log.debug('track cpu constrained', getLogContextFromTrack(publication));
    this.emit(ParticipantEvent.LocalTrackCpuConstrained, track, publication);
  };

  private handleLocalTrackUnpublished = (unpublished: TrackUnpublishedResponse) => {
    const track = this.trackPublications.get(unpublished.trackSid);
    if (!track) {
      this.log.warn('received unpublished event for unknown track', {
        trackSid: unpublished.trackSid,
      });
      return;
    }
    this.unpublishTrack(track.track!);
  };

  private handleTrackEnded = (track: LocalTrack) => {
    this.recoverEndedTrack(track).catch((error) => {
      this.log.warn('failed to handle ended track', { ...getLogContextFromTrack(track), error });
    });
  };

  private async recoverEndedTrack(track: LocalTrack) {
    if (
      track.source === Track.Source.ScreenShare ||
      track.source === Track.Source.ScreenShareAudio
    ) {
      this.log.debug('unpublishing local track due to TrackEnded', getLogContextFromTrack(track));
      this.unpublishTrack(track);
    } else if (track.isUserProvided) {
      await track.mute();
    } else if (isLocalAudioTrack(track) || isLocalVideoTrack(track)) {
      try {
        if (isWeb()) {
          try {
            const currentPermissions = await navigator?.permissions.query({
              // the permission query for camera and microphone currently not supported in Safari and Firefox
              // @ts-ignore
              name: track.source === Track.Source.Camera ? 'camera' : 'microphone',
            });
            if (currentPermissions && currentPermissions.state === 'denied') {
              this.log.warn(
                `user has revoked access to ${track.source}`,
                getLogContextFromTrack(track),
              );

              // detect granted change after permissions were denied to try and resume then
              currentPermissions.onchange = () => {
                if (currentPermissions.state !== 'denied') {
                  if (!track.isMuted) {
                    track.restartTrack();
                  }
                  currentPermissions.onchange = null;
                }
              };
              throw new Error('GetUserMedia Permission denied');
            }
          } catch (e: any) {
            // permissions query fails for firefox, we continue and try to restart the track
          }
        }
        if (!track.isMuted) {
          this.log.debug(
            'track ended, attempting to use a different device',
            getLogContextFromTrack(track),
          );
          if (isLocalAudioTrack(track)) {
            await this.restartOnDefaultAudioDevice(track);
          } else {
            await track.restartTrack();
          }
        }
      } catch (e) {
        this.log.warn(`could not restart track, muting instead`, getLogContextFromTrack(track));
        await track.mute();
      }
    }
  }

  /**
   * @internal
   */
  private async restartOnDefaultAudioDevice(track: LocalAudioTrack) {
    try {
      const devices = await DeviceManager.getInstance().getDevices('audioinput', false);
      // a disconnect can stop the track during the enumeration, and a restart would re-open the device
      if (track.isStopped) {
        return;
      }
      if (devices.some((device) => device.deviceId === 'default')) {
        // the browser lists a literal `default` device (Chromium), which follows the OS default
        await track.setDeviceId({ exact: 'default' });
      } else {
        // just try to restart for other browsers and try to change the device id as a fallback in the catch clause
        await track.restartTrack();
      }
    } catch (e) {
      // restart() clears the manually-stopped flag on entry, so retrying a track the user stopped
      // while the first attempt was in flight would re-open the capture device behind their back
      if (!isDeviceAcquisitionFailure(e) || isPermissionDeniedError(e) || track.isStopped) {
        throw e;
      }
      this.log.debug(
        'could not reacquire the audio device, retrying with an enumerated device',
        getLogContextFromTrack(track),
      );
      // permission is already granted at this point, so skip the probe that would re-acquire media
      const allDevices = await DeviceManager.getInstance().getDevices('audioinput', false);
      if (track.isStopped) {
        return;
      }
      await track.setDeviceId(allDevices?.[0]?.deviceId ?? 'default');
    }
  }

  private getPublicationForTrack(
    track: LocalTrack | MediaStreamTrack,
  ): LocalTrackPublication | undefined {
    let publication: LocalTrackPublication | undefined;
    this.trackPublications.forEach((pub) => {
      const localTrack = pub.track;
      if (!localTrack) {
        return;
      }

      // this looks overly complicated due to this object tree
      if (track instanceof MediaStreamTrack) {
        if (isLocalAudioTrack(localTrack) || isLocalVideoTrack(localTrack)) {
          if (localTrack.mediaStreamTrack === track) {
            publication = <LocalTrackPublication>pub;
          }
        }
      } else if (track === localTrack) {
        publication = <LocalTrackPublication>pub;
      }
    });
    return publication;
  }

  private async waitForPendingPublicationOfSource(source: Track.Source) {
    const waitForPendingTimeout = 10_000;
    const startTime = Date.now();

    while (Date.now() < startTime + waitForPendingTimeout) {
      const publishPromiseEntry = Array.from(this.pendingPublishPromises.entries()).find(
        ([pendingTrack]) => pendingTrack.source === source,
      );
      if (publishPromiseEntry) {
        return publishPromiseEntry[1];
      }
      await sleep(20);
    }
  }
}

export default LocalParticipant;

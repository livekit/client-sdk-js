import {
  FECProtection,
  FECProtectionLevel,
  FECProtectionMode,
  ParticipantTracks,
  SubscriptionError,
  TrackInfo,
  UpdateSubscription,
  UpdateTrackSettings,
} from '@livekit/protocol';
import type { RoomOptions } from '../../options';
import { TrackInvalidError } from '../errors';
import { TrackEvent } from '../events';
import type { LoggerOptions } from '../types';
import { isRemoteVideoTrack } from '../utils';
import type RemoteTrack from './RemoteTrack';
import { Track, VideoQuality } from './Track';
import { TrackPublication } from './TrackPublication';
import type { FecProtection, FecProtectionLevel } from './types';
import { areDimensionsSmaller, layerDimensionsFor } from './utils';

export default class RemoteTrackPublication extends TrackPublication {
  track?: RemoteTrack = undefined;

  /** @internal */
  protected allowed = true;

  // keeps track of client's desire to subscribe to a track, also true if autoSubscribe is active
  protected subscribed?: boolean;

  protected requestedDisabled: boolean | undefined = undefined;

  protected visible: boolean = true;

  protected videoDimensionsAdaptiveStream?: Track.Dimensions;

  protected requestedVideoDimensions?: Track.Dimensions;

  protected requestedMaxQuality?: VideoQuality;

  protected fps?: number;

  protected subscriptionError?: SubscriptionError;

  // last protection requested through setFecProtection, undefined if never requested
  protected requestedFecProtection?: FecProtection;

  // false when the room disables FlexFEC, which makes setFecProtection a no-op
  protected flexFecEnabled = true;

  constructor(
    kind: Track.Kind,
    ti: TrackInfo,
    autoSubscribe: boolean | undefined,
    loggerOptions?: LoggerOptions,
  ) {
    super(kind, ti.sid, ti.name, loggerOptions);
    this.subscribed = autoSubscribe;
    this.updateInfo(ti);
  }

  /**
   * Subscribe or unsubscribe to this remote track
   * @param subscribed true to subscribe to a track, false to unsubscribe
   */
  setSubscribed(subscribed: boolean) {
    const prevStatus = this.subscriptionStatus;
    const prevPermission = this.permissionStatus;
    this.subscribed = subscribed;
    // reset allowed status when desired subscription state changes
    // server will notify client via signal message if it's not allowed
    if (subscribed) {
      this.allowed = true;
    }

    const sub = new UpdateSubscription({
      trackSids: [this.trackSid],
      subscribe: this.subscribed,
      participantTracks: [
        new ParticipantTracks({
          // sending an empty participant id since TrackPublication doesn't keep it
          // this is filled in by the participant that receives this message
          participantSid: '',
          trackSids: [this.trackSid],
        }),
      ],
    });
    this.emit(TrackEvent.UpdateSubscription, sub);
    this.emitSubscriptionUpdateIfChanged(prevStatus);
    this.emitPermissionUpdateIfChanged(prevPermission);
  }

  get subscriptionStatus(): TrackPublication.SubscriptionStatus {
    if (this.subscribed === false) {
      return TrackPublication.SubscriptionStatus.Unsubscribed;
    }
    if (!super.isSubscribed) {
      return TrackPublication.SubscriptionStatus.Desired;
    }
    return TrackPublication.SubscriptionStatus.Subscribed;
  }

  get permissionStatus(): TrackPublication.PermissionStatus {
    return this.allowed
      ? TrackPublication.PermissionStatus.Allowed
      : TrackPublication.PermissionStatus.NotAllowed;
  }

  /**
   * Returns true if track is subscribed, and ready for playback
   */
  get isSubscribed(): boolean {
    if (this.subscribed === false) {
      return false;
    }
    return super.isSubscribed;
  }

  // returns client's desire to subscribe to a track, also true if autoSubscribe is enabled
  get isDesired(): boolean {
    return this.subscribed !== false;
  }

  get isEnabled(): boolean {
    return this.requestedDisabled !== undefined
      ? !this.requestedDisabled
      : this.isAdaptiveStream
        ? this.visible
        : true;
  }

  get isLocal() {
    return false;
  }

  /**
   * disable server from sending down data for this track. this is useful when
   * the participant is off screen, you may disable streaming down their video
   * to reduce bandwidth requirements
   * @param enabled
   */
  setEnabled(enabled: boolean) {
    if (!this.isManualOperationAllowed() || this.requestedDisabled === !enabled) {
      return;
    }
    this.requestedDisabled = !enabled;

    this.emitTrackUpdate();
  }

  /**
   * for tracks that support simulcasting, adjust subscribed quality
   *
   * This indicates the highest quality the client can accept. if network
   * bandwidth does not allow, server will automatically reduce quality to
   * optimize for uninterrupted video
   */
  setVideoQuality(quality: VideoQuality) {
    if (!this.isManualOperationAllowed() || this.requestedMaxQuality === quality) {
      return;
    }
    this.requestedMaxQuality = quality;
    this.requestedVideoDimensions = undefined;

    this.emitTrackUpdate();
  }

  /**
   * Explicitly set the video dimensions for this track.
   *
   * With adaptive stream, the SDK requests the smaller of these and the adaptive stream dimensions
   * (by pixel count).
   * It clears a quality that was requested with `setVideoQuality()`.
   *
   * @param dimensions The video dimensions to set.
   */
  setVideoDimensions(dimensions: Track.Dimensions) {
    if (!this.isManualOperationAllowed()) {
      return;
    }
    if (
      this.requestedVideoDimensions?.width === dimensions.width &&
      this.requestedVideoDimensions?.height === dimensions.height
    ) {
      return;
    }
    if (isRemoteVideoTrack(this.track)) {
      this.requestedVideoDimensions = dimensions;
    }
    this.requestedMaxQuality = undefined;

    this.emitTrackUpdate();
  }

  setVideoFPS(fps: number) {
    if (!this.isManualOperationAllowed()) {
      return;
    }

    if (!isRemoteVideoTrack(this.track)) {
      return;
    }

    if (this.fps === fps) {
      return;
    }

    this.fps = fps;
    this.emitTrackUpdate();
  }

  /**
   * The maximum video quality that was requested with `setVideoQuality()`.
   * When no quality was requested, it is `VideoQuality.HIGH`. `setVideoDimensions()` clears the
   * requested quality, so it is `VideoQuality.HIGH` after that call too.
   *
   * This value does not show the layer that the server sends. Adaptive stream and network
   * bandwidth can make the server send a lower layer, and this value does not change.
   *
   * @see `RemoteVideoTrack.getReceiverStats()` (`frameWidth` and `frameHeight`) for the size of
   * the video that the client receives.
   */
  get videoQuality(): VideoQuality | undefined {
    return this.requestedMaxQuality ?? VideoQuality.HIGH;
  }

  /**
   * Requests FlexFEC repair packets from the server for this video track.
   *
   * With {@link RoomOptions.flexFec} enabled, the default, every subscribed video track requests
   * `{ mode: 'adaptive' }` until this changes it; when disabled, `flexfec-03` is not negotiated
   * and this logs a warning and does nothing. The server only sends repair packets when downstream
   * FlexFEC is enabled on the server and `flexfec-03` was negotiated for the subscription;
   * otherwise the request has no effect.
   *
   * The protection can be set before the track is subscribed, is kept across resubscriptions and
   * full reconnects, and changes without renegotiation. `{ mode: 'disabled' }` stops the repair
   * packets.
   *
   * @throws {@link TrackInvalidError} if this is not a video track.
   */
  setFecProtection(protection: FecProtection) {
    if (this.kind !== Track.Kind.Video) {
      throw new TrackInvalidError('FEC protection is only supported for video tracks');
    }
    if (!this.flexFecEnabled) {
      this.log.warn('ignoring FEC protection, FlexFEC is disabled for this room', {
        ...this.logContext,
      });
      return;
    }
    if (
      this.requestedFecProtection !== undefined &&
      fecProtectionEquals(this.requestedFecProtection, protection)
    ) {
      return;
    }
    this.requestedFecProtection = { ...protection };
    // without a track the subscription is not active yet; setTrack sends it once it is
    if (this.isSubscribed) {
      this.emitTrackUpdate();
    }
  }

  /**
   * The FlexFEC protection last requested, by `setFecProtection()` or by the room's adaptive
   * default, `{ mode: 'disabled' }` when none was requested.
   */
  get fecProtection(): FecProtection {
    return this.requestedFecProtection ? { ...this.requestedFecProtection } : { mode: 'disabled' };
  }

  /**
   * The protection last requested, undefined if none was.
   * @internal
   */
  getRequestedFecProtection(): FecProtection | undefined {
    return this.requestedFecProtection ? { ...this.requestedFecProtection } : undefined;
  }

  /**
   * Called by the room with {@link RoomOptions.flexFec}, before the publication is announced.
   * @internal
   */
  setFlexFecEnabled(enabled: boolean) {
    this.flexFecEnabled = enabled;
  }

  /** @internal */
  setTrack(track?: RemoteTrack) {
    const prevStatus = this.subscriptionStatus;
    const prevPermission = this.permissionStatus;
    const prevTrack = this.track;
    if (prevTrack === track) {
      return;
    }
    if (prevTrack) {
      // unregister listener
      prevTrack.off(TrackEvent.VideoDimensionsChanged, this.handleVideoDimensionsChange);
      prevTrack.off(TrackEvent.VisibilityChanged, this.handleVisibilityChange);
      prevTrack.off(TrackEvent.Ended, this.handleEnded);
      prevTrack.detach();
      prevTrack.stopMonitor();
      this.emit(TrackEvent.Unsubscribed, prevTrack);
    }
    super.setTrack(track);
    if (track) {
      track.sid = this.trackSid;
      track.on(TrackEvent.VideoDimensionsChanged, this.handleVideoDimensionsChange);
      track.on(TrackEvent.VisibilityChanged, this.handleVisibilityChange);
      track.on(TrackEvent.Ended, this.handleEnded);
      this.emit(TrackEvent.Subscribed, track);
      // a new subscription starts without protection on the server, so send the one that was
      // requested before the track arrived or kept from an earlier subscription
      if (this.requestedFecProtection !== undefined) {
        this.emitTrackUpdate();
      }
    }
    this.emitPermissionUpdateIfChanged(prevPermission);
    this.emitSubscriptionUpdateIfChanged(prevStatus);
  }

  /** @internal */
  setAllowed(allowed: boolean) {
    const prevStatus = this.subscriptionStatus;
    const prevPermission = this.permissionStatus;
    this.allowed = allowed;
    this.emitPermissionUpdateIfChanged(prevPermission);
    this.emitSubscriptionUpdateIfChanged(prevStatus);
  }

  /** @internal */
  setSubscriptionError(error: SubscriptionError) {
    this.emit(TrackEvent.SubscriptionFailed, error);
  }

  /** @internal */
  updateInfo(info: TrackInfo) {
    super.updateInfo(info);
    const prevMetadataMuted = this.metadataMuted;
    this.metadataMuted = info.muted;
    if (this.track) {
      this.track.setMuted(info.muted);
    } else if (prevMetadataMuted !== info.muted) {
      this.emit(info.muted ? TrackEvent.Muted : TrackEvent.Unmuted);
    }
  }

  private emitSubscriptionUpdateIfChanged(previousStatus: TrackPublication.SubscriptionStatus) {
    const currentStatus = this.subscriptionStatus;
    if (previousStatus === currentStatus) {
      return;
    }
    this.emit(TrackEvent.SubscriptionStatusChanged, currentStatus, previousStatus);
  }

  private emitPermissionUpdateIfChanged(
    previousPermissionStatus: TrackPublication.PermissionStatus,
  ) {
    const currentPermissionStatus = this.permissionStatus;
    if (currentPermissionStatus !== previousPermissionStatus) {
      this.emit(
        TrackEvent.SubscriptionPermissionChanged,
        this.permissionStatus,
        previousPermissionStatus,
      );
    }
  }

  private isManualOperationAllowed(): boolean {
    if (!this.isDesired) {
      this.log.warn('cannot update track settings when not subscribed', this.logContext);
      return false;
    }
    return true;
  }

  protected handleEnded = (track: RemoteTrack) => {
    this.setTrack(undefined);
    this.emit(TrackEvent.Ended, track);
  };

  protected get isAdaptiveStream(): boolean {
    return isRemoteVideoTrack(this.track) && this.track.isAdaptiveStream;
  }

  protected handleVisibilityChange = (visible: boolean) => {
    this.log.debug(
      `adaptivestream video visibility ${this.trackSid}, visible=${visible}`,
      this.logContext,
    );
    this.visible = visible;
    this.emitTrackUpdate();
  };

  protected handleVideoDimensionsChange = (dimensions: Track.Dimensions) => {
    this.log.debug(
      `adaptivestream video dimensions ${dimensions.width}x${dimensions.height}`,
      this.logContext,
    );
    this.videoDimensionsAdaptiveStream = dimensions;
    this.emitTrackUpdate();
  };

  /* @internal */
  emitTrackUpdate() {
    const settings: UpdateTrackSettings = new UpdateTrackSettings({
      trackSids: [this.trackSid],
      disabled: !this.isEnabled,
      fps: this.fps,
    });

    // unlike the other fields, the server keeps the previous protection when this is omitted
    if (this.requestedFecProtection !== undefined) {
      settings.fec = fecProtectionToProto(this.requestedFecProtection);
    }

    if (this.kind === Track.Kind.Video) {
      let minDimensions = this.requestedVideoDimensions;

      if (this.videoDimensionsAdaptiveStream !== undefined) {
        if (minDimensions) {
          // check whether the adaptive stream dimensions are smaller than the requested dimensions and use smaller one
          const smallerAdaptive = areDimensionsSmaller(
            this.videoDimensionsAdaptiveStream,
            minDimensions,
          );
          if (smallerAdaptive) {
            this.log.debug('using adaptive stream dimensions instead of requested', {
              ...this.logContext,
              ...this.videoDimensionsAdaptiveStream,
            });
            minDimensions = this.videoDimensionsAdaptiveStream;
          }
        } else if (this.requestedMaxQuality !== undefined && this.trackInfo) {
          // check whether adaptive stream dimensions are smaller than the max quality layer and use smaller one
          const maxQualityLayer = layerDimensionsFor(this.trackInfo, this.requestedMaxQuality);

          if (
            maxQualityLayer &&
            areDimensionsSmaller(this.videoDimensionsAdaptiveStream, maxQualityLayer)
          ) {
            this.log.debug('using adaptive stream dimensions instead of max quality layer', {
              ...this.logContext,
              ...this.videoDimensionsAdaptiveStream,
            });
            minDimensions = this.videoDimensionsAdaptiveStream;
          }
        } else {
          this.log.debug('using adaptive stream dimensions', {
            ...this.logContext,
            ...this.videoDimensionsAdaptiveStream,
          });
          minDimensions = this.videoDimensionsAdaptiveStream;
        }
      }

      if (minDimensions) {
        settings.width = Math.ceil(minDimensions.width);
        settings.height = Math.ceil(minDimensions.height);
      } else if (this.requestedMaxQuality !== undefined) {
        this.log.debug('using requested max quality', {
          ...this.logContext,
          quality: this.requestedMaxQuality,
        });
        settings.quality = this.requestedMaxQuality;
      } else {
        this.log.debug('using default quality', {
          ...this.logContext,
          quality: VideoQuality.HIGH,
        });
        // defaults to high quality
        settings.quality = VideoQuality.HIGH;
      }
    }

    this.emit(TrackEvent.UpdateSettings, settings);
  }
}

function fecProtectionEquals(a: FecProtection, b: FecProtection): boolean {
  if (a.mode !== b.mode) {
    return false;
  }
  return !('level' in a) || !('level' in b) || a.level === b.level;
}

function fecProtectionLevelToProto(level: FecProtectionLevel): FECProtectionLevel {
  switch (level) {
    case 'low':
      return FECProtectionLevel.FEC_LEVEL_LOW;
    case 'medium':
      return FECProtectionLevel.FEC_LEVEL_MEDIUM;
    case 'high':
      return FECProtectionLevel.FEC_LEVEL_HIGH;
  }
}

function fecProtectionToProto(protection: FecProtection): FECProtection {
  switch (protection.mode) {
    case 'disabled':
      return new FECProtection({ mode: FECProtectionMode.FEC_MODE_DISABLED });
    case 'adaptive':
      return new FECProtection({ mode: FECProtectionMode.FEC_MODE_ADAPTIVE });
    case 'fixed':
      return new FECProtection({
        mode: FECProtectionMode.FEC_MODE_FIXED,
        level: fecProtectionLevelToProto(protection.level),
      });
    case 'minimum':
      return new FECProtection({
        mode: FECProtectionMode.FEC_MODE_MINIMUM,
        level: fecProtectionLevelToProto(protection.level),
      });
  }
}

import type LocalAudioTrack from './LocalAudioTrack';
import type LocalVideoTrack from './LocalVideoTrack';
import type RemoteAudioTrack from './RemoteAudioTrack';
import type RemoteTrackPublication from './RemoteTrackPublication';
import type RemoteVideoTrack from './RemoteVideoTrack';

export type AudioTrack = RemoteAudioTrack | LocalAudioTrack;
export type VideoTrack = RemoteVideoTrack | LocalVideoTrack;

export type AdaptiveStreamSettings = {
  /**
   * Set a custom pixel density. Defaults to 2 for high density screens (3+) or
   * 1 otherwise.
   * When streaming videos on a ultra high definition screen this setting
   * let's you account for the devicePixelRatio of those screens.
   * Set it to `screen` to use the actual pixel density of the screen
   * Note: this might significantly increase the bandwidth consumed by people
   * streaming on high definition screens.
   */
  pixelDensity?: number | 'screen';
  /**
   * If true, video gets paused when switching to another tab.
   * Defaults to true.
   */
  pauseVideoInBackground?: boolean;
};

export interface ReplaceTrackOptions {
  userProvidedTrack?: boolean;
  stopProcessor?: boolean;
}

/**
 * Amount of FlexFEC repair packets relative to media packets, about 15% for `low`,
 * 25% for `medium` and 35% for `high`.
 *
 * These are requests rather than caps: repair packets are rounded up to whole packets per frame,
 * so frames that span only a few packets get proportionally more overhead.
 */
export type FecProtectionLevel = 'low' | 'medium' | 'high';

/**
 * FlexFEC protection for a subscribed video track, see
 * {@link RemoteTrackPublication.setFecProtection}.
 *
 * - `disabled`: no repair packets.
 * - `adaptive`: repair packets follow the observed packet loss. Rooms with FlexFEC enabled, the
 *   default, request this for every subscribed video track.
 * - `fixed`: a constant amount of repair packets at `level`, regardless of packet loss.
 * - `minimum`: repair packets rise with packet loss but never drop below `level`.
 */
export type FecProtection =
  { mode: 'disabled' | 'adaptive' } | { mode: 'fixed' | 'minimum'; level: FecProtectionLevel };

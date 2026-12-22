import 'webrtc-adapter';
import type { E2eeRoomApi } from './e2ee/extension';
import type { FrameMetadataPublishOptions } from './frameMetadata/types';
import type { ChatLocalParticipantApi } from './room/chat/extension';
import type {
  DataStreamLocalParticipantApi,
  DataStreamRoomApi,
} from './room/data-stream/extension';
import type { DataTrackLocalParticipantApi } from './room/data-track/extension';
import type { RpcLocalParticipantApi, RpcRoomApi } from './room/rpc/extension';
import type { RpcLegacyLocalParticipantApi } from './room/rpc/legacyExtension';
import type { SimulatedParticipantsRoomApi } from './room/simulated-participants/extension';
import { isBackupVideoCodec } from './room/track/options';
import type { VideoLocalParticipantApi } from './room/video/extension';
import type { TelemetryRoomApi } from './telemetry/extension';

export * from './exports';
export { Room } from './room/Room';
export type { CoreRoom } from './room/CoreRoom';
export { type TelemetryRoomApi, telemetry } from './telemetry/extension';
export { disableTelemetry } from './telemetry';
// @internal: the one seam a non-browser host (React Native) wires; not public API.
export {
  configureTelemetryHost,
  type TelemetryHost,
  type TelemetryStorage,
  type DeviceState as TelemetryDeviceState,
} from './telemetry';

// Deprecated aliases stay in the full build only.
export type {
  /** @deprecated Use {@link FrameMetadata} instead. */
  PacketTrailerMetadata,
  /** @deprecated Use {@link FrameMetadataPublishOptions} instead. */
  PacketTrailerPublishOptions,
} from './frameMetadata/types';
export {
  /** @deprecated Use {@link FrameMetadataManager} instead. */
  PacketTrailerManager,
  /** @deprecated Use {@link FrameMetadataOptions} instead. */
  type PacketTrailerOptions,
} from './frameMetadata/FrameMetadataManager';
/** @deprecated Use {@link isBackupVideoCodec} instead */
export const isBackupCodec = isBackupVideoCodec;

// The full build installs every extension, so `CoreRoom` and `LocalParticipant` carry every
// extension's methods wherever they appear (event callbacks, type guards, processor hooks), not
// only on the `Room` class. These augmentations live in the main entry on purpose: the core entry
// never loads this file, so a light room keeps the narrow types.
declare module './room/CoreRoom' {
  interface CoreRoom
    extends
      DataStreamRoomApi,
      RpcRoomApi,
      E2eeRoomApi,
      SimulatedParticipantsRoomApi,
      TelemetryRoomApi {}
}
declare module './room/participant/LocalParticipant' {
  interface LocalParticipant
    extends
      DataStreamLocalParticipantApi,
      RpcLocalParticipantApi,
      RpcLegacyLocalParticipantApi,
      DataTrackLocalParticipantApi,
      VideoLocalParticipantApi,
      ChatLocalParticipantApi {}
}

// Deprecated options stay in the full build only.
declare module './room/track/options' {
  interface TrackPublishDefaults {
    /**
     * @deprecated Use {@link TrackPublishDefaults.frameMetadata} instead.
     */
    packetTrailer?: FrameMetadataPublishOptions;
  }
}

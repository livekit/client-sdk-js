import { type Throws } from '../../utils/throws';
import { LivekitReasonedError } from '../errors';
import { U16_MAX_SIZE } from './utils';

export enum DataTrackHandleErrorReason {
  Reserved = 0,
  TooLarge = 1,
}

export class DataTrackHandleError<
  Reason extends DataTrackHandleErrorReason = DataTrackHandleErrorReason,
> extends LivekitReasonedError<DataTrackHandleErrorReason> {
  readonly name = 'DataTrackHandleError';

  reason: Reason;

  reasonName: string;

  constructor(message: string, reason: Reason) {
    super(19, message);
    this.reason = reason;
    this.reasonName = DataTrackHandleErrorReason[reason];
  }

  isReason<R extends DataTrackHandleErrorReason>(reason: R): this is DataTrackHandleError<R> {
    return (this.reason as unknown as R) === reason;
  }

  static tooLarge() {
    return new DataTrackHandleError(
      'Value too large to be a valid track handle',
      DataTrackHandleErrorReason.TooLarge,
    );
  }

  static reserved(value: number) {
    return new DataTrackHandleError(
      `0x${value.toString(16)} is a reserved value.`,
      DataTrackHandleErrorReason.Reserved,
    );
  }
}

export type DataTrackHandle = number;
export const DataTrackHandle = {
  fromNumber(raw: number): Throws<DataTrackHandle, DataTrackHandleError> {
    if (raw === 0) {
      throw DataTrackHandleError.reserved(raw);
    }
    if (raw > U16_MAX_SIZE) {
      throw DataTrackHandleError.tooLarge();
    }
    return raw;
  },
};

/**
 * Utility for allocating unique track handles to use for publishing tracks.
 *
 * Handles are allocated in increasing order, wrapping around once the handle
 * space is exhausted, and skipping handles that are still in use. This makes
 * reuse of a recently freed handle as unlikely as possible.
 */
export class DataTrackHandleAllocator {
  /** Last allocated handle value. */
  value = 0;

  /**
   * Returns a track handle for the next publication for which `inUse`
   * returns false, if one can be obtained.
   */
  get(inUse: (handle: DataTrackHandle) => boolean): DataTrackHandle | null {
    for (let i = 0; i < U16_MAX_SIZE; i += 1) {
      this.value = this.value >= U16_MAX_SIZE ? 1 : this.value + 1;
      const handle = this.value;
      if (!inUse(handle)) {
        return handle;
      }
    }
    return null;
  }

  reset() {
    this.value = 0;
  }
}

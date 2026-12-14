import type { BaseStreamInfo, ByteStreamInfo, TextStreamInfo } from '../../types';

class BaseStreamWriter<T, InfoType extends BaseStreamInfo> {
  protected writableStream: WritableStream<T>;

  protected defaultWriter: WritableStreamDefaultWriter<T>;

  protected onClose?: () => void;

  readonly info: InfoType;

  constructor(writableStream: WritableStream<T>, info: InfoType, onClose?: () => void) {
    this.writableStream = writableStream;
    this.defaultWriter = writableStream.getWriter();
    this.onClose = onClose;
    this.info = info;
  }

  write(chunk: T): Promise<void> {
    return this.defaultWriter.write(chunk);
  }

  private closePromise?: Promise<void>;

  /** Safe to call more than once: later calls return the first call's promise. */
  close(): Promise<void> {
    this.closePromise ??= (async () => {
      try {
        await this.defaultWriter.close();
      } finally {
        // the lock is released and onClose runs even when the close fails
        this.defaultWriter.releaseLock();
        this.onClose?.();
      }
    })();
    return this.closePromise;
  }
}

export class TextStreamWriter extends BaseStreamWriter<string, TextStreamInfo> {}

export class ByteStreamWriter extends BaseStreamWriter<Uint8Array, ByteStreamInfo> {}

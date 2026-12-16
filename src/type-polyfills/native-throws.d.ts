// Declares the errors of browser methods for `pnpm throws:check`. Each overload repeats a
// signature of lib.dom.d.ts with a `Throws` return type. TypeScript puts the overloads of a later
// interface declaration first, so these win over the ones in lib.dom.d.ts.
//
// This file is ambient and the build does not emit it: the augmentation does not reach consumers.
// Keep it free of top-level imports and exports, or it stops being global.

type NativeThrows<T, E extends Error> = import('../utils/throws').Throws<T, E>;

interface RTCDataChannel {
  // InvalidStateError (not open), OperationError, and a TypeError for a message over the size limit
  send(data: string): NativeThrows<void, DOMException | TypeError>;
  send(data: Blob): NativeThrows<void, DOMException | TypeError>;
  send(data: ArrayBuffer): NativeThrows<void, DOMException | TypeError>;
  send(data: ArrayBufferView<ArrayBuffer>): NativeThrows<void, DOMException | TypeError>;
}

interface RTCPeerConnection {
  // InvalidAccessError (track already added), InvalidStateError (closed)
  addTrack(
    track: MediaStreamTrack,
    ...streams: MediaStream[]
  ): NativeThrows<RTCRtpSender, DOMException>;
  // InvalidStateError, InvalidModificationError, InvalidAccessError, SyntaxError, NotSupportedError
  setConfiguration(configuration?: RTCConfiguration): NativeThrows<void, DOMException | TypeError>;
  // InvalidStateError, NotReadableError, OperationError
  createOffer(
    options?: RTCOfferOptions,
  ): Promise<NativeThrows<RTCSessionDescriptionInit, DOMException>>;
  createAnswer(
    options?: RTCAnswerOptions,
  ): Promise<NativeThrows<RTCSessionDescriptionInit, DOMException>>;
  // InvalidStateError, InvalidAccessError, OperationError, RTCError
  setLocalDescription(
    description?: RTCLocalSessionDescriptionInit,
  ): Promise<NativeThrows<void, DOMException | TypeError>>;
  setRemoteDescription(
    description: RTCSessionDescriptionInit,
  ): Promise<NativeThrows<void, DOMException | TypeError>>;
  // InvalidStateError, SyntaxError, OperationError, NotSupportedError, and a TypeError for a bad init
  createDataChannel(
    label: string,
    dataChannelDict?: RTCDataChannelInit,
  ): NativeThrows<RTCDataChannel, DOMException | TypeError>;
}

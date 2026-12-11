---
'livekit-client': patch
---

Set `Encryption_Type.GCM` on outgoing end-to-end encrypted data packets, so that receivers report them as encrypted instead of `NONE` in `RoomEvent.DataReceived` and in text and byte stream info.

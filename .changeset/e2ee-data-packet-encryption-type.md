---
'livekit-client': patch
---

Report `Encryption_Type.GCM` for end-to-end encrypted data packets: set the encryption type on outgoing encrypted packets, and report GCM for any incoming packet that decrypted, whatever the sender set. Encrypted packets used to be reported as `NONE` in `RoomEvent.DataReceived` and in text and byte stream info.

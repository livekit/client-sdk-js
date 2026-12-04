---
'livekit-client': patch
---

E2EE receiver setup no longer needs a mime type in the track info. The worker detects the codec from the frames. If decryption cannot be set up for a remote track, the SDK unsubscribes from the track and emits an `EncryptionError`.

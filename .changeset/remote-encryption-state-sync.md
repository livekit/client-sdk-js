---
'livekit-client': patch
---

When a participant update changes the encryption of a subscribed remote track, the e2ee worker now applies the new state, so the worker decrypts exactly the tracks that `isEncrypted` reports as encrypted. `ParticipantEncryptionStatusChanged` now fires whenever `participant.isEncrypted` changes, with that value, and no longer repeats an unchanged state.

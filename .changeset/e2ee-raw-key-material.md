---
'livekit-client': minor
---

Send end-to-end encryption keys to the worker as raw key material, so that a key set while an iPhone or iPad is locked reaches the worker. `ExternalE2EEKeyProvider.setKey` does this on its own. A custom key provider can pass a `string` or an `ArrayBuffer` to `onSetEncryptionKey` in place of a `CryptoKey`, and `KeyInfo.key` has the new `KeyMaterial` type. A `CryptoKey` that cannot be posted is posted again when the page becomes visible.

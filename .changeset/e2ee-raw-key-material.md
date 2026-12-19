---
'livekit-client': minor
---

Send end-to-end encryption keys to the worker as raw key material, so that a key set while an iPhone or iPad is locked reaches the worker. `ExternalE2EEKeyProvider.setKey` does this on its own. A `CryptoKey` that cannot be posted is posted again when the page becomes visible.

`ExternalE2EEKeyProvider.setKey` now resolves before the worker has imported the key. If the worker cannot install a key, the room emits `RoomEvent.EncryptionError`.

**Custom key providers:** the signature of `BaseKeyProvider.onSetEncryptionKey` changes. Its `key` parameter is now `KeyMaterial` (`CryptoKey | ArrayBuffer | string`), and `KeyInfo.key` has the same type.

- Pass the raw material in place of a `CryptoKey`: a `string` is imported with PBKDF2, an `ArrayBuffer` with HKDF. A `CryptoKey` still works, but it does not reach the worker while an iPhone or iPad is locked.
- Code that reads `KeyInfo.key` as a `CryptoKey` (from `getKeys()` or a `KeyProviderEvent.SetKey` listener) must narrow the type first.
- `ExternalE2EEKeyProvider` now passes the raw `string` or `ArrayBuffer`. A subclass that overrides `onSetEncryptionKey`, a `KeyProviderEvent.SetKey` listener on it, and a reader of its `getKeys()` receive that raw material in place of a `CryptoKey`. A provider that passes a `CryptoKey` itself still receives a `CryptoKey`.

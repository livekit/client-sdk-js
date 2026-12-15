---
'livekit-client': patch
---

When the browser rejects the peer connection configuration, `connect()` now fails with `ConnectionErrorReason.LocalConfiguration` and the browser's error as `cause`, instead of reporting the server as unreachable and trying every other region.

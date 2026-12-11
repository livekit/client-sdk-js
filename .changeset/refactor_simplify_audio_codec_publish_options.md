---
'livekit-client': patch
---

Store explicit audio codec preferences in `publication.options.audioCodec` in object form, including when the caller passes a codec name like `'pcma'`.

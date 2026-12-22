---
'livekit-client': patch
---

A `TrackPublishedResponse` that arrives after its publish timed out is ignored with a debug log, instead of logging "missing track resolver" as an error

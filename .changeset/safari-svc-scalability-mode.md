---
'livekit-client': patch
---

Publish VP9 and AV1 as SVC on a Safari that supports `scalabilityMode`. Such a Safari sent three simulcast streams, and not one SVC stream, because the client used the legacy SVC encodings there.

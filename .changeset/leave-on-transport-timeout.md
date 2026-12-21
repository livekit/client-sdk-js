---
'livekit-client': patch
---

Send a `JOIN_FAILURE` leave when `room.connect()` gives up waiting for the transports, so the server no longer keeps the failed attempt as a participant while the retry joins with the same identity.

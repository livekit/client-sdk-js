---
'livekit-client': patch
---

Resume and full reconnect no longer wait a fixed 2 s before checking the peer connections. A resume waits until each transport is connected over a candidate pair of the new ICE generation. A resume without that evidence, for example in a browser whose stats carry no candidate `usernameFragment`, now waits 3 s instead of the previous 2 s. A full reconnect waits for its fresh transports to connect directly.

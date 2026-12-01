---
'livekit-client': patch
---

Resume and full reconnect no longer wait a fixed 2 s before checking the peer connections. A resume waits until the transports show a new ICE session (a connection state transition or a newly nominated candidate pair) and keeps the 2 s wait only as a fallback when the browser reports neither; a full reconnect waits for its fresh transports to connect directly.

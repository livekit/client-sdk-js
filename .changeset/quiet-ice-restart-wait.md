---
'livekit-client': patch
---

Resume and full reconnect no longer wait a fixed 2 s before checking the peer connections. A resume waits until the transports show a new ICE session (a connection state transition or a newly nominated candidate pair) and falls back to a 3 s wait only when the browser reports neither, long enough for a dead far end to report `disconnected`; a full reconnect waits for its fresh transports to connect directly.

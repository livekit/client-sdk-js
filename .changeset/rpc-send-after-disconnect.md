---
'livekit-client': patch
---

Log a warning instead of leaving an unhandled promise rejection when an RPC ack, response or request cannot be sent, for example because the room disconnected while an RPC handler was still running.

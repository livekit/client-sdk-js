---
'livekit-client': patch
---

Treat a signal WebSocket close with code 1001 (going away) as a normal close on React Native, which never sets `wasClean`. The server closes the socket this way after a leave, so every `disconnect()` there logged `error reading from signal stream` at error level.

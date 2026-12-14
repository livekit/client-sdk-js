---
'livekit-client': patch
---

Make `TextStreamWriter.close()` and `ByteStreamWriter.close()` safe to call more than once, and stop an unhandled rejection when the room disconnects while a text stream is open.

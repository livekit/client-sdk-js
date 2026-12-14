---
'livekit-client': patch
---

Handle the startAudio rejection from the internal AudioStreamAcquired listener so a refused playback no longer surfaces as an unhandled promise rejection.

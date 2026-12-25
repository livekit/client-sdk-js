---
'livekit-client': patch
---

Keep a paused simulcast track able to resume after its camera restarts at a resolution that needs fewer layers. Dynacast (the client turns off layers that no one watches) ignored every update after such a restart.

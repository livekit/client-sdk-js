---
'livekit-client': patch
---

Carry the ICE restart offer in the resume request instead of sending it in a second round trip, and fall back to a signalled restart when it goes unanswered

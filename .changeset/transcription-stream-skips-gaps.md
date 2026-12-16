---
'livekit-client': patch
---

Keep an `lk.transcription` text stream going past missing chunks instead of failing it, so a lost chunk drops a few words of the live transcript rather than freezing the rest of the segment. Other text streams and all byte streams still fail on a gap.

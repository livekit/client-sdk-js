---
'livekit-client': patch
---

Keep a plain-text `lk.transcription` stream going past missing chunks instead of failing it, so a lost chunk drops a few words of the live transcript rather than freezing the rest of the segment. JSON-format transcripts, other text streams and all byte streams still fail on a gap.

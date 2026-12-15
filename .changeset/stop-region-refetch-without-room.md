---
'livekit-client': patch
---

Stop the background region refetch on LiveKit Cloud after a failed or aborted connect, and when a refetch was in flight as the cleanup ran after a disconnect.

---
'livekit-client': patch
---

`pauseUpstream()` and `resumeUpstream()` no longer reject with a `TypeError` when a listener of their `UpstreamPaused` / `UpstreamResumed` event unpublishes the track while the call is running. The calls now resolve and leave the removed sender untouched, the same way they already behave when the track is unpublished at the time of the call.

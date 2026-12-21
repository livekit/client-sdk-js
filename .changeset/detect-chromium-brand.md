---
'livekit-client': patch
---

Detect Chromium based browsers from `navigator.userAgentData` when their user agent has no `Chrome/` token. They were treated as Safari on macOS before.

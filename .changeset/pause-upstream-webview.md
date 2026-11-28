---
'livekit-client': patch
---

`pauseUpstream` works in WKWebView apps and in-app browsers whose user agent has no `Version/` token, instead of throwing "not supported on Safari < 12".

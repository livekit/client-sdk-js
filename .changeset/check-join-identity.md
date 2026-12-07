---
'livekit-client': patch
---

Check that the identity in a join response matches the token. `connect()` now sets the local participant identity from the token before the join response arrives.

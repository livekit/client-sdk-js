---
'livekit-client': minor
---

Add `RoomOptions.flexFec`, on by default, which requests adaptive FlexFEC protection for every subscribed video track and keeps each track's requested protection across full reconnects; when off, `flexfec-03` is not negotiated for received video and `RemoteTrackPublication.setFecProtection()` is ignored.

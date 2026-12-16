---
'livekit-client': minor
---

Add client telemetry as the `telemetry` room extension, which the full `Room` installs: a Room on LiveKit Cloud reports its connect, reconnect, publish and subscribe spans, RTC statistics windows, SDK warnings and device state to its own project when its token carries the observability grant. `disableTelemetry()` opts the process out, and `Room.emitTelemetryEvent()` and `Room.setTelemetryAttribute()` add the app's own events and correlation ids. Some SDK warnings and errors now log a fixed message and put the error in the log context instead of the message text, and a room exports its warnings and errors whatever the `setLogLevel` level, so only `disableTelemetry()` stops that export.

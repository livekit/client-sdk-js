---
'livekit-client': patch
---

Forward the React Native OS version in client info. `LiveKitReactNativeInfo` gained an optional `osVersion`, which `getClientInfo` now sends as `ClientInfo.os_version`; React Native sessions previously reported an OS but never an OS version. Populated by `@livekit/react-native`, and left unset when the installed version predates it.

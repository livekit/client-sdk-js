# Client telemetry (maintainers)

The contract — events, attributes, cadences, destination and upload policy — is
[`livekit-telemetry/SPEC.md`](https://github.com/livekit/rust-sdks/blob/main/livekit-telemetry/SPEC.md)
in rust-sdks. The Swift, Kotlin and Dart SDKs get it from the Rust core; a browser cannot link
that core, so `src/telemetry/` is the same pipeline in TypeScript, and `@livekit/react-native`
reuses it (it only wires `configureTelemetryHost()`: a file cache, device state, resource names).

Telemetry is a room extension. Core (`CoreRoom`, `LocalParticipant`, `RTCEngine`) knows nothing
about it: core reports a `RoomDiagnostic` to every installed extension through the `onDiagnostic`
hook (`src/room/extensions.ts`), and `extension.ts` is the one place that turns those reports and
the engine's events into spans, RTC windows and events. The full `Room` lists the extension. A
room built with `createRoom()` from `livekit-client/core` collects nothing unless the app lists
`telemetry`, and `pnpm check:core` makes sure that the core bundle contains no telemetry module.

Every fixed name and enum value comes from the generated `@livekit/protocol/semconv`. A unit test
pins what the pipeline sends to that registry.

| File                      | Role                                                                                                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extension.ts`            | the `telemetry` room extension: maps diagnostics and engine events to the scope, owns the stats poller, adds `emitTelemetryEvent()` and `setTelemetryAttribute()` to the room |
| `index.ts`                | starts the pipeline with the first Room that installs the extension; `disableTelemetry()`; the host hook; SDK warn/error capture                                              |
| `scope.ts`                | one per Room: trace id, Room attributes, `lk.connect` / `lk.reconnect` / `lk.publish` / `lk.subscribe`, RTC windows, the two app calls                                        |
| `pipeline.ts`             | queue → write-ahead cache → one request in flight; projects, tokens, holds, budget, the answer table, the self-report, opt-out                                                |
| `transport.ts`            | Cloud URL rules, token claims, answer classification, Retry-After, backoff, the request                                                                                       |
| `otlp.ts`                 | record shapes and a protobuf writer for the two OTLP export requests                                                                                                          |
| `webrtc.ts`, `poller.ts`  | one `getStats()` per peer connection → SPEC readings → windows                                                                                                                |
| `storage.ts`, `device.ts` | the cache interface and memory store; device state → events, cadence, holds                                                                                                   |

Tests: `telemetry.test.ts` and `extension.test.ts` (unit, mock fetch) and
`telemetry.browser.test.ts` (the whole story in Chromium against `livekit-server --dev` and a
local collector; see the PR for the commands).

## What a Room sends, and when it sends nothing

Both ingest URLs carry `?sdk=<name>&version=<version>`, the same pair that the signal connection
sends (`clientSdkParams()` in `src/room/utils.ts`), so that the collector can filter by SDK. A
host SDK that names itself with `setWrapperSdkInfo()` is named the same way in both places.

A Room sends telemetry only when all of these are true: the server URL is a LiveKit Cloud project
host over TLS, a token of this Room carried the observability grant under the current connection,
and the app did not call `disableTelemetry()`. The token must be usable: a token that is expired,
or that the collector refused, opts nothing in. A Room on a self-hosted server, or one without a
grant of its own, collects nothing: it opens no span, holds no upload, arms no timer and does not
poll `getStats()` for telemetry. Another Room's grant on the same project never opts a Room in.

Only `*.livekit.cloud` hosts have an ingest. A custom domain in front of a Cloud project collects
nothing. The SDK cannot tell from the URL that such a host is a Cloud project. It does not send
records and a token to a host that it cannot name. Support for custom domains needs the server to
name the ingest host in the join response.

Each record goes to the project of the Room that made it, or nowhere. A capture failure is its
Room's record. An SDK warning that names no Room is exported only while every Room in a call
sends to one and the same project. In all other cases the SDK drops it and counts it as
`dropped.unattributed`. Device state events and the self-report go to the project of the Room
that connected last.

A disconnect ends the connection for telemetry too. The Room keeps no destination, grant,
identity or correlation attribute of it. A token refresh that arrives late changes nothing, and
the next `connect()` starts from nothing. A project that answers 404 stays silent until a
different usable token arrives.

A collector override (`configureTelemetryHost({ endpoint })`) is for
local test runs. Records captured under the override go only to the override, without a token.
Batches that were cached for a Cloud project are never sent to the override.

Exported log records are the SDK's own warn and error lines. Only the message text is exported,
with credentials masked (a JWT, a bearer value, the user and password of a URL, a secret in a
query string). The structured log context is never exported. So a warning about the app's own
data (an identity, an RPC method, a track or topic name, a payload) has a fixed message and puts
that data in the context. Keep this rule when you add a warning. Room name and participant
identity travel in `lk.pii.*` attributes, so that a backend can drop or redact them as a group.

`disableTelemetry()` is in effect when it returns. Nothing more is captured or uploaded, every
record that was not sent yet is deleted, no timer of the pipeline stays armed, and no credential
is kept. The call is not remembered across page loads, so an app calls it on every start before
it creates the first Room. In a browser the cache is in memory, so nothing outlives the page. A
host with a persistent store (React Native) must make `clear()` durable: it throws when a batch
stays, and it finishes the deletion at its next start. If `clear()` throws, the SDK deletes batch
by batch and writes one local warning with the number of batches that stayed.

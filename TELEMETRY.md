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

Both ingest URLs carry `?sdk=<name>&version=<version>`, so that the collector can filter by SDK.
The signal connection sends the same pair (`clientSdkParams()` in `src/room/utils.ts`). A host
SDK that names itself with `setWrapperSdkInfo()` is named the same way in both places.

A Room sends telemetry under three conditions, and it needs all of them:

- The server URL is a LiveKit Cloud project host over TLS.
- A token of this Room carried the observability grant under the current connection. The token
  must be usable: a token that is expired, or that the collector refused, opts nothing in.
- The app did not call `disableTelemetry()`.

Until the server answers the join, the join token is text that nobody verified. Records from
before that answer wait in memory. That includes records and spans from before `connect()`. After the answer they go to the project like every other
record, and the token can become the bearer of the project. A join that fails sends them under
its own token only, never under the token of another Room, and that connection collects nothing
more. The answer to one join attempt releases the records of that attempt only. Another attempt
that presents the same token, to the same host or to another one, keeps its own records. A cached
batch of this kind has an upper-case kind letter in its id. A process that does not hold the
token of such a batch deletes it. A batch that is too large splits, and both halves keep the
token. If the store has no room for the halves right now, the batch stays whole with its token. Only that batch waits, until the next pass of the upload timer starts. The batches behind it still go out, and that makes room.
The project is not paused, because the shortage is local. A 401 for such a batch deletes that batch only. It does not refuse the token at another
host.

A Room on a self-hosted server, or one without a grant of its own, collects nothing. It opens no
span, holds no upload, arms no timer and does not poll `getStats()` for telemetry. Another Room's
grant on the same project never opts a Room in.

Only `*.livekit.cloud` hosts have an ingest. A custom domain in front of a Cloud project collects
nothing. The SDK cannot tell from the URL that such a host is a Cloud project. It does not send
records and a token to a host that it cannot name. Support for custom domains needs the server to
name the ingest host in the join response.

Each record goes to the project of the Room that made it, or nowhere. A capture failure is its
Room's record, under the connection that was open at the start of the capture. The SDK drops and
counts a failure of a capture that began before the previous connection of the Room ended. The
SDK compares the two moments on the monotonic clock.
Device state events and the self-report go to the project of the Room whose join the server
accepted last.

A disconnect ends the connection for telemetry too. The Room keeps no destination, grant,
identity or correlation attribute of it. A token refresh that arrives late changes nothing, and
the next `connect()` starts from nothing. A project that answers 404 stays silent until a
different usable token arrives. The 404 counts only for the token that the request carried. An
answer to a request that an earlier token sent changes nothing. The owner's opt-out answer (403)
holds for the whole process. It also outlives the bearer of the project.

A collector override (`configureTelemetryHost({ endpoint })`) is for
local test runs. Records captured under the override go only to the override, without a token.
Batches that were cached for a Cloud project are never sent to the override.

Exported log records are warn and error lines that a Room with telemetry wrote through its own
loggers. Such a line carries its Room, and it goes to the project of that Room. Every other line
stays local, and so does every line below warn. That includes a line from a module logger that
names no Room (the data track and device manager modules, for example). It also includes a line
from a room without telemetry. The name of a logger proves nothing: the public `getLogger()`
gives an app the named loggers of the SDK too. The SDK takes a line in the logger that the Room
holds, before the console and before a log extension of the app. A line that a log extension
writes from inside its callback is the app's line, and it stays local. The SDK drops and counts
(`dropped.unattributed`) a line of a Room that is not in a call.

The SDK exports only the message text, cut to 1024 bytes, with credentials masked: a JWT, a
bearer value, the user and password of a URL, and a secret in a query string. The SDK never
exports the structured log context.

So a message must be a fixed template. It can fill in an SDK enum, a counter or an id that the
server assigned. Put everything else in the context. That includes the text of an exception and
a value that a remote peer chooses. It also includes a value of the app: an identity, an RPC
method, a track or topic name, a payload. `log-messages.test.ts` reads every warn and error call
in the source. It fails for a message that is built at run time and is not in its reviewed list.
A message that is not text, an error object for example, exports its type name only.

A failed span exports `error.type`, one of a fixed list of error categories, and no message. The
list in `scope.ts` has the names of the SDK error classes, the `DOMException` names of a failed
capture and of WebRTC calls, and three built-in error types. Every other `Error` exports `Error`,
whatever its `name` says. That includes an SDK error and a `DOMException` with a name that a
caller chose. A thrown string and every other value export `unknown`. The SDK reads the `name` once, so the
checked value is the exported value. A unit test reads
`src/room/errors.ts` and fails for an SDK error name that the list does not have.

A subscribe ends with its first media only on a reading of its own subscription. The read began
after the track was attached, and the bytes grew past the totals of an earlier receiver. The SDK
numbers each `getStats()` call at its start, and takes the list of the Room's tracks at the same moment. A call that began before the attachment changes
nothing, however late its answer lands. A stats entry that names no media track is counted for no track. A track can be attached more than once in one connection. A stats entry names its media track, so a new `MediaStreamTrack` id cannot show the earlier receiver. Its first bytes count at once, like the bytes of a first attachment. An attachment with a media track id that the publication had before is different, and so is an attachment with no id. A report can then still show the earlier receiver, with every byte that it got up to its end. So such an attachment takes a baseline for each layer at its first reading. Only growth past that baseline is its first media. That costs one stats read, about one second. Room name
and participant identity travel in `lk.pii.*` attributes, so that a backend can drop or redact
them as a group.

After `disableTelemetry()` returns, the opt-out is in effect. Nothing more is captured or
uploaded. Every record that was not sent yet is deleted. No timer of the pipeline stays armed,
and no credential is kept. A span that the app still holds through a pending publish keeps no
token and no project host. The call is not remembered across page loads, so an app calls it on
every start before it creates the first Room. In a browser the cache is in memory, so nothing
outlives the page. A host with a persistent store (React Native) must make `clear()` durable. If
a batch stays, `clear()` throws, and the store finishes the deletion at its next start. If
`clear()` throws, the SDK deletes batch by batch and writes one local warning with the number of
batches that stayed.

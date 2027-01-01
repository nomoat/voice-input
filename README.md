# voice-input

Streaming voice input that does not lose words. One wire protocol, one Node
relay, and clients for Web (TypeScript + React), iOS/iPadOS (Swift) and
Android (Kotlin).

- **Live text** above the button while the person speaks.
- **Two gestures:** tap to talk hands-free until a second tap, or hold to talk.
- **Durable:** the client keeps the audio and the committed text on disk until
  the text is inserted. A lost network, a failed speech service or a killed app
  loses no words. Sessions run up to 20 minutes.
- **Segmented relay:** the server cuts audio at pauses into segments of at most
  60 s, each with its own speech-service session and failover.

```text
Client ──voice/v1 (wss)──► your server: voice relay ──► Doubao · Gemini Live · WeType · …
```

- [PROTOCOL.md](PROTOCOL.md): the wire protocol, segments, journal and resume.
- [INTERACTION.md](INTERACTION.md): gestures, live panel, stops, recovery.
- [conformance/](conformance/): scenarios every client must pass.
- [Rust speech core](rust/README.md) for sample-aligned segmentation, interchangeable recognizers, replay and incremental text planning.

## Server (Node)

```ts
import { createVoiceRelay, speechChain, speechChoiceFor, doubao, doubaoIme, geminiLive } from '@nomoat/voice-input/server';

const relay = createVoiceRelay({
  path: '/api/voice/stream',
  secret: process.env.VOICE_SECRET!,                  // derives stable per-user device ids
  authenticate: async (req, token) => verify(token),  // → { userId, speech?: 'doubao' | 'gemini' } | null
  providers: (req, start, user) =>
    speechChain(user.speech ?? speechChoiceFor(start.languages), {
      doubao: doubao({ apiKey: process.env.DOUBAO_SPEECH_KEY }),
      doubaoIme: doubaoIme(),
      gemini: process.env.GEMINI_API_KEY ? geminiLive({ apiKey: process.env.GEMINI_API_KEY }) : undefined,
    }),
  metric: (m) => console.log(JSON.stringify(m)),      // counts and times only
});
server.on('upgrade', (req, socket, head) => { if (!relay.handleUpgrade(req, socket, head)) socket.destroy(); });
```

Each person chooses a speech service, `doubao` or `gemini`. Store the choice
with the account: set it once when the account is made, with
`speechChoiceFor(languages)` (a Chinese first language picks Doubao, any other
Gemini), and change it only when the person does. `speechChain` puts the
chosen service first and keeps the others as fallbacks, so a failed service
loses no words. `providerChain(regionOf(countryOf(req), languages), set)`
chooses by the edge's country header instead.

`doubao({ apiKey })` is Volcengine's streaming speech recognition
(豆包语音, `bigmodel_async`), with an API Key from the 豆包语音 console. It
takes `resourceId` (default `volc.seedasr.sauc.duration`, ASR 2.0). The key
stays on your server. Leave `hotwords` unset: in tests on 2026-11-27, any
hotword made `bigmodel_async` drop the words it could not match, and a product
name gave no gain.

Pass `format` to clean each segment's final text before its `commit`
(punctuation, fillers, self-corrections; PROTOCOL.md, Segment clean-up). It
gets the text and `{ provider, languages, signal }`, and returns the cleaned
text, or `null` to leave it.

Every product uses one shared clean-up after speech-to-text, with the same
model and the same rules for every speech service (Doubao, Doubao IME, WeType,
Gemini). `voiceCleanup(openaiText({ apiKey }))` is that clean-up. It makes one
plain HTTP call to OpenAI Chat Completions with `gpt-6-luna` (`CLEAN_MODEL`,
OpenAI's cheapest current model), `reasoning_effort: none` and temperature 0,
on a keep-alive connection. Segments use OpenAI's priority tier: from AWS
us-east-1 on 2026-11-30 it answered in 0.45–0.71 s, against 0.66–2.3 s on the
default tier, which often missed the 1.2 s budget. `tidy` is not waited on in
the same way and uses the default tier. `segment` cleans each segment with the
short-segment prompt `FORMAT_SYSTEM`; `tidy` cleans a whole transcript into
Markdown with the long-text prompt (`tidyPrompt`):

```ts
const cleanup = process.env.OPENAI_API_KEY ? voiceCleanup(openaiText({ apiKey: process.env.OPENAI_API_KEY })) : undefined;
createVoiceRelay({
  // …
  ...(cleanup ? { format: cleanup.segment } : {}),
  formatMs: 1200,
});
// A long transcript (documents, screenplays):
const { markdown, tidied } = await cleanup.tidy({ text, surface: 'document' });
```

Without a key there is no clean-up: commits carry the recognizer's text.

A cold TLS connection takes a large part of the 1.2 s budget. So `segment`
has `warm(ctx)`: the session calls it once right after `ready`, and the first
commit comes seconds later on a warm connection. `warm` sends
`GET models/{model}` with the key (no user text) and ignores its answer. It
never throws, runs at most once while one is in flight, and at most once per
`warmEveryMs` (default 30 s) after a warm-up or a clean-up. Idle connections
stay open until OpenAI closes them; the warm-up at each session start covers
that.

`doubao({ apiKey, smooth: true })` also asks Volcengine to remove fillers and
repeats (`enable_ddc`) before the shared clean-up. The session metric counts
`format.used`, `format.skipped`, `format.fallback` and `format.maxMs`.

`tidyDictation(request, complete)` is the long-text step with your own model
call; it refuses outputs that drop or add content.

### Standby: listen at once

Each client can keep one socket signed in before the press (PROTOCOL.md,
Standby socket). The press then sends `start` and audio at once, with no
token fetch, no TCP/TLS handshake and no sign-in round trip, and the panel
opens on `Listening` instead of `Connecting…`. The relay needs no change to
allow it; these options tune it:

| Option | Default | Meaning |
|---|---|---|
| `standbyPerUser` | 4 | Signed-in standby sockets per user; a new one replaces the oldest idle one. |
| `standbyTotal` | 5000 | Standby sockets on this relay. |
| `standbyMs` | 30 min | A standby socket closes this long after it signed in, at its next idle moment; the client signs in again in the background. |
| `refresh` | — | `(req, user) => VoiceUser \| null`: reads the person's current settings (languages, speech choice, consent) before each session on a standby socket, without the token. Return null or throw `VoiceRefusal` to refuse. Audio that arrives meanwhile waits. Without it, a standby socket keeps the settings from its sign-in until `standbyMs`. |

`relay.standby` counts the standby sockets. A client turns standby on by
naming the signed-in account (`standbyAccount` below); a different account
closes the old socket, so a dictation never runs as someone else.

The `voice.session` metric (one per session, at its end) carries the times
that make up the wait for the first word:

| Field | Meaning |
|---|---|
| `warm` | The session started on a standby socket. |
| `waitMs` | Client time from the press (or reconnect) until `start` was sent: token, connection and sign-in. About 0 when `warm`. |
| `authMs` | The host's `authenticate` for a cold session. |
| `refreshMs` | The host's `refresh` for a warm session. |
| `voiceMs` | When the person began to speak, after the press. |
| `connectMs` | Connecting the speech service for the first voiced segment. |
| `firstTextMs` | From the first voiced frame reaching the relay to the first interim text. |

The Doubao IME and WeType adapters use reverse-engineered consumer endpoints
([nomoat/free-asr](https://github.com/nomoat/free-asr)); they can change
without notice. WeType needs FFmpeg with libopus and its keys in options.

## Web (React)

```tsx
import { VoiceButton, chineseVoiceStrings } from '@nomoat/voice-input/react';

<VoiceButton
  anchor={composerRef}
  strings={chineseVoiceStrings}
  config={{
    url: 'wss://example.com/api/voice/stream',
    token: () => getToken(),
    languages: ['zh-CN'],
    target: `doc:${docId}`,
    onText: (text) => insertAtCursor(text),
    standbyAccount: user?.id,   // keeps a signed-in socket ready while the button is on screen
  }}
/>
```

`standbyAccount` keeps one socket signed in while a button is mounted and the
page is visible (closed 30 s after the page is hidden or the last button
unmounts). Call `closeVoiceStandby()` on sign-out.

A ticket callback can throw `new VoiceEndpointError('unauthorized')`
when signed out, or `new VoiceEndpointError('refused')` for a refusal.
Import it from `@nomoat/voice-input/client`. Other exceptions retry offline.

With `hotkeys`, Space and `/` work while no text field or control has the
focus: hold Space to talk, tap Space for hands-free, press `/` to type.

```tsx
<VoiceButton config={config} hotkeys={{ focus: () => fieldRef.current?.focus(), scope: composerRef }} />
{!focused && !draft && keyboard && <VoiceKeyHint strings={strings} />}  // keyboard = useKeyboardDevice()
```

The last mounted composer with `hotkeys` owns the keys. `useVoiceHotkeys`
gives the same keys to a host with its own gestures.

`useVoiceButton` gives the same gestures for your own button component;
`VoicePanelPortal` renders the live panel; `VoiceRecovery` shows unfinished
dictations for a target. `@nomoat/voice-input/client` has the framework-free
`VoiceSession`, IndexedDB store and microphone capture.

## Swift (iOS 17+, macOS 14+)

`Package.swift` at the root has two products:

- `VoiceInputCore`: protocol types, text rules, journal, `FileVoiceStore`
  (Application Support/VoiceInput, frames in 300-frame chunk files),
  `VoiceSession`, `MicrophoneCapture` (AVAudioEngine → 16 kHz mono Int16) and
  `URLSessionVoiceSocket`.
- `VoiceInputUI`: `VoiceInputController`, `VoiceButton`, `VoiceLivePanel`,
  `VoiceRecoveryBanner`, the built-in strings and `UITextView.insertVoiceText`.

```swift
import VoiceInputCore
import VoiceInputUI

@State private var voice = VoiceInputController(configuration: .init(
    endpoint: {
        let ticket = try await api.voiceTicket()            // a fresh credential per connection
        return VoiceEndpoint(url: ticket.url, token: ticket.token)
    },
    languages: VoiceInputController.preferredLanguages(),
    target: "doc:\(docID)",
    surface: "document",
    onText: { text, info in textView.insertVoiceText(text) },
    tidy: { text in try await api.tidy(text) },             // optional; texts of 80+ characters
    standbyAccount: account.id                               // a signed-in socket waits while the app is active
))

VStack {
    VoiceRecoveryBanner(controller: voice)
    VoiceLivePanel(controller: voice)                         // above the composer
    HStack { composer; VoiceButton(controller: voice) }
}
```

At accessibility text sizes the whole live panel scrolls as one by default.
`VoiceLivePanel(controller: voice, pinsHeader: true)` keeps the meter, the time
and the status above it, so only the text and the buttons scroll.

With `standbyAccount`, every controller of the app shares one socket signed
in as that account; it closes in the background and signs in again when the
app becomes active. Call `VoiceStandby.closeShared()` on sign-out.

The endpoint closure runs for every connection attempt; throw
`VoiceEndpointError.unauthorized` when the host's credential is refused (three
in a row fail the session), or `VoiceEndpointError.refused` when the host will
not connect this dictation at all (the session fails at once and keeps the
dictation on the device for the recovery banner). `VoiceTextInfo.mode` (`hold`, `handsFree`, `restore`,
or `undecided` for a press the system ended before it became a hold) and
`stoppedBy` (`interrupted`, `limit`, `silence`) say how a dictation ended. A
host that sends on release sends only for `mode == .hold` with no `stoppedBy`
and inserts everything else. A hold ends as `interrupted` when the system
cancels the touch, the app goes to the background or an audio interruption
begins; it shows no notice. Hands-free pauses on an interruption and resumes
after it.
`VoiceInputController.recoverable` lists the target's dictations that were not
inserted; `VoiceRecoveryBanner(controller:)` shows the first one and takes no
room in a stack when there is none. Strings default
to `VoiceStrings.current` (Chinese for a `zh` locale, else English); pass
`englishVoiceStrings`, `chineseVoiceStrings` or your own `VoiceStrings`.

Hosts declare `NSMicrophoneUsageDescription` and, so that hands-free keeps
recording in the background, `UIBackgroundModes` = `audio`.

```sh
swift test            # macOS: conformance/*.json, file store, session scenarios
```

## Android (Kotlin)

`android/voiceinput` is an Android library module (namespace
`com.nomoat.voiceinput`, minSdk 26, Jetpack Compose). It builds on its own
(`cd android && ./gradlew :voiceinput:testDebugUnitTest`) or inside a host
build: copy the directory, `include(":voiceinput")` in the host's
`settings.gradle.kts` and add `implementation(project(":voiceinput"))`.

- `com.nomoat.voiceinput`: `VoiceSession` (coroutines, `state: StateFlow<VoiceState>`,
  `start`, `setMode`, `finish`, `cancel`, `abandon`, `detach`, `markInserted`,
  `saveTidy`, `result: Deferred`, `VoiceSession.restore`), the journal,
  `MemoryVoiceStore`, `FileVoiceStore` (`filesDir/voice-input/<session>/`),
  `listDictations`, `VoiceGesture`, `OkHttpVoiceSocket` and `MicrophoneCapture`
  (`AudioRecord`, `VOICE_RECOGNITION`, 16 kHz mono PCM16; audio focus loss
  pauses the session).
- `com.nomoat.voiceinput.ui`: `rememberVoiceInputController`, `VoiceButton`,
  `Modifier.voiceInputGesture`, `trackVoicePress` (for a host's own gesture
  code), `VoiceLivePanel`, `VoiceRecoveryBanner` and `englishVoiceStrings`.
  `chineseVoiceStrings` and `voiceStrings(locale)` are in `ui/ChineseStrings.kt`,
  which a host that ships only English can leave out.

```kotlin
val voice = rememberVoiceInputController(
    VoiceInputConfig(
        url = "wss://example.com/api/voice/stream",
        token = { auth.freshToken() },
        languages = listOf("zh-CN"),
        target = "doc:$docId",
        onText = { text, info -> insertAtCursor(text) },
        standbyAccount = account.id,   // a signed-in socket waits while the app is in the foreground
    ),
    strings = chineseVoiceStrings,
)
Column {
    VoiceLivePanel(voice, strings = chineseVoiceStrings)
    Row { TextField(/* … */); VoiceButton(voice, strings = chineseVoiceStrings) }
}
```

With `standbyAccount`, the app's controllers share one socket signed in as that
account; it closes on `ON_STOP` and signs in again on `ON_START`. Call
`VoiceStandby.closeShared()` on sign-out.

`onText` receives `VoiceTextInfo` with the session's final `mode` (`Hold`,
`HandsFree` or `Restore`) and `stoppedBy` (`Interrupted`, `Limit`, `Silence`,
or null when the person ended it), so a host can, for example, send a
released hold and keep everything else in the field. A hold finishes as
`Interrupted` when the app goes to the background, when another app takes
audio focus, or when the system cancels the touch. Hands-free pauses while
another app has audio focus, and keeps recording in the background through
`VoiceRecordingService`, a
foreground service of type `microphone` that the library manifest declares;
if Android refuses to start it, the session finishes instead.

On Android, omit the token provider for a relay that accepts anonymous connections.
If a configured provider throws or returns a blank or missing ticket, the client
waits and retries without opening an unauthenticated socket. Throw
`VoiceEndpointError(VoiceEndpointError.Kind.Unauthorized)` for a signed-out
account or `VoiceEndpointError(VoiceEndpointError.Kind.Refused)` for a refusal.
Recovery banners show the same failure messages as live dictation.

The session takes its `CoroutineScope` and clock from `VoiceSessionOptions`, so
tests run it on a `TestScope` with virtual time. `src/test` runs
`conformance/*.json` (text, gestures and every session scenario) on the JVM. A
vendored copy without the repository root reads the files from
`voiceinput/conformance/` or the `voiceinput.conformance` system property.

## Development

```sh
pnpm install
pnpm typecheck && pnpm test
pnpm build            # dist/ is committed so apps can depend on a Git revision
pnpm check:dist
cd android && ./gradlew :voiceinput:testDebugUnitTest
```

Automated tests use synthetic PCM. They never open a microphone.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE)

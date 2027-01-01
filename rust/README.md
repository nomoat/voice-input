# voice-input-core

A dependency-free Rust library for comparing speech recognizers and planning incremental notes.
It works on a serial worker with normalized PCM, immutable windows or committed text.
It opens no files, devices or sockets. The host owns capture, persistence, authentication,
authorization, scheduling and provider calls. This is an optional library. The existing
voice/v1 clients and Node relay run independently of it.

```text
normalized PCM ── Segmenter ── Window ─┬─ Session A ─ engine A ─ Commit ─┐
                                     └─ Session B ─ engine B ─ Commit ─┴─ compare
one selected transcript ─ Passage ─ plan_delivery ─ acknowledged text ─ plan_summary
```

## One provider contract

Use a separate `Session` for each run. Pin the language, engine name, effective revision
and execution mode. Assign a distinct nonzero run ID. A revision can describe a model,
decoder and configuration together, or the exact system build. Declare an opaque service
as such when its backing model is unknown.

| Execution | Adapter responsibility |
| --- | --- |
| `Embedded` | Decode the supplied samples with a local model. |
| `SystemOffline` | Use a platform recognizer only when it guarantees on-device execution and accepts the supplied audio. |
| `Remote` | Authenticate an authorized cloud or self-hosted service. Route only the approved window. |
| `Recorded` | Feed earlier answers locally. Keep the original provenance separately. |

Every recognizer must implement `availability(language)`. Probe each option before
presenting the choice. Show the specific reason for a blocked engine. Checking,
unsupported languages, missing or invalid assets and denied permissions have distinct
codes. Probing must never trigger a download, permission prompt or transcription.
Refresh platform capabilities on changes and before handing off audio. A session checks
the pinned provider at open and again at dispatch. For channel adapters the host supplies
the language-specific result and owns its freshness. Use a fresh session if it changes.

Implement `Recognizer` directly or use `HostAdapter::channel` for a worker in another
runtime. The worker receives `Command::Start(Request)` and `Command::Cancel(Attempt)`.
The host forwards results through `Session::accept`. A native binding can expose these
commands and responses to Swift, Kotlin or a desktop worker. The companion static library in `ffi/` exposes a local-only C interface for serial
workers. See `ffi/include/voice_core.h` for pointer lifetimes and fixed error codes.
Check each return code, copy each window before calling back, and close on failure.

```rust,ignore
let (adapter, commands) = HostAdapter::channel(&profile, availability);
let mut session = Session::for_windows(profile, adapter, window.info().sequence)?;
session.submit_window(&window)?;
session.seal()?;
session.dispatch()?;

if let Ok(Command::Start(request)) = commands.try_recv() {
    // The adapter can send partials first. Report the actual engine on every update.
    let response = worker.recognize(&request).await?;
    if let Event::Committed(result) = session.accept(response)? {
        run.record(&request, result, None)?;
    }
}
```

- `start` returns an error only if handoff failed. After handoff, the adapter reports a
  final transcript, explicit silence, a confirmed failure or an unknown outcome. An
  empty string is invalid. Drafts replace earlier drafts of that attempt and never
  enter delivery or summarization. Partial revisions start at 1.
- Supply word or line spans relative to the window, in normalized samples. The core
  validates and converts them to absolute sample ranges. Use `Transcript::plain` if
  only window timing is available. A provider must disclose the timing it actually has.
- Dispatch at most one window at a time per session. On confirmed failure, explicitly
  retry the same job or mark it missing. A new attempt invalidates earlier callbacks.
  Reconcile an uncertain outcome under its original job and attempt before proceeding.
  Keep the external job ID stable across retries. No automatic engine substitution occurs.
- Remote execution defaults to denied. The host must check the original permission,
  current permission and account before handing off audio and before accepting results.
  On withdrawal, invalidate the host worker's authorization immediately, discard queued
  commands and call `revoke_remote`. Cancel on sign-out or deletion. Cancellation cannot
  retract bytes already sent. Execution labels are host assertions, not a sandbox.
  Text delivery, remote recognition and audio storage each require their own policy.

A voice/v1 adapter can packetize a window for a relay. Keep transport padding out of
the sample range. A relay may segment again, clean text or switch providers. Label that
run as the relay configuration unless the actual provider and revision are guaranteed.
A microphone-only platform API cannot participate in a fixed-input comparison.

## Audio and time

On a worker, call `Session::new` and `push(first_sample, pcm)` for signed 16-bit mono
PCM at 16 kHz. Each block holds at most 1,600 samples. The first position is zero.
The host supplies decoded, continuously resampled audio and keeps a mapping to the
original frames. Archive before recognition if recovery is required. All queues here
are in memory. A successful push gives no storage receipt.

Segmentation uses 20 ms RMS frames independently of block boundaries. Defaults allow a
cut after 20 seconds at a quiet interval of 1.5 seconds below RMS 200 and force a cut
at 60 seconds. These are adjustable starting points. The segmenter retains quiet audio,
never pads the tail and never cuts solely because an input block ended. Windows own
disjoint half-open ranges. Use `gap(resume_at)` to flush before a discontinuity and
`seal()` after the final input. A rejected block with `Backpressure` consumed no samples.
Drain existing work and retry it, or retain it in the host archive. Continue dispatching
and accepting after seal until `drained()`.

For fixed-input replay, produce windows once with `Segmenter` or restore them using
`Window::from_archive`. Pass the same windows to `Session::for_windows` for every run.
The first sequence can be specified for resumed work. Later sequences must be contiguous.
Positions may jump forward across gaps. `ClockAnchor::times` converts sample ranges to
capture times in milliseconds. Set a new anchor at each clock discontinuity.
Use original capture time for imported audio, even when delivery happens much later.

## Independent text planners

Create `Passage` values from committed results. Supply an ordered unsent suffix, its
acknowledged sequence (`through`, initially zero) and the final sequence if known.
Keep separate cursors for delivery and summarization. Each planner uses caller-supplied
times in milliseconds from the same clock as its inputs. A sequence hole blocks later text.

- `plan_delivery` returns an ordered append at the first applicable size, age, capacity
  or stop condition. The age starts at the earliest pending nonblank passage. Stop
  flushes the current prefix. Seal requires acknowledgment through the known final sequence.
- `plan_summary` independently selects an excerpt, combines chapters or prepares the final
  input. The caller chooses first, subsequent and burst delays, the fresh-text budget
  and the chapter limit. Supply ordered, active chapter IDs and their coverage. Replace
  chapters consumed by a combine with its result. Blank ranges can advance without a
  model call. A single complete chapter can be reused at the end.
- Budgets count UTF-16 units. Delivery counts text only. `SummaryInput::fresh_text()`
  joins nonblank passages with one newline and counts separators toward the fresh budget.
  Pass prior chapters as separate context. A passage that cannot fit by itself raises
  `BudgetExceeded`. The host checks the complete model context and token limit.
- Persist a plan and its identity before dispatch. Advance its cursor only after durable
  success. A planning decision grants no permission to send data. Evaluating either
  planner with a simulated clock requires no recognizer or summary service.

## Measure one variable at a time

Use `evaluation::replay` for a synchronous answer per window. The callback can return a
fixture or use a pinned engine. For asynchronous workers, call `Run::record` with the
actual request and terminal commit. Include total elapsed time across attempts to
measure real-time factor. Omit it for recorded answers. These helpers retain audio and
text in memory. Limit evaluation to a bounded corpus and keep its data private.

`Run::score` measures a single run. `evaluation::compare` checks the language, sequence,
boundary reason, sample range and every PCM sample before comparing two runs. Without
references, results include window disagreement, missing windows, silence, retries and
optional real-time factor. A disagreement identifies a difference, never a winner.

Supply a window-aligned `Reference` for accuracy. Character error rate uses Unicode
scalar values and word error rate uses whitespace tokens. Edit counts are summed across
windows before division. Missing speech counts as deletions. Output against reference
silence adds insertions. A zero denominator gives no rate. Scoring is literal and
case-sensitive. Use `Accuracy::add` with an explicit, versioned normalization policy for
other conventions. For a segmentation comparison, keep the original audio and model
fixed, then score against the full recording separately. For summary comparisons,
freeze the committed passages and their availability times instead.

## Live recording

Use one `live::Live` or `voice_live_open` handle per uninterrupted capture.
Feed consecutive 10 to 40 ms blocks of 16 kHz mono signed 16-bit audio and
a local speech probability in [0, 1]. Use None or -1 for energy detection.
Keep the original audio including silence. All flags apply at the end of
the current block. PREVIEW schedules a draft update every 320 ms.
REFINE requests a full-context correction of the open sentence at a pause.
A short pause can be followed by more speech. SEAL closes the current part
at a longer pause or at 30 seconds and resets the detector for the next
block. SPEAKING describes the current level with hysteresis.

The host associates drafts with the current part, replaces them in memory,
and uses only the sealed audio for persistent recognition and delivery.
Flush the remaining audio on stop even if no flag was returned. A delayed
preview cannot overwrite a committed part. Discard the handle on interruption.
Each C handle needs one serial owner. Keep the sample buffer valid for the
duration of push (1 to 1600 samples), then release the handle exactly once
with `voice_live_close`.

# Desktop resource verification

## First launch and tutorial previews

During a foreground launch, the shell creates its windows before dynamically
loading the embedded server's boot module. Both foreground and background startup
track that import and initialization together so an early Quit waits for both.
Desktop identity constants live in `main/server/identity.ts`: importing an ID
must not evaluate backend boot. The server remains in process and retains the
same readiness gate, migration backup, and Default Project initialization.
Deferring boot-module evaluation lets renderer loading overlap that work. Some
framework dependencies remain eager through other desktop features; this defers
boot and its unique dependencies, not the entire backend dependency graph. It
does not make backend initialization free or promise a particular launch time.

Tutorial workspace previews retain the real tab, sidebar, timeline and composer
components. Their fixed-size model scales with its CSS container, without a
ResizeObserver feeding size changes back through React. The preview is memoized
while its inputs stay the same; inherited theme and font tokens still update it.
Example messages get a current timestamp on each mount, avoiding a fixed date's
cold relative-date formatter. Only the current and exiting pages stay mounted,
and the shared motion fallback releases an exit even when reduced motion or a
hidden track produces no transition-end event.

Keep performance claims separate from correctness checks. The diagnostic
first-launch flow observed two preview ResizeObservers become zero and one
relative formatter construction become zero. Instrumented click and launch times
varied with host load, so those counts establish removed work, not a percentage
latency improvement. Use matched native production runs for launch and animation
comparisons; a development renderer or a software-composited private display is
not a native release benchmark.

## Voice model allocation

A worker first started for dictation loads Parakeet recognition, Silero
detection and ERes2Net speaker identification, leaving Kokoro synthesis
unloaded. Conversation and reading replies aloud prepare recognition and
synthesis together before the worker reports ready. Moving from dictation to a
live conversation starts synthesis preparation immediately; reading a reply
while dictating loads it on demand. All paths share the pending or successful
initializer. A canceled reply or preparation must not report a stale failure
against a newer voice, and a failed synthesis load can retry. Each text keeps
the voice selected when it was requested. Model files, quality settings,
download requirements and the 15-minute warm-worker lifetime are unchanged.

For comparisons, use fresh processes with the same installed models and a
fixed local speech fixture, alternating the original and changed loader. Record
recognition readiness, synthesis preparation and the first spoken sentence
separately. Measure native physical footprint, CPU time and wall time at each
stage. State the runtime, file-cache state and host load; direct inference
timings do not include microphone, agent or playback latency.

On 2026-11-09, two runs per loader on an Apple M-series Mac, Bun 1.4.4 and
sherpa-onnx-node 1.13.8, with warm model files and fresh processes, measured:

| Measurement | Original, all modes | Dictation | Conversation |
| --- | ---: | ---: | ---: |
| Footprint at readiness | 1567 to 1601 MiB | 1118 to 1134 MiB | 1569 to 1576 MiB |
| Footprint after two recognitions | 1648 to 1681 MiB | 1198 to 1210 MiB | 1649 to 1655 MiB |
| Ready | 0.99 to 1.51 s | 0.90 to 0.97 s | 0.94 to 0.95 s |
| CPU time through readiness | 1.73 to 2.21 s | 1.01 to 1.07 s | 1.71 to 1.72 s |
| First synthesis request to first sentence | 0.94 to 0.96 s | See handoff below | 0.85 to 0.86 s |
| Warm synthesis request to first sentence | 0.83 to 0.88 s | See handoff below | 0.83 to 0.87 s |

Dictation saved about 450 MiB in these runs. Conversation retained parallel
initialization and similar first-sentence timing; these samples do not establish
a latency improvement. One matched read-aloud run, without recognition first,
measured readiness at 0.94 s before and 0.99 s after, with its first sentence
0.863 s and 0.871 s after the request. Warm first sentences took 1.03 s and
0.83 s, respectively.

Preparing synthesis after dictation took 0.59 to 0.60 s; its subsequent first
sentence took 0.85 to 0.91 s and a warm one 0.83 to 0.89 s. Preparation can
overlap the agent's work, but a reply requested before it finishes still waits.
Once synthesis loads, the dictation memory saving is no longer expected.

The same fixture produced identical transcription and confidence in every run.
This single fixture does not establish general recognition accuracy, and these
direct Bun measurements do not establish the packaged Electron worker's latency
or memory saving.

## Resource soak runner

Run `bun run build` before measuring. From the worktree root:

```sh
bun scripts/desktop-soak.ts --duration=300 --interval=5 --output=/tmp/catamorphic-soak.json
```

The runner launches the real Electron build with isolated data and the fake agent.
It exercises repeated tab creation/close, then samples foreground, simulated
background and resumed idle. No external model or user workspace is involved.
Use `--duration=28800 --interval=30` for an overnight sample. Ctrl+C preserves
samples and runs normal app teardown.

Reports contain process-tree CPU deltas, summed RSS, process counts, and renderer
DevTools performance metrics (heap, nodes, listeners, requests and task duration
where Chromium exposes them). Summed RSS can double-count shared pages; compare
like-for-like runs, not it against an OS process's private footprint. The sampler
currently supports macOS and Linux. Its background phase emulates focus loss;
it does not simulate real OS sleep or prove native minimized-window behavior.

For sleep/wake investigations, collect a separate real-device recording including
suspend/resume timestamps. Preserve workload, build SHA, OS, interval, warmup and
baseline. Compare growth over repeated cycles and sustained idle CPU; do not claim
an overnight leak is fixed from a brief flat trace. Keep long runs outside the
normal merge gate. `e2e/runtime-idle.e2e.ts` remains the fast lifecycle regression
suite for hidden loops, browser visibility and guest cleanup.

## Idle work and live chats

ADR 0229 records the measurements. An idle Work does nothing on a short
timer: the embedded server's pollers wait `idlePollMs` (5 s) after a poll
that found nothing, unless known work falls due sooner, and are woken by
the writes that queue work; the window's chat lists, attention and
watchers read again on main's "chats changed" hint, and once when a hidden
window that dropped a hint shows again, with a 30 s safety poll (remote
projects keep their 2 s polls); a routine read never shows a refreshing
state, and a view renders only when its rows changed. A window coming
back to the front reads nothing by itself (`lib/query-client.ts`): every
open project's workspace stays mounted, and refetching each one's stale
queries at once made returning to Work stutter. Only what can change
with no hint opts back in: a pull request's state, and a file shown from
disk. Streamed deltas after an item's first
are recorded in 100 ms batches. Rules that follow:

- **A timer needs a reason on screen.** Before adding a poll, interval or
  infinite animation, measure an idle app (below). Prefer a hint from the
  process that makes the change, and keep a slow poll only as a backstop.
- **Routine reads are invisible.** A poll must not read a query's
  fetching state or report `refreshing`; collections take
  `{ type: "invalidate", quiet: true }`.
- **Use known pane state before measuring visibility.** A chat becoming
  active pulls the editor selection. Retained editors outside a slot in the
  visible workspace return no selection before calling `checkVisibility`;
  an empty selection needs no visibility read either. That browser read can
  synchronously flush styles across every retained transcript. A visible
  editor with selected text still checks CSS visibility before sharing it.
- **Infinite animations cost frames for as long as they run.** Each one
  keeps the compositor and GPU drawing at the display's rate. In the
  test desktop, a working chat's five spinners and two pulses cost about
  18% of a core in the GPU process and 4% in the window over an
  otherwise quiet step (paused: 1.6% and 2.8%).

**Method.** Measurements run in the isolated test desktop with the fake
agent's `perf turn` and `perf answer` scenarios (`e2e-fakes.ts`): many
short steps with changing activity, a long quiet step, then a long
Markdown answer streamed in 40 ms chunks. A temporary suite (never
committed) launches the built app with `--inspect` for main, then over
fixed windows reads per-process CPU (`app.getAppMetrics()` cumulative
CPU), per-thread CPU (`/proc/<pid>/task`), renderer `Performance.getMetrics`
deltas, CPU profiles of main and the window (`Profiler` over CDP and the
inspector), React commits and render roots (a
`__REACT_DEVTOOLS_GLOBAL_HOOK__` installed before React loads, walking
fibers with the PerformedWork flag), timers, `requestAnimationFrame`,
observers and fetches (wrapped in an init script), main-side fs, HTTP,
IPC and PGlite statements (wrapped from the inspector), and frames from a
CDP trace. Build the renderer unminified for readable profiles. Scenarios:
idle without a project; idle with a project, three tabs and a settled
floating chat; the right sidebar open; a live turn; 120 settled turns
while a turn streams; a hidden chat working; ten discarded session
artifacts. `e2e/runtime-idle.e2e.ts` keeps the fast guard: an idle chat's
window makes no chat-list reads on a short timer and never shows a
refreshing spinner.

### Before and after, 2026-10-13

Measured in the Linux test desktop (Docker on an Apple M-series Mac,
software compositing, other work on the host), 20 s idle windows and one
28 s scripted turn, against `bfe84d6c` plus this change. Percent of one
core; statements are PGlite statements per second on the main thread.
Host load moves single runs by about a fifth, more for the window and
GPU during a turn; counts do not move.

| Scenario | Main | Window | Statements/s | React commits/s |
| --- | ---: | ---: | ---: | ---: |
| Idle, no project | 8.4 → 2–4 | 0.6 → 0.7 | 18.8 → 5.0 | 0 → 0 |
| Idle, project, three tabs, settled chat | 10.7 → 2.4 | 3.4 → 2.5 | 36.7 → 5.8 | 6.0 → 0 |
| Idle, right sidebar open | 9.2 → 1.9 | 2.8 → 0.7 | 35.5 → 5.8 | 6.1 → 0.1 |
| Idle, ten discarded session artifacts | 9.7 → 2.3 | 1.6 → 0 | 67.7 → 6.6 | 4.8 → 0.3 |
| Idle after a hidden chat's turn | 5.3 → 1.7 | 1.9 → 0 | not measured | 0 → 0 |
| Live turn (steps, quiet step, streamed answer) | 13.6 → 8–10 | 26 → 24–29 | 171 → 80 | 21 → 16 |
| Live turn after 120 settled turns | 14.2 → 10.0 | 40 → 41–48 | 171 → 80 | 20 → 16 |
| A hidden chat's turn | 16.4 → 11–13 | 6.7 → 7–11 | 159 → 73 | 5.3 → 1.6 |

The window at idle keeps the composer caret's two frames a second. During
a turn the window and GPU process are spent in the chat timeline (its
scroll-following spring, Markdown parsed again per update, every turn
rendered per update, and its loops, see above), which this change does not
touch.

## Overflow hints

A list fades the edge it continues past with a mask (ADR 0237), applied only
while an edge fades and kept by listeners, so it costs nothing at rest and
nothing for a list that fits. Measured on an Apple M-series Mac (the dev
app, hardware compositing) over four alternating 13.5 s streamed answers
("pace the work quickly at length") in a chat scrolled to its end: the
window's renderer stayed within run-to-run noise (21 to 23% of a core with
the fade, 20 to 21% without), and the GPU process spent about 2 points of a
core more (10.6 and 9.8% against 7.7 and 8.2%), the masked conversation's
extra pass while it streams.

## Web page loading and sleeping tabs

ADR 0194 records the measurements. Three rules keep pages loading as they
do in Chrome:

- **Keep requests off the main process.** An Electron `webRequest`
  listener runs every request it matches through the main event loop,
  which the embedded server shares; a busy main thread then delays the
  page. Filter listeners by resource type (`types`), which Chromium applies
  before the hop. A URL filter does not avoid it. The `Sec-CH-UA` rewrite
  matches documents and fetch/XHR only.
- **No global V8 flags.** `js-flags` set at runtime reach every renderer,
  including every web page, and not the main process.
- **Unused tabs sleep.** `renderer/lib/tab-sleep.ts` unloads browser tabs
  out of sight for the profile's `browserTabSleep` time and starts a
  restored workspace's hidden tabs asleep; `main/browser-sleep.ts` keeps
  their page state and decides what keeps a page awake. A sleeping tab
  mounts no screen at all (ADR 0338, "What is out of sight" below). Native camera,
  microphone and screen sharing grants conservatively keep a tab awake until
  navigation, including capture in an extension's private world. Changing a site
  permission away from Allow ends matching page-owned capture in that profile
  and origin; private extension worlds are outside page capture revocation.
  Test runs shorten
  the minute with `CATAMORPHIC_E2E_TAB_SLEEP_MINUTE_MS`
  (`e2e/browser-sleep.e2e.ts`).

To compare page loads, serve a page with many subresources from a local
server with fixed latency and load it in a plain Electron window with and
without the change, cold (a new partition) and warm, while blocking the
main thread on a schedule. Internet sites vary too much between runs.

## Sidebar motion over heavy content

A sidebar that animates its width changes the content area's size on every
frame. A web page renders in its own process and the embedder waits for it
on each resize; a terminal refits and Monaco relayouts. With a GitHub tab
showing, a width-animated Cmd+B toggle ran 4–7 frames of 40–55 ms (a
terminal: 6 of 53–67 ms) while the renderer's main thread was nearly idle.

Sidebars therefore move first and the content settles after them
(`lib/sidebar-motion.ts`, ADR 0200). The panel slides with a transform
over the content when opening and away from it when closing (closing from
open, 100 ms after its items start to leave, `lib/sidebar-leave.ts`); the
compositor runs it without layout. Once it is still, the content takes or
gives back the space in a view transition (`lib/sidebar-transition.ts`):
the real content lays out once behind a GPU snapshot of its old layout,
which fades away on top of it. With the header in the sidebar the content
never waits: closing, it lays out at full width under the still panel on
the toggle; opening, it rides the panel's edge by a translate and lays out
once at rest, where it already is (ADR 0200, amended 2026-12-12). A page cannot resize without the window
waiting for it to repaint (40–300 ms by page), so that wait falls in the
short hold between the slide and the fade, while nothing moves. Do not animate the size of anything beside a
page, terminal, editor or app frame. The one remaining size animation is
the content frame's padding preview in Settings, which resizes a page shown
beside Settings for its 200 ms.

rAF gaps measure the renderer's main thread, not what reaches the screen:
a main-thread task during a compositor slide does not drop its frames.
Judge motion by `DrawFrame` intervals in a CDP trace (`cc` and
`disabled-by-default-devtools.timeline.frame` categories), and use rAF
gaps and `long-animation-frame` entries to find main-thread work. Long
frames with no script and no layout time are waiting on another process.
`Page.startScreencast` misses compositor-only motion; film with
`Page.captureScreenshot` and `Animation.setPlaybackRate`.

## Stranded selections

Surfaces that hide while staying mounted become inert: minimised chats,
closed palettes and modals, other projects' workspaces. Typing in a chat and
then minimising it left the document's caret in the inert composer. Inert
content holds no caret position, and Chromium recomputes the visible
selection before every frame that follows a DOM or style change
(`WidgetBase::UpdateSelectionBounds`, `FrameCaret::UpdateAppearance`), and
on focus changes (`WebViewImpl::SetPageFocus`). Each time,
`CanonicalPositionOf` searches through inert elements for a usable position,
checking each one's `content-visibility` ancestors on the way. The search
can run forwards or backwards; its cost grows with the content it crosses.

Measured 2026-10-15 on an Apple M3 Pro, macOS 26.5.2, in an installed
0.1.0-alpha.22 (Electron 45.0.0-beta.1, Chromium 156) with a real profile:
14,356 elements, four minimised chats of 235 to 3,025 elements. CDP moved a
synthetic pointer across the window every 16 ms for 4 seconds per row; a
`toplevel` trace counted the renderer's `ScheduledActionSendBeginMainFrame`
tasks and its main-thread task time. Only the caret changed between rows:

| Caret | Frames | Average frame | Main thread busy |
| --- | ---: | ---: | ---: |
| In an open chat's composer | 197 | 3 ms | 644 ms |
| In the 3,025-element minimised chat's composer | 37, all over 50 ms | 68 ms | 3,804 ms |
| Cleared | 192 | 3 ms | 598 ms |

In the same state, 22 seconds of hovering a markdown document ran at
3.8 frames a second: the drag handle's per-frame hit test forced layout, and
each layout paid a 116 to 161 ms walk. A fresh profile with a few
fake-agent chats showed no visible stall, so the walk appears to need the
long transcripts of real chats ahead of the caret.

Only the hit-test path emits `VisibleUnits::canonicalPosition`. Under
`UpdateSelectionBounds` the walk is untraced, so a stalled frame shows a long
`ProxyMain::BeginMainFrame` with almost no style, layout or script time,
which reads like waiting on another process. A native sample tells them
apart: Electron publishes breakpad symbols for each release
(`electron-v<version>-darwin-arm64-symbols.zip`); run `sample` on the
renderer and resolve `Electron Framework` offsets against the `.sym` file's
`FUNC` records.

`lib/inert-selection.ts` releases a selection lying within one region that
turns inert, or that anything places in a region already inert; one only
reaching in is left alone. What it released returns without moving focus,
in its direction. A highlight outside any editor returns with its
container, or the ancestor whose inertness held it, if nothing else is
selected by then. A caret or highlight in an editor returns only when that editor
itself takes focus, as a restored chat focuses its composer, so typing
continues where the person left off: a selection set in an editable element
focuses it (in a focused window), so returning one with its container
would take focus, and the next key would replace a highlight. Unlike
before the guard, a document's highlight does not survive a project switch.
A press inside places its own caret instead.
`lib/inert-selection.test.ts` covers these rules; the chat-state suite's
minimised-draft test covers the chat, and `app.e2e.ts`'s "Cmd+W closes the
tab behind the floating chat when the tab has focus" fails if a caret
returns before its editor has focus.

The guard finds the nearest inert ancestor holding **both** endpoints. A
folded region can hold only the anchor while the hidden workspace around
it holds the whole selection. Stopping at the anchor's nearest inert
element missed that geometry, leaving Chromium to resolve the selection
on subsequent frames. The Electron `inert-selection.e2e.ts` regression
places the selection after the inert attributes settle, then checks release
and restoration of the original endpoints in both directions.

Measured 2026-10-28 in a standalone headless Chrome 156 fixture, with two
6,000-paragraph hidden regions and a small transform changing each frame:
the nested-inert case consumed 1,223 ms of renderer task time during a
1.2-second sample before the guard fix, and 13 ms after it. Script and
style work were each below 3 ms; layout time was zero. This isolates the
native selection cost. It does not measure end-to-end Work interaction
latency or establish the exact selection in a live window.

Plain carets are also discarded when their observed text disappears (ADR
0288, approved by Tabaza). The guard retains the raw node to establish that
it was removed or emptied, plus a cloned live range following the browser's
boundary adjustments. Cleanup requires the current collapsed, non-editor
selection to match that adjusted position exactly. Moving content, typing
in an editor, selecting elsewhere, and splitting or normalizing surviving
text keep their existing selection behavior. The next Shift-click after
discarded plain content starts a fresh selection.

In the same headless fixture, an observed caret whose paragraph was removed
consumed 1,222 ms of task time before cleanup and 12 ms after; emptying its
text node took 1,226 ms before and 16 ms after. The original selectionchange
settled before the mutation in both cases. These are controlled native-work
measurements, not a claim that every intermittent Work stall is resolved.
An unobserved caret created and removed in one JavaScript task, an arbitrary
parent boundary, and highlights spanning separate hidden regions remain
outside this provenance-based correction. The observer performs no layout
reads and does not scan removed subtrees. Native regressions cover cleanup,
continued editor input, moves, new selections, and split/merge boundaries.

A caret left in a tab hidden with `display: none` (inactive tabs) has no
measurable cost. Measured 2026-10-16 in a test copy at 13,372 elements,
with the caret at the end of a 1,500-paragraph document in a hidden tab
while a chat streamed in front and the pointer moved: 299 frames in 4 s at
2.6 ms average (worst 9.6 ms), against 301 at 2.8 ms with the caret
cleared. Hidden tabs stay out of the guard.

## Tab switches and closes

### Local changes stay local, 2026-10-23

Opening and dismissing a chat in an installed alpha.27 with long retained
transcripts triggered style passes over 32,000 to 50,000 elements. Individual
passes took 50 to 160 ms. The expensive geometry and focus calls were paying
for that style work, rather than spending that time in their own scripts.

Chromium's invalidation trace identified two broad selectors: Tailwind's
`group-has-[:focus-visible]` output put a descendant wildcard inside `:is`,
invalidating the document after unrelated insertions and inline style changes;
the corner-control rule's `:root:has` searched across every retained chat.
The time and webhook copy button now use row-scoped selectors. The visible
project publishes the corner toggle's clearance on the existing workspace
frame, so chat controls do not need a document-wide lookup.

In a reversible live-window comparison at about 39,000 elements, eight
identical local insertions each took 88 to 124 ms before, 3 to 8 ms with the
scoped rules, and 84 to 98 ms again after restoring the original rules.
This measures the forced style pass, not total interaction latency. The
native `style-invalidation.e2e.ts` regression adds 12,000 transcript rows and
checks the trace's element counts for insertions in the workspace, dock and
document, avoiding timing thresholds. Keyboard timestamp reveal remains
covered by `chat-motion.e2e.ts`.

The tab's corner controls have their own `data-chat-controls` attribute and a
direct header path. A descendant `data-testid` selector made switching a long
chat between floating and tab poses reconsider thousands of tool-result nodes.
The same regression now toggles that pose as well as inserting local content;
the released selector visited 12,013 elements in the test's style pass.

A tab switch shows the new tab in the frame after the press, a chat as a
page: a chat tab behind another keeps its tab pose and is hidden at once
(`visibility: hidden`, no transition), so
bringing it forward changes nothing about its box. Tab chats carry no dock-in
animation, including an initial opening interrupted by a fast switch. A dock
entrance belongs to a floating arrival; a tab-to-floating morph stays visible.
Inactive tab chats preserve descendant layout; only minimized chats skip their
subtrees with `content-visibility: hidden`. Returning a large retained transcript
otherwise resumes style, layout and observers before it can paint. The host passes
visibility explicitly so hidden timers stay paused without relying on a resize.
It used to take the minimised pose while behind, so every switch to or
from a chat played the floating chat's open or close (a 250 ms fade and
scale) and resized its transcript every frame; the scroller's resize
observer and scroll listeners then forced a layout of the whole
transcript on each of them. The composer's clearance for the bubble strip
and a split pane's geometry jump, rather than ease, for the two frames
after a chat comes forward.

Measured 2026-10-21 in the dev app with five chats of a long fake
answer and three web pages (a 30 fps screencast; frames in which the
content area changed):

| Switch | Before | After |
| --- | ---: | ---: |
| A page to a chat | 10 frames | 2 |
| A chat to a page | 8 frames | 1 |
| A page to a page | 1 frame | 1 |

Closing a tab whose pages nobody pressed, typed or keyed in closes at
once. The page's preload reports its first press, key or typing in each
frame it runs in (`catamorphic:page-activated`; Escape and a modifier
alone do not count), and main the first press it sees reach the page
(`input-event`), for frames that run no preload. Without either there is
nothing a `beforeunload` could hold, so the tab does not wait on the page
and the main process to say so. Measured on a heavy GitHub page, the ask
took up to its 400 ms limit before the next tab came forward.

## Minimised chats

A minimised chat stays mounted at opacity 0
so its draft, scroll and queued sends survive, and it went on paying
style, layout and paint for its whole transcript on every frame. Hidden,
it now carries `content-visibility: hidden` (`chat-dock.tsx`): Chromium
skips its subtree while keeping its rendering state. The value changes as
a discrete step of the panel's transition (`transition-behavior:
allow-discrete`), after the fade, so a chat leaving by its fade (Cmd+M,
another chat opening) stays drawn until it is gone; skipped at
once, it showed as an empty card for its first frames. Only that state
transitions the value, so a chat coming back is drawn at once, in time for
its composer to take focus. Its height is explicit, so nothing about its
box changes.

Measured 2026-10-16 in a test copy with three minimised chats of 2,337
elements each while a fourth streamed in front, 4 seconds per row:

| Minimised chats | Layout objects per layout | Layout time | Main thread busy |
| --- | ---: | ---: | ---: |
| Skipped (`content-visibility: hidden`) | 2,570 | 101 ms | 869 ms |
| Forced back to visible | 6,393 | 131 ms | 1,015 ms |

A chat scrolled up into its history came back at the same scroll position
(3,120 px of 9,361), and one following its latest message came back at its
end. A chat that streamed while minimised lays out what arrived in its
first restored frame, which reviewers measured as one longer frame (about
50 to 150 ms in noisy runs) rather than that work spread over the turn.
Its rows' entrance animations, which do not run while it is skipped,
start then too. Fake-agent transcripts are small; a person's real
minimised chats held about 12,000 of their window's 14,356 elements.

## Markdown drag handle

The handle (Tiptap's drag-handle extension) found the block under the
pointer with a hit test and a caret lookup (`posAtCoords`:
`elementFromPoint` and `caretPositionFromPoint`) on every frame the
pointer moved, each forcing layout, and glided between blocks on a
`top`/`left` transition, which needs layout on every frame too. Under a
busy main thread the glide skipped frames and the handle lagged.

`handle-hover.ts` takes pointer moves that stay on the block the handle
already points at, before the extension sees them, so its lookup runs once
per block. A move stays on the block when its target, which the browser
has already found, lies in the block's element, so it holds however the
block has moved (an image above it loading, the properties box growing)
and reads no layout. Moves between or beside blocks still look up, and an
edit or the handle hiding lets go. Blocks holding other drag targets
(lists, items with nested lists) and tables are never held. The extension
still places the handle box; the grip inside it glides from the box's old
place on a `transform` animation (`installHandleMotion`), which runs on
the compositor. Shown again after hiding, it appears where it lands: the
extension makes the box visible before placing it, and that placement is
not a move. The table row grip is placed and glides by `transform` the
same way.

Measured 2026-10-16 in a test copy, with screencast frames for the glide
and an injected main-thread load of 30 ms tasks every 40 ms:

| | Before | After |
| --- | ---: | ---: |
| Lookups over 60 pointer moves inside one paragraph | 60 | 1 |
| Lookups over 48 moves crossing 12 blocks | 48 | 12 |
| Lookups over 60 moves inside a paragraph, the handle already on it, while a chat streams beside it | 60 | 0 |
| Handle glide frames under load (smooth steps / one-frame jumps) | 56 / 17 | 132 / 3 |
| Handle glide frames idle | 133 / 3 | 134 / 3 |

"Before" is `main` at 124f357b; the idle and loaded glide rows are from
the same harness on the parent of #253 the day before. A lookup counts
`caretPositionFromPoint` calls, one per lookup. `markdown.e2e.ts` pins no
lookup inside a block and a transform glide; `handle-hover.test.ts` pins
which moves are held.

## Development timing retention

React 19.2.8 emits User Timing measures with copied component prop details in
development. Chromium retains these under `Performance → blink::UserTiming`
until they are cleared, even without an open DevTools window. Background query
updates therefore grow the buffer throughout a long development session.
`renderer/lib/dev-performance.ts` observes delivered measures and clears names
belonging to React's Components/Scheduler tracks. It leaves application marks
and unrelated measurements alone, disconnects on HMR disposal, and is eliminated
from production builds. DevTools recordings still receive the timing events.
Recheck the track metadata and retention behavior when updating React.

Manual diagnosis on 2026-09-13 used the existing company-brain CSM profile,
Electron 43.3.0, React 19.2.8, and a single dev instance. App navigation was done
through native computer use; read-only heap profiling measured retention after
forced garbage collection. No automated application test suites were run, per
the user's manual-testing requirement.

| Snapshot (UTC) | Retained React timing measures | Renderer JS heap |
| --- | ---: | ---: |
| Before, 06:47:08 | 10,056 | 83.7 MB |
| Before, 06:48:12 | 16,797 | 84.7 MB |
| Before, 06:49:45 | 18,130 | 84.8 MB |
| After, 06:51:20 | 0 | 83.7 MB |
| After, 06:54:13 | 0 | 87.8 MB |
| After, 06:57:08 | 0 | 87.1 MB |

The after sequence included playbook and Settings navigation and performance
recording. Its final two samples had 1,601 DOM nodes, with listeners returning
from 389 to 387. A separate 25-second timing trace during manual navigation
captured 517 React profiling events with cleanup enabled. Heap bytes exclude
native allocations and other processes; these are not macOS per-app totals.
This confirms the retention fix over minutes, not an overnight soak or a full
explanation of the original system-wide memory exhaustion. DevTools snapshots
and trace processing themselves have substantial temporary memory costs.

The investigation also found that Turbo gives package tasks separate process
groups. The dev runner previously waited only for Turbo's own group and could
leave a paused Electron orphaned after stopping. `scripts/dev-runtime.ts` now
captures descendant groups before signaling, waits for all captured groups,
and escalates surviving groups after the grace period. It does not find targets
by executable name or worktree path. A fresh manual dev launch with its Electron
main process stopped via SIGSTOP was interrupted through the launcher; Electron,
helpers, and the instance lock were all gone afterwards. Diagnostic instances
were shut down after verification.

Separate follow-up: CSM app-catalog polling currently repeats a handled 403
every five seconds even when no app source is available to that member. This
produces unnecessary requests and console noise. It was observed during the
audit but is not evidence of the timing-retention fix failing.

## Palette search

The palette prepares searchable labels and keywords when its source arrays change.
Settings metadata comes from `shared/settings-catalog.ts`; typing never reads
configuration files or calls a settings API. Normal search includes settings, and
`settings` + Space or Tab selects a settings-only index. Scores combine a literal
match tier (label, then keywords, then detail), a category prior, frecency and
learned picks (ADR 0186); the fuzzy scorer joins only when nothing matches
literally, or for a row picked earlier for the query. Ranking signals load
once per opening and per new query session, never per keystroke. Render at most
80 results. Queries longer than 256 characters or
containing a newline bypass fuzzy search and remain available to agent/web actions.

The fuzzy scorer's cursors and termination checks use normalized string lengths.
Repeated spaces can shorten a query, and Unicode lowercasing can lengthen it;
neither may turn an exhausted query into an empty-string search. Transpositions
require two remaining normalized characters. Regression coverage includes both
forms of length change and the real palette's repeated-space search.

Search remains linear in catalog size, plus sorting matches. A local Bun probe on
2026-09-09 measured 75 settings at 0.05 ms p95, and a synthetic 10,000-resource
index at 15.4 ms p95 across literal, abbreviated and missing queries (30 samples).
These are search-function timings, not Electron keystroke-to-paint latency or a
portable performance guarantee. Native tests cover the actual typing/navigation
flow. If real workspaces grow beyond this budget, measure their query distribution
before adding a worker or a more complex index.

`renderer/palette/rank.test.ts` covers bounded large-index results and long
input. Preserve the prepared-index boundary and result cap when adding providers.

## Changes subscriptions

[ADR 0149](../../../docs/decisions/0149-observed-git-overviews.md) replaces
15-second polling of the project's changes with scoped main-process
subscriptions; the `work:git` source (ADR 0234) reads through them.
Native filesystem events invalidate Git snapshots; Git remains authoritative.
Notifications coalesce for 200 ms with a 1-second maximum wait. A two-minute
reconciliation repairs missed events and replaced directories. Hidden windows
and collapsed sections release their subscription; returning refreshes immediately.
Identical consumers share watches, snapshots and in-flight reads. Committed diffs
are cached by HEAD and base commit IDs for the subscription's lifetime.

### Before/after measurement, 2026-09-18

Measured on an Apple M3 Pro, macOS 26.5.2, against main
`3485e4d86f369f1808ede1fff1968578532304f1`. The synthetic repository contained
21,001 tracked files and 10,000 ignored files, with one selected checkout. Both
implementations used the same fixture and Git subprocess backend. Initial warm
status reads took 130 to 164 ms. These are backend measurements, not complete
Electron process-tree CPU or keystroke-to-paint timings.

| Measurement | 15-second polling | Observed snapshots |
| --- | ---: | ---: |
| Status scans during 60 seconds of idle, after initialization | 3 | 0 |
| Process and child CPU over startup, idle and one edit | 1.70 s | 0.98 s |
| Edit 1 second after initial snapshot | 14,348 ms | 439 ms |
| Edit 7.5 seconds after initial snapshot | 7,818 ms | 556 ms |
| Edit 14 seconds after initial snapshot | 1,194 ms | 495 ms |

The CPU samples include startup and the final edit, so they do not establish an
app-wide percentage improvement. The short idle window ends before the new
two-minute reconciliation. Native watcher overhead and resource limits depend
on the OS and repository size; on macOS and Windows ignored output
notifications are filtered after delivery, not excluded from the OS watch (see
the Linux section below). This is not an overnight soak.

Reproduce with `bun apps/desktop/scripts/git-overview-benchmark.mjs <fixture>
<poll|watch> [idle-seconds] [edit-delay-ms]`. The script requires a disposable
Git fixture and refuses one containing its reserved probe file. It creates only
that file, then removes it. Run each mode on the same clean synthetic repository;
use `/usr/bin/time -l` on macOS for process-plus-child CPU. `poll` isolates the old
15-second schedule using the current reader; for a historical whole-backend
comparison, set `GIT_OVERVIEW_BASELINE` to an extracted pre-change `git-view.ts`
module whose package imports resolve in the worktree. The numbers above used
the historical reader.

### Linux watch budget and sustained writes, 2026-09-22

Measured on the rebased branch (main `ab14403f`), same M3 Pro. The synthetic
fixture was rebuilt to the same shape (21,002 tracked, 10,000 ignored); the
table above reproduced within noise (idle scans 0; edit latency 467 / 499 /
545 ms against 14,769 / 8,311 / 1,767 ms polling; process-plus-child CPU
0.85 s against 2.0 s).

Linux, in the `node:24.13.0-bookworm-slim` image with this monorepo mounted
(27,675 directories, 209 holding tracked files):

| Watch strategy | inotify watches | Setup |
| --- | ---: | ---: |
| Node recursive `fs.watch` on the checkout | 282,264 | 34.9 s |
| Walked watch over non-ignored directories | 209 | 32 ms |

The image's `max_user_watches` was 1,048,576; older distributions default to
8,192, where the recursive strategy fails outright and the monitor would fall
back to two-minute reconciliation. The walked strategy is used on Linux only.

Sustained writes, an atomic save every 250 ms for 30 s (120 saves) with the
subscription live:

| | Scans | Scans per minute |
| --- | ---: | ---: |
| Debounce only | 119 | 238 |
| Debounce plus post-scan cooldown | 40 | 80 |
| 15-second polling, for reference | 2 | 4 |

Each scan of this fixture takes about 150 ms, so the cooldown holds scanning
near a fifth of wall time while an agent edits continuously, and only while a
section listing `work:git` is visible. Idle and single-edit behaviour is unchanged.

Tests cover external atomic saves, index changes, renames, deletes, commits,
linked checkouts and shared refs, ignored output with tracked exceptions, burst
coalescing, shared ownership, teardown races and fallback recovery.

## Long live turns and hidden palette layout, 2026-10-24

The installed alpha.28 window became sluggish while typing and changing lurk
state in a long turn. A 20.5 s renderer trace counted roughly 179,000 DOM nodes,
with individual style passes at 266–280 ms and layouts at 536–568 ms. A closed
palette's `offsetHeight` read forced pending document layout. Lurk transitions
also removed and restored over 60,000 layout objects; rows of a live turn had
been excluded from the containment used by completed turns.

Earlier conversation rows now use the existing `content-visibility: auto` and
remembered intrinsic size even while their turn runs. Current work, rows entering
and folding notes keep layout until their motion completes. This preserves focus
rings, anchoring and the existing transitions while allowing earlier work in an
ongoing turn to skip layout.
A closed palette skips sizing and list-motion reads, and measures afresh when
opened. In a temporary live-window containment experiment, a comparable 20.1 s
sample used 2.4 ms of layout instead of 1.75 s. The samples were passive and their
workloads differ; this is diagnostic evidence, not a latency guarantee. Native
motion, navigation and a long-row workload verify behavior in isolation.

The palette host also preserves its context identity while its data is unchanged.
Navigation, command and picker callbacks read the latest app state through the
existing ref, so replacing their closures does not rebuild rows and search
indexes. The profile's filtered project list keeps its identity between catalog
changes. The memoized overlay retains its mounted content and the same exit and
reopen motion; changed context still reaches it immediately. Provider regression
checks cover unchanged renders, fresh command closures, changed command context,
and optional capabilities. Those counts establish removed work, not a percentage
improvement in native interaction latency.

A matched native development capture on 2026-11-09 isolated the palette context
and memoization changes. It toggled the sidebar eight times over each 15 s window,
with the same 1,438 DOM elements. Inclusive sampled
JavaScript time in `CommandPalette` was 67.7 ms before, not sampled with the
change, and 69.4 ms after reversing it. Its nested `createPaletteIndex` work was
25.7 ms, not sampled, and 27.5 ms respectively. The reversal supports attribution
of the removed work. Development instrumentation, screencast capture and other
host activity make this unsuitable for a precise production latency or animation
improvement claim. Native keyboard and pointer checks also cover interrupted
palette closing, explicit mode entry, New Tab focus, live themes, narrow layouts
and reduced motion.

Navigation also retains its destination through transcript resizes. The scroll
library treats a shrinking row near the end as permission to follow again;
an active message glide overrides that until its destination settles. Its
resize observer disconnects on arrival or interruption and does no idle work.

A matched isolated native comparison used the same 16,160 output elements, two
lurk/expand cycles and typed draft. The longest frame interval was 183.4 ms with
the published renderer files and 16.8 ms with the corrected files. Input-to-next-
frame samples stayed below 24 ms in both quiet typing runs; the comparison does
not establish a quiet-typing speedup. Captures used software compositing while
other checks ran, and neither app reported a renderer error.

## Folded history retains data, not rendered payloads, 2026-11-01

The installed alpha.32 windows held roughly 81,000 and 93,000 DOM elements,
including thousands of hidden tool payloads and SVGs. One retained Reviewer chat
accounted for about 54,000 elements in each window. Native process footprints
were around 2 GiB per renderer. These observations establish a large retained
rendering workload; they do not establish an overnight leak or explain every
reported stall. Main and GPU samples were mostly waiting, and the available
recordings did not isolate a single blocking JavaScript function.

`TurnSteps` now mounts folded rows and expanded payloads only while visible or
closing. Disclosure choices remain in React state; transcript data remains in the
session cache. Closed Markdown is not parsed. `chat-retention.e2e.ts` exercises a
500-command transcript, verifies that resting history contains no step or detail
DOM, and measures the real grid-height close before releasing it. Shared DOM
tests cover 1,000 folded rows, late transitions and preserved detail choices.
A matched isolated Electron fixture retained 6,646 elements before and 149 after
folding the same 500-command history (500 step/payload nodes before, none after).
This is a DOM-count comparison, not an interaction-latency or memory benchmark.

This bounds the cost of folded history without changing retained chat identity,
scroll state or the event stream. An expanded log still renders its headers;
this change does not virtualize visible history.

The separate installed runner interruption investigation found a shutdown race
already fixed in main by `1486c717`: the old in-process runner could disappear
before its Codex child released the native conversation writer. Current shutdown
waits for that child before the same thread resumes. The original lease loss
remains unexplained by these samples. The writer-conflict message now describes
the busy conversation without asserting another Codex window is open and keeps
the provider's original error visible.

## Isolated follow-up after process cleanup (2026-11-01)

Two abandoned test runners each consumed about one core, alongside four
abandoned development groups. After stopping only those verified groups, a
120-second cumulative CPU recording of the installed app measured 8.7% of one
core in main, 20.4% in the busy renderer, 5.7% in the other renderer, and 1.9%
in GPU. Fresh native stacks showed rendering/animation work as well as JSON and
GC work. They did not establish a single remaining cause or an overnight leak.

A separate Linux Electron copy used a fixed synthetic 3,100-item, 10,973,257-byte
session. No provider calls or private transcript content were used. Existing
session-query observers and ordinary app animations were changed temporarily,
then restored. The payload, sequence and query success state stayed fixed.
Snapshots came from a loopback HTTP fixture; sending their bodies through CDP
would distort main-process serialization measurements.

One controlled set of A/B/A windows (20 seconds for polling, 15 seconds for
retention) measured:

| Variable | A | B | Restored A |
| --- | ---: | ---: | ---: |
| Hidden snapshot requests | 13 | 0 | 11 |
| Hidden renderer CPU, % of one core | 38.5 | 20.5 | 60.6 |
| Hidden renderer task time, seconds | 3.98 | 2.51 | 6.30 |
| Expanded / folded DOM elements | 38,342 | 1,165 | 38,342 |
| Expanded / folded renderer CPU, % of one core | 20.9 | 5.2 | 11.2 |

The retention comparison kept two animations running and made no snapshot
requests. A separate animation comparison paused those two loops: GPU CPU was
14.8% / 0.5% / 11.4%. They were normal Working/status spinners, not SVG SMIL.
This software-rendered Linux cost does not predict the installed macOS GPU cost.

A second run with a successfully loaded HTML browser fixture confirmed zero
snapshot requests during the polling intervention and restored reads afterward.
CPU sums the Electron renderer processes; task time is the main page's CDP
metric. The debugging launch disables backgrounding, and Xvfb uses software
rendering. CPU and long-task counts varied under concurrent checks, so these measurements
show mechanisms and ranges, not a precise speedup. In that run, mounting the
3,098 expanded step rows took 1,068, 389 and 616 ms to the second animation frame,
with main-thread long tasks of 1,020, 350 and 570 ms. These are synthetic stress
measurements, not a before/after interaction benchmark or live-window timings.

The next interaction target is bounded mounting of expanded step headers while
preserving disclosure choices, scroll anchoring and the existing reveal motion.
The next background target is incremental session-log refresh after the cached
sequence, instead of parsing and reconstructing an unchanged full snapshot every
1.5 seconds. Full snapshots remain useful for initial load and resynchronization.
The expanded-header follow-up is recorded below. Incremental background refresh
landed on 2026-11-19 ("What is out of sight" below, ADR 0338). Animation removal
is not justified by the native evidence.


## Bounded expanded step headers (2026-11-01)

Long expanded lists now mount headers near the reading point in the conversation's
existing scroller, leaving measured space for distant closed ranges (ADR 0299).
Opened details and rows involved in focus, selection or a pointer press remain
mounted. Their keyed nodes, inner scroll positions and disclosure motion survive
scrolling. Native Tab and Shift+Tab materialize the adjacent logical control.

A matched Linux Electron fixture held 3,098 completed command steps fixed. Three
opening cycles, timed from the toggle to the second animation frame, measured:

| Measurement | Before | Windowed |
| --- | ---: | ---: |
| Mounted headers at opening | 3,098 | 102 |
| Chat DOM elements at opening | 37,326 | 1,377 |
| Toggle to second animation frame, ms | 692 to 1,123 | 18 to 25 |
| Observed opening long tasks, ms | 648 to 1,078 | none |
| Mounted headers after scrolling into the middle | 3,098 | 195 |
| Chat DOM elements in the middle | 37,326 | 2,496 |

The bound follows viewport size plus overscan and deliberately retained interaction
or opened details. The fixture uses public synthetic output, a loopback snapshot
response, a private Xvfb display and software rendering. Other isolated test jobs
were running on the same host; these three-cycle timings demonstrate the removed
mount workload, not a precise speedup or installed macOS latency guarantee.

Native Electron checks cover distant scrolling, retained selected output and inner
scroll positions, both keyboard directions across a skipped range, narrow light
layouts, reduced motion, list collapse, provider errors and existing chat motion.
The before/after media retains the existing disclosure timing and appearance.
Raw native-wheel frames exposed cutoffs when 1,200-pixel input exceeded the first
800-pixel buffer. Keeping at least 1,600 pixels or two viewports on each side
removes those cutoffs in the matched capture. Both the unchanged baseline and
the final window still show occasional fully blank compositor frames under
software rendering and storage pressure. These captures do not establish a
macOS fling latency or a guarantee for jumps beyond a finite mounted buffer.

## Module confinement overhead

`apps/desktop/scripts/module-sandbox-bench.ts` compares a fresh Bun worker with
the production confined launch on macOS and Linux. It alternates baseline and
confined order, discards two warmup pairs, and records 30 pairs with and without
network access. Fixtures contain no project secrets or external traffic.

Each worker performs an integer loop, 1,000 cached 4 KiB read/write pairs,
100 sequential local HTTP requests when networked, and one second idle.
Startup ends at its ready handshake. CPU includes the worker and Linux wrappers
and relays; parent proxy/fixture CPU and live JS heap are reported separately.
Linux CPU comes from the live process tree and reaped-child ticks because
Bubblewrap does not propagate descendant usage to GNU time. macOS uses
`/usr/bin/time` user plus system time.

RSS is the largest summed process-tree snapshot at ready or after work, not a
continuous peak or unique physical memory. Shared pages can be counted more
than once. These synthetic measurements do not establish whole-app latency,
internet/TLS performance or a CPU/memory quota. A loaded module is reused;
unsubscribed workers retire after the existing idle timeout.

The dedicated macOS (`macos.yml`, ADR 0392) and Linux module-confinement CI jobs
retain raw JSON artifacts. The resource comparison for this change is in
[PR #332](https://github.com/opencx-labs/catamorphic/pull/332). To reproduce on a
supported host, after installing the worktree dependencies:

```sh
bun build apps/desktop/scripts/module-sandbox-bench.ts --target=node --external @anthropic-ai/sandbox-runtime --outfile apps/desktop/out/module-bench.mjs
module_bench_node=$(bun -e 'import {repositoryNodePath} from "./scripts/tool-runtime.ts"; console.log(repositoryNodePath({rootPath:process.cwd()}))')
"$module_bench_node" --expose-gc apps/desktop/out/module-bench.mjs > /tmp/module-bench.json
```

## Sidebar work in retained projects

Project workspaces stay mounted when another project is selected. Their sidebar
lists use project visibility as well as the sidebar's own visibility to acquire
subscriptions. Empty-list observation follows the same rule. Returning to a
project refreshes its existing collection without replacing its retained view.
Document navigation releases source leases at both start and commit: outgoing
document code can still subscribe during unload after start-time cleanup. A
pending lookup from that document cannot attach after commit. In-page navigation
keeps the current document's subscriptions.

A fixture reproduced the previous gap: after switching projects, the inactive
project's source still received a named file-watch event in the same worker.
The regression covers release, fresh rows on return, retained DOM identity, and
an empty list becoming available again. This establishes avoidable background
source work; it does not attribute a measured percentage of whole-app CPU to it.

## Sending in large folders and long-used profiles (2026-11-14)

A profile used daily for months beachballed on sending a message. The
embedded server runs on the main process, so its work on a send competes with
the window. Measured on an isolated production build with the fake agent and
a 141,402-file plain folder (six nested repositories, `node_modules`, a
`.venv`), plus replays against a copy of the affected profile's database:

| On a new chat | Before | After |
| --- | ---: | ---: |
| Walks of the whole project folder | 15 concurrent | 0 |
| Walks of a `.work/` folder | 0 | about a dozen, each immediate |
| Database queries | 322 | 226 |

Sending to an existing chat went from one whole-tree walk and 155 queries to
none and 137. Each whole-tree walk of the fixture took 1.1 to 1.6 s while 15
ran together. The causes and their fixes:

- A folder without Git listed a prefix by walking the whole tree and
  filtering. `NativeProjectRepo.listFiles` now walks only the folder the
  prefix names, applying the ignore rules, ignored and private folders,
  nested repositories and links on the way down exactly as the whole walk
  would. A listing never shares a walk that started before it asked; those
  arriving during a walk share the single next one. The workflow source scan
  lists only the folder its globs start in,
  and the apps list only the apps folder.
- Every window, open chat, palette and inspector listed the project's agents
  on its own beat; a new chat set several off at once. The main-process
  handler coalesces them the same way.
- `ProjectRootsStore.get` queried the table on every call (94 times for one
  new chat) although the store keeps a complete in-memory mirror.

The same profile's database held 1.97 GB of dead row versions in three
tables (ADR 0319). With the compactor, the first launch reclaims them in
1.3 s and later passes take 3 ms; the chat-list scan drops from 40 to 196 ms
to 3 to 5 ms. The renderer also stops rewriting an unchanged workspace
snapshot: it wrote the table whenever the workspace object changed, even
when nothing that survives a restart had.

What this does not settle: with the fixes, a new chat still blocked the main
process for up to 154 ms in this fixture, and the affected profile's 3.6 GB
main process and the multi-second freezes were not reproduced in isolation.
A replay of a send's queries against that database cost 130 to 170 ms with or
without compaction, because those queries are indexed. The freeze itself
needs a recording from the affected machine.

## What is out of sight (2026-11-19)

ADR 0338 records the decision. A profile with three windows, 138 tabs (127
asleep) and five open chats lagged and froze on tab and chat switches.

**The installed app, sampled from outside.** A packaged Work refuses a
debugging port, so two probes ran beside the installed alpha.39 without
touching it. One read each process's per-thread CPU time every 100 ms
(`proc_pidinfo`) and reported stretches where a main thread was busy for
85% or more of consecutive samples. The other timed an unrouted GET to the
embedded server every 20 ms: its latency is the main process's event-loop
delay. Over 30-second windows while agents worked (one chat streaming,
six subagents and two chats in another project running):

| Thread | Busy | Fully busy stretches |
| --- | ---: | --- |
| Front window's main thread | 9 to 15% | 3 to 6, of 200 to 414 ms |
| A covered window's main thread | 19 to 27% | 1 to 3, of 205 to 345 ms |
| Main process's main thread | 11 to 23% | none over 114 ms |

The two windows stalled at the same instants. With those agents finished
the same probes read 1 to 5%, 1 to 2% and 3 to 4%. Server reads on that
profile's database (6.6 GB) took 5 ms for a page of 20 chats, 117 ms for
one chat's 3 MB snapshot (57 ms read again at once) and 11 to 76 ms for
snapshots under 1 MB. Of a snapshot's
bytes, 82% were tool results and command output. Validating and
serialising that response takes about 5 ms (Bun, same machine): the time
is the database's. The profile's 3.7 MB history file takes 8 ms to write.

**What changed.** A sleeping tab mounts nothing; the dock mounts a chat
only in a window that can show it; a chat without a stream reads the
events it missed (`events/missed`) where it read its whole snapshot; a
covered window drops chat-list hints and reads once when shown; a page
report that changes nothing no longer renders the window.

**Isolated before and after.** The Linux test desktop (Docker on an Apple
M3 Pro, software compositing), `277ac13a` against this change, one run
each, garbage collected before each reading. Tab switches are 20 presses
between two internal pages, 250 ms apart; times are CDP
`Performance.getMetrics` deltas per press.

| 128 sleeping page tabs | Before | After |
| --- | ---: | ---: |
| Script per switch | 42.5 ms | 30.3 ms |
| Main-thread task time per switch | 124 ms | 110 ms |
| DOM nodes in the window | 15,446 | 11,269 |
| Event listeners | 1,972 | 1,125 |
| JS heap | 46.6 MB | 37.5 MB |

| A 1,000-item chat working behind another tab, 16 s | Before | After |
| --- | ---: | ---: |
| Whole-snapshot reads | 10 | 0 |
| Missed-event reads | 0 | 11 |
| Main process stalls of 20 ms or more | 9 (223 ms) | 1 (42 ms) |
| Window script per second | 9.2 ms | 6.0 ms |

Task and style times moved by up to a third between identical runs (the
unchanged no-tabs case read 49 and 66 ms), so only the counts and the
script time are evidence. Switches among chats did not change and were not
a target. Other windows' chats and covered windows were not measured in
isolation; their cost is removed by construction.

**What this leaves.** In the same benchmark a switch to a chat tab took 23
React commits and a switch between chats 10; the tab strip still holds
about 45 elements per tab; the window renders as one component per change
(`app.tsx`); a 3 MB snapshot is still read whole when a chat opens; and
every running turn writes about 80 statements a second on the main
process's thread. Those are the next targets.

To repeat the outside probes on any installed Work (macOS), run
`python3 apps/desktop/scripts/live-probe.py --seconds 300`: it prints each
stretch a main thread was fully busy, each event-loop stall of the main
process, and a summary every 30 seconds. It names the process, not the
function; a function needs a development build and a profile. The isolated
suite was temporary, as in "Idle work and live chats".

## The database's own thread (2026-11-19)

ADR 0339 records the decision. The embedded server runs on the main
process's thread, which also routes every window's input, and PGlite runs
each statement to its end on the thread that issued it.

**Where the main thread's time went.** The isolated test desktop, the
built app launched with `--inspect`, a CPU profile of the main process
over the inspector at 200 µs, self time grouped by where the function
lives. Nothing read the chat but the session feed.

| Main thread busy, ms per second | In process | Own thread |
| --- | ---: | ---: |
| A live turn (30 steps, a quiet step, a streamed answer; 20 s) | 153 | 60 |
| of which inside PGlite | 93 | 0 |
| Ten openings of a 1,000-item chat (2.3 s) | 177 | 92 |
| of which inside PGlite | 75 | 0 |
| Writing 1,000 command steps as fast as the fake agent emits them | 1,093 | 480 |
| Idle | 37 | 22 |

The turn took 20.4 s and 20.3 s: the hop between threads costs it nothing
measurable. What remains on the main thread during a turn is query
building (7 ms a second), response validation (8), Node's own stream and
process work (13), garbage collection (5) and native work the profiler
does not name (18). Those leave with the server (ADR 0339, step 2).

One run each, on one machine, under software compositing; the profiler
itself slows what it samples. The split between PGlite and the rest is the
evidence, not the absolute times. The same read on the long-used profile
that started this (117 ms for a 3 MB chat) was not repeated with the
thread: the installed app cannot be profiled.

The suite was temporary. To repeat it, launch the built app from an e2e
suite with `urls: ["--inspect=127.0.0.1:9229"]`, read
`http://127.0.0.1:9229/json/list` for the inspector's socket, and drive
`Profiler.start` and `Profiler.stop` around the fake agent's
`retained history fixture` and `perf turn` scenarios.


## The window renders what changed (2026-11-20)

ADR 0340 records the decision. "What is out of sight" left the window
rendering as one component per change, a switch to a chat taking 23
commits, and 45 elements per tab.

**Where a switch went.** The same isolated test desktop and workloads, with
a commit hook in place of React DevTools
(`window.__REACT_DEVTOOLS_GLOBAL_HOOK__`, added before the page loads): for
each commit it walks the fibers React worked on and counts the components
that rendered, and names the ones whose parent did not render (where the
commit started). On `fdc5d5bb7`, one click:

- between two pages: one commit that started in `App` and rendered 366
  components, 3,310 with 128 sleeping tabs (130 tab rows of some 23
  components each);
- between two chats: `App` three times and the dock three times, each dock
  render drawing every chat (about 420 components for three chats), plus
  the chats' own;
- from a page to a chat: the same, then about fifteen commits of the three
  chats' chip rails measuring themselves on every frame of a padding
  transition none of them was visible for.

`App`'s own body took about half a millisecond a render; what it made
render was the cost. Two of the dock's three renders were the main
process's broadcast of what the window had just published, and two of
`App`'s were a chat's stream saying "connecting", then "live".

**What changed.** Workspaces live in a store; the tab strip, the dock's
chats, the sidebars' sections, the dialogs and the screens kept behind
other tabs render for what they are given; a tab's menu is built as it
opens and a signal's marks when one first shows; the dock ignores the echo
of its own chats; a chat behind another tab takes its padding at once; a
sidebar section reads its rows again only for what its source lists from.

**Before and after.** Per click, 20 clicks 250 ms apart, garbage collected
before each reading; `fdc5d5bb7` against this change, two runs of each,
taken in turn (before, after, before, after) on the same machine while
other work ran on it. Counts were the same in both runs to within 1%.

| Per switch | Commits | | Components rendered | |
| --- | ---: | ---: | ---: | ---: |
| | Before | After | Before | After |
| Two pages, no other tabs | 3 | 2.5 | 383 | 339 |
| Two pages, 128 sleeping tabs | 3.5 | 3.1 | 3,828 | 852 |
| of which the commit `App` starts | | | 3,310 | 324 |
| Two pages, three long chats behind | 3 | 2.6 | 465 | 358 |
| Two chats | 10 | 7 | 2,895 | 1,049 |
| A page to a chat | 21.9 | 6.2 | 2,292 | 1,020 |

| Script per switch, ms (each run) | Before | After |
| --- | ---: | ---: |
| Two pages, no other tabs | 10.3, 7.0 | 6.0, 6.2 |
| Two pages, 128 sleeping tabs | 60.1, 60.5 | 17.8, 16.5 |
| Two pages, three long chats behind | 15.4, 13.2 | 8.4, 8.0 |
| Two chats | 65.9, 48.3 | 28.1, 28.4 |
| A page to a chat | 64.0, 52.2 | 38.8, 23.1 |

| The window with 128 sleeping tabs | Before | After |
| --- | ---: | ---: |
| Main-thread task time per switch | 196, 190 ms | 91, 80 ms |
| Elements in a tab | 45 | 18 |
| Elements in the window | 9,380 | 5,816 |
| DOM nodes | 10,838 | 7,142 |
| JS heap | 36 MB | 32 MB |

The 852 that remain with 128 tabs are mostly the History page under test
listing its own visits as it comes forward (712 and 300 in its own
commits), not the window. Times moved between identical runs by up to a
third (48 and 66 ms for the same build), and by more across the day: an
earlier run of the same baseline read 243 ms of script for the 128-tab
switch while other suites ran beside it. The counts and the paired script
times are the evidence. A chat working behind another tab did not change
(12 and 10 ms of script a second before, 12 and 14 after) and was not a
target.

**What this leaves.** A switch between two pages still renders about 325
components in `App`'s commit, some 250 of them the sidebars: a section is
given the surface in front as a prop, so each renders once per switch (it
no longer reads its source again), and a section that renders draws every
row. `App` still renders for every change, and twice for a chat coming
forward (its stream status is `App`'s state). A switch between chats still
takes seven commits: the two above, the dock's, and each chat's own for
its visibility and stream. The workspace is still saved whole 500 ms after
a switch, its focus fields with its tab list. Each is the next derivation
to move behind a selector (ADR 0340); none was safe to add to this change.

The suite was temporary. To repeat it, add the hook above with
`Page.addScriptToEvaluateOnNewDocument` before `app.reload()` in an e2e
suite, open pages with the `catamorphic:dock-navigate` event and chats
with the fake agent's `retained history fixture`, and read
`Performance.getMetrics` and the hook's counts around the clicks. The
permanent checks are counts, not times: `workspace-tabs.test.tsx` (a tab
coming forward draws two rows), `dock-host.test.tsx` (the dock draws the
chats a switch changed, none for its echo) and `source-section.test.tsx`
(a list is read again only for what it lists from).

## The server message boundary (2026-11-21)

[ADR 0341](../../../docs/decisions/0341-the-engines-boundary-one-interface-then-the-fork.md)
introduces a `MessageChannel` between the desktop shell and server. Both
ends still run in the main process. The paired runs alternated the
post-database-thread baseline (`fdc5d5bb7`) and the boundary branch in
the isolated Linux desktop, using the inspector method above.

| Scenario | Baseline main thread busy, ms/s | Boundary main thread busy, ms/s | Synchronous posting, total ms |
| --- | ---: | ---: | ---: |
| Idle, about 10 s | 18 to 90 | 17 to 18 | 0 |
| Live scripted turn, about 21 s | 63 to 116 | 91 to 104 | 1.11 to 1.38 |
| Ten reopenings of a 1,000-item chat, alternating with a short chat | 196 to 221 | 247 to 294 | 2.25 to 2.93 |

The chat reopenings took 4.2 s in all three baseline runs and 4.5 to
4.8 s with the boundary. The latter posted 124 to 126 messages. The
synchronous posting measurement covers the sender and copying during
`postMessage`. Receive-side processing and time waiting for delivery are
outside that measurement, and the whole-thread samples also include HTTP,
query building, and native Electron work. Synchronous posting accounts for
only a small part of the first timing difference.

The timing direction reversed in two pairs on the final code with the
posting instrumentation removed and the run order swapped for the second
pair. The baseline finished in 4.5 and 4.7 s with 299 and 333 ms/s of
main-thread CPU. The boundary finished in 4.1 and 4.4 s with 218 and
229 ms/s. The results vary across runs on a fixture profile with
software compositing. Repeat the comparison when the server moves to its
own process.

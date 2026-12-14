# Desktop App — Agent Instructions

The Work desktop app (Electron + React): the framework's reference
implementation and a daily-use product. Root `AGENTS.md` applies; this file
adds desktop-specific context and checks. Design system, interaction
principles, and the running design log live in `DESIGN.md` — read it before
UI work. Every interaction matters; this is a polished product, not a demo.

## What this app is

- A local-first workspace: projects are user-visible folders holding any
  kind of work (ADR 0043); browser tabs, terminals, editors, notes, chats,
  and apps are workspace tabs; the command palette (Cmd+P / Cmd+T) is the
  front door.
- A **dev shell** (ADR 0045): Claude Code runs at full fidelity (preset
  system prompt, CLAUDE.md/`.claude` settings sources), worktrees are
  discovered and diffable, Monaco diff tabs, changes and pull requests as
  sidebar sources (`work:git`, `work:prs`),
  ghostty/PTY terminals with OSC 133 shell integration.
- An embedder like any other: it boots the server in-process
  (`src/main/server/boot.ts`) on pglite + microsandbox + filesystem
  storage, and extends the host skill tier with desktop configuration guidance (ADR 0049).

Main-process map (`src/main/`): `server/` embeds core (boot, agent
registry, project agents ADR 0050, workspace tools, triggers, e2e fakes);
`engine/` is the only way the rest of the main process reaches it (ADR
0341): a named operation in `engine/api.ts`, allowed in
`engine/service.ts`, asked over a channel that carries data only. Never
hand a module outside `server/` and `engine/` an object of the server's
(core, the agent registry, a store): add an operation, an event or a
mirrored value instead, so the server can leave for a process of its own;
`agent-bridge.ts` connects agent sessions to renderer surfaces;
`extensions/` hosts Chrome extensions (ADR 0203);
`terminal.ts` + `shared/terminal-text.ts` + `shell-integration.ts` are the PTY
stack (`remote-terminal.ts` puts a remote chat's shell behind the same
sessions, and `remote-previews.ts` gives each of its previews a loopback
host of its own, `p-<id>.localhost`, ADRs 0209 and 0211); `git-view.ts` is the system-git read surface (worktrees, status,
diffs); `browser*.ts`, `profiles.ts`, `connections-store.ts`,
`mcp-apps.ts`, `workspace-config.ts`, `project-manifest.ts`, and
`shared/project-experience.ts` cover browser, profiles, connectors, MCP apps,
workspace layers (sidebars, palette modes), project starting actions, and capability targeting.
`harness-components.ts` installs the exact integrity-pinned Claude Code and
Codex platform executable on first use; never import downloaded JavaScript
into Electron or float those release pins. A person's own native Claude Code
at or above `CLAUDE_CODE_MIN_VERSION` runs instead (`installed-claude-code.ts`,
ADR 0196); `scripts/harness-bump.ts` and its scheduled workflow move both
harnesses' pins. `mobile-pairing.ts` is "Continue on
mobile" (ADR 0060) — the QR palette action's LAN listener that serves
the built `apps/pwa` bundle, exchanges single-use codes for device
tokens (SHA-256 hashes + persisted port in
`<userData>/mobile-pairing.json`), and proxies `/api/*` to the loopback
embedded server with bearer auth. The embedded server itself stays loopback-only;
admitted shell frames receive a per-launch API token in main. Guest documents
never receive it. Never expose the embedded server directly. See
[security boundaries](docs/security.md). The pairing
claim carries the profile's remote-project links + a
localProjectId→remote mirror map, and the focused chat's context, so
the phone deep-links into the open conversation and can fall back to a
project's remote server when this desktop is asleep. Contract e2e:
`e2e/mobile-pairing.e2e.ts`. The QR serves the BUILT PWA bundle, so
`bun run dev:desktop` builds `apps/pwa` before Electron starts and keeps
a `vite build --watch` running beside it (turbo.json's
`catamorphic-desktop#dev`): edit PWA source, scan again, get the new
code. Starting the desktop outside the root development runner or focused E2E
tests does not, so rebuild `apps/pwa` by hand in those cases.

## Run

Run development commands from the repository root. `bun run dev` starts the
combined desktop and stock-server manual environment; `bun run dev:desktop`
is its desktop-focused variant. The shared orchestrator assigns this worktree
its own data directories and loopback ports, so do not start a normal desktop
watcher in a checkout another session is using.

## Verification and debugging

Use the root `bun run check` merge gate before completing engineering work. It
includes typechecks, builds, deterministic Postgres-backed tests, PWA E2E and the isolated
desktop suite. Docker must be running. Credentials do not authorize external tests.

Focused checks, from the worktree root:

```sh
bun run --cwd apps/desktop typecheck
bun run --cwd apps/desktop test
bun run --cwd apps/desktop test:e2e
```

The complete Electron suite is required before a commit. Suite membership lives in
[vitest.e2e.config.ts](vitest.e2e.config.ts), not a manually copied list here.
The Docker e2e builds workspace packages inside its image. Native launches (the
dev app, film scripts) resolve packages through `dist`, so build changed
packages first there. Main-process changes require a relaunch; renderer changes
hot-reload.

E2E uses isolated temporary data and a prompt-keyed fake agent, with no provider
calls. Extend [e2e-fakes.ts](src/main/server/e2e-fakes.ts) for deterministic failure
and recovery scenarios. Real provider behavior is not covered by fake success.
Tests sharing an app instance are stateful; rerunning a later test in isolation
may omit its setup. Keep teardown through app Quit and require exit code 0.
SIGKILL is reserved for explicit crash-recovery tests. Never suppress crash alerts
or disable CrashReporter to hide teardown errors.

Automated tests own a separate desktop (ADR 0129). `test:e2e` builds a cached
Linux Docker image from this worktree, then runs all suites on a private Xvfb
screen with Openbox. Windows are shown, focusable, and accept Chromium input
normally. No host display or clipboard is connected. Logs and JUnit results
are written under root `test-results/`; missing Docker fails without launching
Electron locally. File filters and `--shard=1/8` pass through to Vitest.

CI uses `bun scripts/desktop-test.ts --native` on Linux (creates its own Xvfb)
or a dedicated GitHub-hosted macOS runner. Do not set isolation flags manually
on a developer desktop. Native macOS coverage runs in CI: pull requests run
only the macOS-native specs, the full suite runs before a release or by hand
(ADR 0375). A spec that branches on the platform must be classified in
`scripts/ci-shards.ts`. Model evals and
performance scripts that launch Electron also require an isolated test host.

Keep tests within each file ordered and one suite at a time per display.
Shard whole files across runners for concurrency. Drive keys/pointers through
CDP after input focus and selection settle. Local Docker runs can use
`CATAMORPHIC_DESKTOP_TEST_SHARDS=4 bun run check`; every shard owns a separate
container, display and artifact directory. Native runs remain single per display.
For native hover tracking, use
`app.movePointer` so OS and renderer coordinates agree. Wait for exit motion and focus
handoff before opening another palette; an inert palette may still be mounted.

## Visual verification

UI changes also require inspecting the running app:

```sh
bun run dev:desktop
# Use the CDP port printed by the orchestrator:
# CDP_TARGET=main picks the workspace window, never the detached dock.
CDP_PORT="<port>" CDP_TARGET=main node apps/desktop/scripts/drive.mjs window maximize
CDP_PORT="<port>" CDP_TARGET=main node apps/desktop/scripts/drive.mjs shot /tmp/app.png
# A region, sharp at 2x; a GIF of a region while steps run (header of drive.mjs):
CDP_PORT="<port>" CDP_TARGET=main node apps/desktop/scripts/drive.mjs clip /tmp/pr/after.png 0 0 320 400 2
CDP_PORT="<port>" CDP_TARGET=main node apps/desktop/scripts/drive.mjs record /tmp/pr/motion.gif 0 0 320 400 @steps.json
```

The pull request then shows those captures: screenshots of visual changes,
GIFs of anything that moves (root `AGENTS.md`, "Pull requests that change
UI").

For credential-free manual checks, use `CATAMORPHIC_E2E_FAKE_AGENT=1` when launching.
Fake-agent credential probes never read the person's CLI homes or Keychain. Use
`CATAMORPHIC_E2E_AGENT_CREDENTIALS` to supply a controlled sign-in fixture when
testing missing or expired credentials. OS-encrypted manual profiles retain real
encryption. A dismissed approvals unlock is retried only by an explicit approval
mutation or unlock request, not by repeated background reads or cache refreshes.
The root runner unsets `ELECTRON_RUN_AS_NODE`. Never reset user data to prepare a
test without an explicit request. Prefer the isolated Electron harness.

## Contract map

| Work | Current contract | Implementation |
|---|---|---|
| Tabs, splits, floating chats, opening | [Workspace interactions](docs/workspace-interactions.md) | `renderer/lib/workspace-state.ts`, `shared/open-mode.ts` |
| Preferences and reset | [Settings](docs/settings.md) | `shared/settings.ts`, `main/settings-store.ts` |
| Delivery and embedding | [Chat state](docs/chat-state.md) | `packages/react` hook/reducer, registry source |
| Idle CPU and memory | [Performance](docs/performance.md) | `scripts/desktop-soak.ts`, `e2e/runtime-idle.e2e.ts`, `scripts/live-probe.py` (freezes in an installed app) |
| Browser control and native computer use | [Computer use](docs/computer-use.md) | `main/browser-driver.ts`, `packages/codex` |
| Chrome extensions | [Browser extensions](docs/browser-extensions.md) | `main/extensions/`, `preload/session.ts` (also the passkey bridge, `preload/passkeys.ts`), `renderer/components/extensions/` |
| Pages' Translator and LanguageDetector | [ADR 0320](../../docs/decisions/0320-pages-translate-on-the-device.md) | `main/translation/` (catalog from `scripts/translation-catalog.ts`), `preload/page-translation.ts` |
| Styling and animation | [Design system](DESIGN.md) | tokens, list motion and native motion tests |
| Loading buttons and modal stability | [Button contract](DESIGN.md#buttons) | `@catamorphic/ui` PendingButton, reserved status space |
| Dropdowns and checkboxes | [Control contract](DESIGN.md#dropdowns-and-checkboxes) | `renderer/form-controls.css`, semantic select/checkbox HTML |
| Switches (on/off at once) | [Switches](DESIGN.md#switches) | `<input type="checkbox" role="switch">`, `renderer/form-controls.css`, design lint |
| Focus rings | [Focus rings](DESIGN.md#focus-rings) | ring tokens in `styles.css`, `lib/focus-modality.ts`, design lint |

All desktop dropdowns, checkboxes and switches use the app's shared control
styling, never OS-native dropdown menus, browser-default checkboxes or custom
switch components. Read the linked control
contract before changing a form. Onboarding and Settings reuse the same import
and default-browser actions.

[DESIGN-HISTORY.md](DESIGN-HISTORY.md) records prior rationale. Current contracts
win over superseded entries. Significant accepted choices need an ADR and a short
entry in DESIGN.md. Do not re-copy full contracts into this file.

## Resource links and unavailable actions

Resource opening and composer paste follow ADR 0108 and [workspace interactions](docs/workspace-interactions.md). Use `shared/open-mode.ts` and the resource button/menu primitives: click/Enter opens here, Cmd (Ctrl outside macOS) opens a tab, Cmd+Shift opens to the side, Option/Alt opens floating. Do not add a shortcut that floats the current surface. Persist pathless clipboard files when they cannot be sent as model media; never silently discard them.

Use the shared `surface-link.ts` resolver for agent-visible destinations. Keep
workflow/app targets aligned with `open_surface` and the workspace tab keys.
Changes to chat Markdown link handling belong in the registry source and both
installed consumers. Preserve the sanitizer for image URLs and protocols the
host does not handle. Test clicked links in the real Electron renderer.

Use the public `Tree` / `CollectionTree` for sidebar hierarchies and virtual lists,
`SidebarItemRow` for desktop item chrome, the shared InspectorPortal for rich hover
cards, and `data-disabled-reason` beside each disabled condition. Do not rely on
native title tooltips. When editing a failure-prone picker, preserve an actionable
error/retry state and diagnostics that distinguish request failure from no matches.

Every sidebar list is a source (ADR 0234): Work's lists (`src/renderer/sources/`)
and a person's modules implement one contract, and `source-section.tsx` draws all
of them. Never add a section type, a renderer branch on a source's name, or a verb
only Work's lists can use; grow the shared row, action or `work` contract instead,
so a person's source gets it too ([sidebar sources](docs/sidebar-sources.md)).
Keep the validated contract and examples in `src/main/workspace-authoring.ts`
synchronized with changes; every `workspace.js`, the configuring skill and the
default layout consume that single guide. A chat's chips are a source on the same
contract (ADR 0239): grow the shared row rather than giving chips a model of their
own, and keep Work's chips (`renderer/lib/chips.ts`) passable through a module. Inline actions, overflow menus, and
right-click menus are independent placements.

## Agent tool admission

Follow ADR 0133 and [Agent tool surface](docs/agent-tools.md). Prefer native
files/code and skills for ordinary work. Host-owned operations enter the existing
capability registry. A permanent tool needs evidence of an interaction benefit,
an explicit exposure policy, and scenario coverage; do not mount another broad
MCP catalog into project sessions. The exception is profile connectors for a
harness with tool search: each is its own MCP server, and its endpoint decides
every call (ADR 0225, `src/main/server/connector-mcp.ts`). Keep recipes in skills
and preserve native execution, live authorization, media, and user takeover
across projections.

## Workflow authoring

The desktop owns workflow details, source editing, draft protection, and run or
automation actions in `screens/workflow-screen.tsx` (ADR 0097, 0157). The tab
names the workflow; the surface never repeats it. State and actions float in the
canvas corner through `components/workflow-status.tsx`, and the side panel opens
only for a subject (selection, code, run, automatic runs, change request) with a
close button. Do not add a panel toggle or header back. Compose the scoped
canvas and headless hooks; keep the canvas mounted through panel changes and
preserve the last valid preview while code is incomplete. The visible
`e2e/workflows.e2e.ts` suite covers live source polling, graph transitions,
source access, draft restoration and conflicts, and contextual agent editing.

Search, consent and resource links follow ADR 0123 and the linked workspace/chat
contracts. Do not add duplicate file pickers, sidebar search inputs, default note
filler, or global alerts for session approvals. Agent deliverables use semantic
workflow/app links. Editable code must derive its palette from the resolved host
theme. Verify waiting requests across tab switches, reload and interruption.

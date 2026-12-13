# 0387: Agents draw inline visuals in a sandbox, in a hand-drawn register

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

An agent's reply in Work is Markdown: prose, tables, code and images from
trusted hosts. A flow, a sequence or a comparison reads far better drawn,
and better still when the reader can switch between its cases. Codex's
visualize skill does this: the agent writes an HTML fragment, and the host
draws it in a sandboxed frame with a stylesheet and a few helpers. Work's
agents run in several harnesses (Claude Code, Codex, API models, ACP
agents), so whatever they write has to travel in the reply itself.

## Decision

A reply's fenced block with the `visual` language is an HTML fragment Work
draws in place of the code, through the timeline's `renderVisual` host
prop. Hosts without it (the PWA today) show the block as code.

- **Format.** The fragment goes in the reply, not in a file, so it works in
  every harness with no file access and survives in the transcript. It is
  drawn once its closing fence arrives; until then a placeholder holds its
  place.
- **Isolation.** The main process serves each fragment as its own document
  on the guest scheme (`work-guest://v-<uuid>/document`), granted to the
  window that asked, capped at 1 MB and 64 visuals per window, and dropped
  when the window or the visual goes. The renderer frames it with
  `sandbox="allow-scripts"`: an opaque origin, so no storage, no cookies,
  no reach into Work's window or its desktop API. The document's CSP allows
  inline script and style and the kit's own origin, and nothing else: no
  fetch, no external scripts, fonts or images, no forms. A srcdoc frame
  would inherit the renderer's CSP and run no inline script.
- **The kit** (`work-guest://visual-kit/`), loaded before the fragment:
  a stylesheet of theme variables and plain classes (cards, pill buttons,
  tabs, tables), Lucide icons, and `sketch(svg)`, which draws boxes,
  diamonds, ellipses, arrows and labels with rough.js in Virgil, the
  Excalidraw hand. The register is a whiteboard sketch, chosen over clean
  vector diagrams: a drawn explanation should read as provisional. Work's
  theme reaches the document as resolved colours, so a visual follows light
  and dark and redraws when the theme changes.
- **Host messages.** The frame posts its height, which Work clamps and
  applies, and links, which Work opens through the chat's trusted-host
  check. Work reads only messages whose source is that frame.
- **Teaching.** A `visualize` host skill describes the format, the kit and
  one worked example, the same example the e2e fake agent answers with.

Alternatives: emitting an Excalidraw scene and embedding Excalidraw would
give editable drawings but no interactivity, and a large dependency in the
renderer. Writing fragments to files and pointing at them, as Codex does,
needs file access the remote and API agents may not have.

## Consequences

Agents in every harness can draw, and their visuals stay in the transcript.
A visual can run any script within its frame, which is the point; what it
can reach is bounded by the frame's origin and CSP, and covered by an e2e
test that tries the network, Work's API, its window and storage from
inside. Visuals redraw each time a chat is shown, so they keep no state.

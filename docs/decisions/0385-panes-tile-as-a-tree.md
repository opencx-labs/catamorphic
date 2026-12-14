# 0385 — Panes tile as a tree, as Ghostty's splits

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

Work tiled at most two tabs, side by side (`leftKey`, `rightKey`, `ratio`).
People who live in a terminal split as Ghostty, iTerm or tmux do: any pane
again, right or down, as deep as the screen allows, and they move, resize and
zoom panes from the keyboard. Two panes side by side could not hold that.

## Decision

The workspace's `split` is a binary tree (`lib/pane-tree.ts`). A branch
splits its area in a `row` or a `column` at `ratio`, its first child's share;
a leaf names a tab. Every pane is one tab, so tabs, closing, reopening, the
strip and the agent's view of the screen keep working on tab keys.

- Opening beside (`side`) splits the focused pane and keeps the rest.
- Closing a pane removes its leaf; its branch collapses into the sibling, and
  focus lands on the pane beside it. Reopening puts it back beside that pane.
- Each branch draws a divider that drags along its own axis.
- Keys follow Ghostty on a Mac: Cmd+D splits right, Cmd+Shift+D down,
  Cmd+Alt+arrows move focus, Cmd+Ctrl+arrows resize, Cmd+Ctrl+= equalizes,
  Cmd+Shift+Enter zooms. From a terminal the new pane is a terminal; from
  anything else a New Tab. All of them are rebindable actions.
- Off a Mac, Cmd is Ctrl, so Cmd+Ctrl would collapse into Ctrl and take
  Ctrl+arrow (a word) from text fields. A binding naming both reads Cmd as
  the Super key there, as Ghostty's ctrl+super binds do.
- A stored two-pane split reads as one `row` branch.

Cmd+D used to end a terminal's shell. Ghostty, iTerm and Terminal.app all
split with it, so it splits; Cmd+W still closes the terminal. Ghostty's
Cmd+[ and Cmd+] stay Work's previous and next tab.

A grid or a free layout was considered. A tree is what terminals use, makes
every split and resize a local change, and gives each divider one axis.

## Consequences

Any number of panes show at once, each a live surface; a deep tree gives
each less room, which the person controls. Zoom keeps the tree aside only
while the window is open. The chat dock takes its pane's rectangle, and
corners round only where a pane meets the view's edge.

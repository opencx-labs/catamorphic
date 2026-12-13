# 0385: Closing a workspace window can close its tabs

- **Status:** Accepted (amends 0284)
- **Date:** 2026-12-13

## Context

ADR 0284 kept an occupied workspace window alive on close: it hides with every
tab mounted and comes back after a restart. Hidden windows keep their work
running, and one held a Usage tab whose transcript scan froze the app (#562).
People who expect a closed window to be gone, as in a browser, had no way to
say so.

## Decision

A profile setting, `closeWindowClosesTabs` ("Closing a window closes its
tabs"), off by default. Off, nothing changes. On, closing a workspace window
(its close button, the palette's Close current Work window, the shortcut)
lets the native close go ahead. Once the window has closed, and only when no
Quit or update restart is under way, `DesktopWorkspaces` hands its owned
project ids to the host, which deletes their saved per-project workspaces.
Each project then opens fresh wherever it opens next, and the window leaves
the saved collection as an empty window always has. A save that arrives from
a window already destroyed is ignored, so a late debounced write cannot bring
the tabs back.

A running agent is never cut off. Each chat reports whether a turn runs
(`DockData.working`); a window with a working chat hides as before and closes
once none works, unless it was shown again meanwhile.

Alternatives: having the renderer close its tabs and save an empty workspace
before the window goes needs a request and acknowledgement like Quit's flush,
and a page that stops answering would hold the window open; deleting the
snapshot in the main process after the window is gone needs neither. Reading
running turns from the server instead of the chats would also count sessions
the window never showed.

## Consequences

Quit, update restart, project moves and empty windows keep their lifecycles.
On Windows and Linux, really closing the last workspace window quits Work, as
`window-all-closed` already does. A window's pinned tabs and recently closed
tabs go with the rest of its projects' workspace.

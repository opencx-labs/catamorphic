# 0391 — A chat can run in a terminal

- **Status:** Accepted
- **Date:** 2026-12-14
- **Builds on:** [0233](0233-sessions-imported-from-claude-code-and-codex.md) (imported sessions), [0239](0239-chips-are-a-source.md) (chips), [0276](0276-a-chat-can-switch-agents-and-harnesses.md) (continuing an import), [0280](0280-terminals-use-the-project-theme-and-chat-workspace.md) (a chat's terminal), [0341](0341-the-engines-boundary-one-interface-then-the-fork.md) (the engine's boundary)

## Context

Some people would rather work in Claude Code's own terminal interface, with
its keys, its slash commands and tmux keeping it alive, than in Work's chat
view. Today that means leaving Work: the chat is not in Work's chat list
until an import catches up with it, its agent cannot reach Work's browser,
tabs, chips or session metadata, and nothing of Work's surrounds it. People
who like the chat view must notice none of this.

## Decision

**A terminal chat is a Work chat whose turns run in Claude Code's own
interface.** It is an ordinary session, created up front as an import
(0233) bound to a Claude Code session id Work chose, so it is in the chat
list, the palette and search from its first second, and any agent may
continue it later (0276). Its view is a terminal flush in the chat's
place, with the chat's chips below it; the transcript and the composer give
way to the CLI's own. The chat's header keeps one view toggle in the same
place: in the chat view it continues in the terminal, in the terminal it
copies `tmux attach` and continues in the chat view.

**Opt in per agent.** A Claude Code agent's "Open new chats in the
terminal" switch (`opensInTerminal`, off by default) makes that agent's new
local chats terminal chats. Nothing changes for anyone who leaves it off.
"New terminal chat" in the palette makes one whatever the agent's switch.
Any chat a terminal holds can continue in the chat view, and a fresh chat
or an imported Claude Code chat Work never ran a turn in can open in the
terminal, from the header's toggle, the chat's command menu or the palette.

**tmux keeps it, when it is installed.** The chat's terminal runs
`tmux -L work new-session -A -s work-<first 8 of the session id>` around
the CLI: on Work's own tmux server, so tmux's session picker inside a chat
lists only Work's chats and the person's own `tmux ls` stays theirs, with
their tmux configuration all the same. Closing the view or quitting Work
detaches; the next view (or `tmux -L work attach` in any terminal)
reattaches.
A sidebar module that sorts chats into groups can tell Work each chat's
group through the chats list's `terminal-group` action (`values.group`,
empty for none). Work keeps it in the same file and links the chat's tmux
window into a session named for the group (`Chats` for none), titled as the
CLI titles itself, so `tmux -L work attach -t Finance` shows that group's
chats as windows. Moving a chat moves its window; the chat's own session
keeps it too, so the view Work attaches never changes. Claude Code's
`SessionStart` hook places a window again whenever its CLI starts.
tmux starts a launch script in the chat's private folder that sets the
sign-in and runs the CLI, so a key never shows in a process list.
Without tmux the CLI runs in the terminal directly and resumes its session
the next time the chat opens. The main process owns one terminal per chat,
which every window's view attaches to, as an agent terminal's are.

**Work's tools reach the CLI as an MCP server, and its turns reach Work
through hooks.** The engine serves the agent's workspace tools (browser,
tabs, terminals, chips, metadata, pull requests) for that one chat at
`/terminal-chats/<session>/mcp` on a loopback port it keeps across
launches, behind a bearer derived from a key it keeps, because the CLI
outlives Work in tmux. The agent's sandboxing narrows them as in its own
chats; what only a Work turn can answer (subsessions, background commands
that wake a turn, todos, voice) is left out. The CLI asks before each call
as its permission mode says, as for any MCP server. The CLI's
`UserPromptSubmit`, `Stop`, `Notification` and `SessionEnd` hooks post to
`/terminal-chats/<session>/hook`: the transcript is read at once instead of
after it settles, and a finished turn releases the tabs it held. The CLI's
own transcript stays the record; the importer reads a held session's file
wherever its sign-in keeps it, whatever the "Sync chats from" switch says.

**Launched as the agent.** The CLI is the agent's own Claude Code (the
person's install or Work's copy), on the agent's sign-in (its own home for
an account, its key for an API key, the machine's login otherwise), with
its model and its Claude Code permission mode.

Considered: a Work turn that types into the CLI (two writers of one
transcript, and a Work turn would end the import); rendering the CLI's
output in Work's timeline (it is a full-screen program); a terminal beside
an ordinary chat (two views of one conversation, neither complete); the
embedded API server's own port (it changes every launch, and the CLI
outlives it).

## Consequences

Terminal chats stay on this computer, as every import does (0233). A
message sent to a terminal chat from elsewhere (a workflow, another chat)
runs as a Work turn and ends the terminal's hold, as continuing any
import does; typing it into the CLI instead is follow-up work, as is Codex,
whose interface takes the same shape. A remote or connected project's chats
do not open in the terminal. The held chats, the port, the key and the groups modules gave live in
`<userData>/terminal-chats.json`; launch files per chat sit beside it.

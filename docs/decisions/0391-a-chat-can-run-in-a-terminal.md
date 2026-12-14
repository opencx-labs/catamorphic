# 0391 — A chat can run in a terminal

- **Status:** Accepted
- **Date:** 2026-12-14
- **Builds on:** [0233](0233-sessions-imported-from-claude-code-and-codex.md) (imported sessions), [0239](0239-chips-are-a-source.md) (chips), [0276](0276-a-chat-can-switch-agents-and-harnesses.md) (continuing an import), [0280](0280-terminals-use-the-project-theme-and-chat-workspace.md) (a chat's terminal), [0341](0341-the-engines-boundary-one-interface-then-the-fork.md) (the engine's boundary)

## Context

Some people would rather work in Claude Code's or Codex's own terminal
interface, with its keys, its slash commands and tmux keeping it alive, than
in Work's chat view. Today that means leaving Work: the chat is not in Work's chat list
until an import catches up with it, its agent cannot reach Work's browser,
tabs, chips or session metadata, and nothing of Work's surrounds it. People
who like the chat view must notice none of this.

## Decision

**A terminal chat is a Work chat whose turns run in its CLI's own
interface,** Claude Code's or Codex's. It is an ordinary session, created up
front as an import (0233), so it is in the chat list, the palette and search
from its first second, and any agent may continue it later (0276). A Claude
Code chat is bound to a session id Work chose (`--session-id`). Codex names
its own thread and writes it only at its first message, so a Codex chat
starts as an empty import, and when Codex's `SessionStart` hook names the
thread, core's `bindImportedSession` points the import at it: only while the
chat has no turns and no other chat or Work thread holds that thread, so a
`/new` later in the CLI leaves the chat on its own. Its view is a terminal flush in the chat's
place, with the chat's chips below it; the transcript and the composer give
way to the CLI's own. The chat's header keeps one view toggle in the same
place: in the chat view it continues in the terminal, in the terminal it
copies `tmux attach` and continues in the chat view.

**Opt in per agent.** A Claude Code or Codex agent's "Open new chats in the
terminal" switch (`opensInTerminal`, off by default) makes that agent's new
local chats terminal chats. Nothing changes for anyone who leaves it off. A
Codex agent that signs in with an API key keeps its chats in the chat view:
Codex's interface takes a key only as a model provider of its own.
"New terminal chat" in the palette makes one whatever the agent's switch.
Any chat a terminal holds can continue in the chat view, and a fresh chat
or an imported Claude Code or Codex chat Work never ran a turn in can open
in the terminal on an agent of the same tool, when its session is in the
home that agent signs in with (anywhere else, the CLI would start over), from the header's toggle, the chat's command menu or the palette.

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
keeps it too, so the view Work attaches never changes. Work places a
window once tmux made it, and again on each `SessionStart` hook.
tmux starts a launch script in the chat's private folder that sets the
sign-in and runs the CLI, so a key never shows in a process list; the
script deletes itself as the shell opens it, and none is written to attach
a session tmux already runs.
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
as its permission mode says, as for any MCP server. The CLI's hooks
(Claude Code's `SessionStart`, `UserPromptSubmit`, `Stop`, `Notification`
and `SessionEnd`; Codex's `SessionStart`, `UserPromptSubmit` and `Stop`)
post to `/terminal-chats/<session>/hook`: the transcript is read at once instead of
after it settles, and a finished turn releases the tabs it held. The CLI's
own transcript stays the record; the importer reads a held session's file
wherever its sign-in keeps it, whatever the "Sync chats from" switch says.

**Launched as the agent.** The CLI is the agent's own Claude Code or Codex
(the person's install or Work's copy), on the agent's sign-in (its own home
for an account, its key for a Claude Code API key, the machine's login
otherwise), with its model and its permission settings (Claude Code's
permission mode; Codex's sandbox and approvals). Claude Code is handed its
MCP configuration, hooks and Work's instructions as files. Codex takes them
as `-c` overrides on its own process (`--no-daemon`): the MCP server's
bearer comes from an environment variable, Work's instructions are its
`developer_instructions`, and its hooks' command reads the hook URL and token
from the environment, so their text is the same for every chat and the
review Codex asks for once holds for every later one.

Considered: a Work turn that types into the CLI (two writers of one
transcript, and a Work turn would end the import); rendering the CLI's
output in Work's timeline (it is a full-screen program); a terminal beside
an ordinary chat (two views of one conversation, neither complete); the
embedded API server's own port (it changes every launch, and the CLI
outlives it); creating a Codex thread up front through its app server (a
thread it has not written cannot be resumed).

## Consequences

Terminal chats stay on this computer, as every import does (0233). A
message sent to a terminal chat from elsewhere (a workflow, another chat)
runs as a Work turn and ends the terminal's hold, as continuing any
import does, and so do deleting and archiving the chat: Work looks at the
chats it holds whenever chats change, ends their CLI, and the view goes
back to the chat view. Ending a hold ends the CLI first, and the importer
reads a chat it let go a while longer, so a turn the CLI left open still
ends. When Work starts, it serves the chats it holds at once, for CLIs
still running in tmux. Typing a message from elsewhere into the CLI
instead is follow-up work, as is a Codex agent on an API key. A remote or connected project's chats do not
open in the terminal. The first Codex terminal chat shows Codex's own
"Hooks need review" prompt; a chat whose hooks the person did not trust
never learns its thread, so the CLI works but Work's copy stays empty. The held chats, the port, the key and the groups modules gave live in
`<userData>/terminal-chats.json`; launch files per chat sit beside it.

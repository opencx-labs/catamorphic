# Workspace interactions

## Palette modes and current chat

Space or Tab after a mode's trigger enters that mode. The trigger is read from
the start of the input to the caret, so inserting it before existing text carries
that text into the mode, including Ask agent. A selection or active text
composition keeps its normal editing behavior.
Mode entry and Backspace exit can be undone and redone with the platform's
Undo and Redo commands. Each palette has one edit history for text, attachments,
selection and mode changes (ADR 0317).

Rename current chat is offered only while the active chat is visible, as a
floating chat or the focused chat tab. A minimized or background chat keeps its
own Rename action in its menu, but is not the palette's current chat.

Cmd+M hides or restores only a root chat in the floating dock. An already
visible floating chat hides even when a chat tab has focus. With no floating
chats, including when every chat is in a tab, Cmd+M does nothing.

The dock's downloads menu shows downloads from the last three days and any
still in progress. The Downloads page retains the full history. Opening the menu
acknowledges completions, including ones that finish while it stays open. That
acknowledgement is shared by the profile's windows and survives remounts.

Tab groups offer Collapse group first in the context menu of the chat or any
attached tab; a collapsed group's parent offers Expand group instead.

## Opening resources

The palette's History mode searches pages and work opened in the profile. Typed
words also search the current project's chat titles and user and assistant
messages, with a matching message excerpt in the result. Every word must match;
tool output and reasoning are excluded. Results combine recorded history and
matching chats by recency. If the project's server is unavailable, recorded
history still answers. Other projects' message text is not searched.

| Intent | Pointer | Keyboard |
|---|---|---|
| Open here | Click | Enter |
| Open in new tab | Cmd+Click | Cmd+Enter |
| Open to the side | Cmd+Shift+Click | Cmd+Shift+Enter |
| Open floating | Option+Click | Option+Enter |

Use Ctrl for Cmd and Alt for Option outside macOS. Explicit gestures take priority
over a configured default. Resource rows, sidebar items, palette results, chat links,
and attachments share this language through `shared/open-mode.ts`. Commands and
folder disclosure are not navigation. Context menus expose the same four labels;
a link's menu in a web page offers the three that open elsewhere, since a click
opens it here. There is no shortcut for converting the current surface to floating.

Web links also offer **Copy link**, which copies their complete destination,
including a query and fragment. This applies to chat links, inline URL and
browser-tab pills, ordinary links in Work, browser tabs, palette web rows and
history rows; a web page's own menu offers the same copy as **Copy link address**.
File links keep their file actions.

Cmd+Shift+V (Ctrl+Shift+V outside macOS) pastes without formatting using the
same native paste-and-match-style command as the context menu. Work preserves
the platform's other native Edit menu commands.

An open menu holds the window, as a native one does (ADR 0221): the next press
anywhere else, a web page included, only closes it, and a right-click elsewhere
opens that place's menu. Escape, focus leaving it, the window losing focus, and
the menu's row scrolling away, hiding or turning inert (its sidebar closing)
close it too, and focus returns to where it was. Menus opened by a right-click
start at the pointer.

A page already open in a tab opens there (Settings, Browser: "Switch to a page's
open tab", on by default): a link or bookmark clicked, a page's link to a new
window, and a link from another app. A new tab asked for on purpose (Cmd-click,
"Open in new tab", a New Tab's palette) opens another. Cmd+P lists an open page
once, by its bookmark's name when it has one, and goes to its tab; a New Tab's
palette opens the page in that new tab. Pages an agent is driving don't count.

Opening here can reuse a compatible clean browser/editor. Preserve dirty buffers
and running sessions. An existing surface retains identity when focused, tiled,
floated or restored. A collapsed tab group affects the strip, not materialization.

A person's press inside a browser page focuses its side of a split, just as a
press on the pane's toolbar does. Browser tools also send trusted page input;
their existing browser activity scope keeps those presses from switching the
person's focused pane.

On macOS, Finder's Open With and files dropped on Work's Dock icon use the same
pending delivery queue as external links, including a cold launch. Supported
text and code files open in the current project's editor, including files outside
the project; without a project, a browser tab shows plain text. PDFs, images,
media and web pages open in browser tabs. Reopening an editor file reuses its tab;
browser files follow the Switch to a page's open tab preference. Unsupported files
are revealed in Finder. Work registers as an Alternate handler, so installation
does not replace the person's chosen default app (ADR 0302).

A chat open as a tab groups the tabs attached to it. Dragging a tab onto a chat
(past its tab's leading edge in the strip, onto its row in the sidebar's tabs)
attaches it, as if the chat had opened it, and opens a folded group; dropped
among another group's tabs it joins that chat, and dropped among the top tabs it
leaves its chat (`attach`, `attachBlocker`). A page an agent drives and an
agent's or remote chat's terminal stay with their chat; chats never nest. A
drag whose tab closes or whose row leaves before the drop still ends: its
dragend reaches a detached element React never hears, so the next press, or
move with no button held, takes its drop targets away (`useEndOfDrag`).

Closing a collapsed group closes its header and every subtab through the same
close transition, including its X, Cmd+W and chat controls (ADR 0304). Page leave
guards and confirmation of unsaved file or workflow edits apply before the group
is removed or its chat starts exit motion.
Closing is all-or-nothing: Stay on any page keeps every tab loaded, including
pages that already approved. Draft confirmation precedes non-destructive native
page checks. Cancellation releases earlier approvals; retained pages remain
usable after the native close activation expires.
Closing an expanded chat leaves its attached tabs open.

Ctrl+` opens a terminal in the focused chat's working folder, including its
assigned worktree. The same applies to a floating chat and its Open terminal
action. Without a chat in focus, a terminal starts in the project folder. A
chat shown over another project or in a detached dock opens its terminal in the
chat's owning project, using the same configured shortcut and chat command. A
terminal records the originating chat, not a copied filesystem path: reopening
it resolves that chat's current assignment. A missing assigned checkout is an
error, never a silent fallback to the project folder. Server chats use the same
reference with a remote target; their shells still run on the server. Moving a
project between windows preserves this reference and adopts a running local
shell. Group attachment and the shell's execution context are independent.

Take control gives the person the keys to an agent's running terminal. When
its command ends, an open tab keeps the output and says "Command finished".
"Open new shell" starts a fresh user terminal below that history, in the owning
chat's current working folder. The finished command stays ended and does not
run again. A finished terminal has no blinking work indicator or typing cursor.

A New Tab (Cmd+T or the strip's + button, the palette as a page) opens at the right
end of the strip. If an empty New Tab exists, that same tab is reused. Typed
palettes retain their input, mode, attachments and selection when switching tabs
or opening another New Tab. Once
something else is shown in its place, a New Tab with nothing in its input closes
(`reconcileWorkspace`); one with typed text or an entered mode, or one still on
screen as the other pane of a split, stays. Its input is not restored on relaunch,
so neither is that mark. A chat asked for while a New Tab is in front (Cmd+N, New
chat, Send to agent or a skill from the New Tab's palette or the overlay) opens in
that tab: it takes the New Tab's place in the strip and in a split, and the New
Tab closes, typed or not (`openChatInNewTab`). An empty chat already floating over
the New Tab moves into it instead; a floating chat with a conversation is minimised
as the new one takes the tab, and a surface floating over the New Tab keeps it.
Elsewhere Cmd+N floats a chat as before. Chats Work starts for something else (the
sidebar's customization chat, a workflow's) keep their own placement; the dock's +
never takes a New Tab, it starts its chat in the dock; and a chat switched to
another harness from a floating chat floats beside it.

Closing a web tab never runs a script probe in its page first. Main records
interaction with the current document as it happens and lets Chromium run the
page's own `beforeunload`, when applicable. Only that handler can ask to stay;
Work adds no confirmation. A native page close completes the tab close immediately,
without waiting for a guest event to reach the renderer's fallback timer.

Closing the tab in front goes back to the tab the person was on before it, the
newest one still open (`recentTabKeys`, kept with the workspace): Cmd+W on a page
opened from a chat's link returns to that chat. Closing one pane of a split lands
on the other pane first.

The mouse's back and forward buttons move between the places a project's
workspace was at: the focused tab and the chat or surface floating over it
(ADR 0188, `lib/surface-history.ts`), selecting tabs as a click would. A
press on a browser's page or toolbar walks that browser's pages instead and
stops at its first and last page; a press on a dialog does nothing; a press
anywhere else walks surfaces. A browser tab reopened with Cmd+Shift+T, or
restored with its window, keeps its back and forward list.

## Editing and renaming files

Markdown edits save automatically after a short pause, including changes to
Properties. A save in progress retains later typing for the next write. Leaving
the pane flushes the pause; closing the tab or quitting Work waits for its save. A disk conflict
keeps the draft and shows the error without closing the document or overwriting
the other edit. Discard edits and reload explicitly returns to the disk version.
Opening a document alone never saves it. Other text editors keep
explicit Save. Markdown's top-right pill contains only the Save button. File and
workflow editors share the same fixed icon button: an accent notification dot
marks unsaved changes and fades away after saving; the saved state keeps the Save
icon. The saving spinner crossfades without changing the button's size. Cmd+S
still saves immediately. Save and Cmd+S can name an Untitled document even after
its content autosaves.
An editor that finishes loading yields focus to a menu or control the person
has chosen meanwhile; its initial focus frame is canceled when it unmounts.

Every open file tab, including a local file in the browser, offers Rename in its
context menu. Rename current file in the palette acts on the focused file pane.
The selected input contains the base name; the file's existing extension stays
attached, including when the base name contains dots. Rename never replaces an
existing file. The tab follows its new path.

Markdown list handles track each item's own content, including continuation
paragraphs after a nested list. Gaps resolve to the nearest row, and horizontal
movement in the left page margin keeps the same row. The grip glides between
rows on the compositor and respects reduced motion.

## Browser keyboard focus and names

Opening a browser tab from the palette or selecting it in the strip hands
keyboard focus to its page as soon as its guest and visible pane are ready.
The handoff yields to a later user focus choice. Work's reserved shortcuts keep
their existing priority through the guest keyboard router; page shortcuts stay
with the page.

Browser tabs offer Rename tab and the palette offers Rename current browser tab.
A chosen name stays with that tab across navigation, page title changes,
close/reopen, and restart. Favicons continue to follow the website. Clearing the
name restores the website title. A browser tab showing a local file offers both
Rename file and Rename tab.

A tab's right-click menu, in the strip or the sidebar's Tabs section, ends with
its closes: Close tab (Close chat on a chat), Close tabs under chat, Close chat
and its tabs, and Close all tabs. Each close goes through `closeTab` with a
`TabCloseScope`, so several tabs close as one: a page that holds with "Leave
site?" keeps them all, and unsaved edits are asked about once. Tabs under a chat
that stays go back to its chips, as their own close sends them; tabs whose chat
closes with them are closed for good. A chat floating or in a bubble is not a
tab, so Close all tabs leaves it and sends its tabs back to its chips. A folded
chat's close already takes its tabs, so its menu has no separate Close chat.

The same menu pins a tab (Pin tab, Pin chat) and unpins it (ADR 0318). Pinned
tabs lead the strip, shown by their icon with no close button, and come back
after a restart, a pinned shell as a fresh one. Cmd+W leaves a pinned tab, and
with tabs pinned Close all tabs reads Close unpinned tabs and leaves them;
Close tab in its menu closes one. A tab under a chat leaves it to be pinned,
unless an agent holds it there. A New Tab cannot be pinned.

A chip-only browser page, shell view or clean editor closes with the chat
that held it. A dirty editor returns as an ordinary tab with its buffer.
A page that asks to stay comes forward for its usual Leave site? prompt
before the close can finish. A restored workspace drops chips whose chat is
gone. The screen-sharing picker lists browser tabs and the requesting page
when it is held only by a chip.

## Chat presentation and visibility

Wait, watch, background, and notification disclosures align their chevrons with
the steps line. Sticky work rows use a centered dot between status and description
and the same quiet hover without a filled background. Shell completion shows its
exit code, including zero, as neutral metadata after a dot.

Full-tab chats stay in the tab bar when another resource takes focus, with no dock
bubble; switching to or from one is as instant as switching pages. Floating and
minimized main chats have bubbles, and only they speak through the dock: the folded
bubble shows their activity and what needs the person, while a chat in a tab says
so on its tab. Maximizing a floating chat makes it a normal tab, removes its
bubble, and keeps it visible when the dock collapses.
Cmd+Shift+M maximizes the floating chat even when its background has focus.
Open chats read their names and icons from their own sessions, independently of
the recent-session list, including after a reload or live rename.
Chat controls show their applicable shortcut on hover, using the configured binding; returning a tabbed
chat to floating shows Escape. A normal link from a floating
chat preserves that chat over the page; a floating resource preview minimizes it.
Its bubble restores the same conversation and draft.

A terminal chat (ADR 0390) presents as any chat (floating, minimized, a tab,
a split pane) with Claude Code's own interface where its transcript and
composer would be, flush under its header, and its chips below. Only a shown
terminal chat attaches a view to its one terminal; hiding it detaches without
ending the CLI. The header's view toggle sits first in its controls in both
views: "Continue in terminal" in the chat view (where the chat can run
there), and in the terminal "Copy tmux attach command" and "Continue in chat
view", which, like the palette's, ends the terminal and tmux session and
shows the same chat in the chat view.

A fork opens as a tab tiled beside the current view. A chat floating over that
view minimizes to its bubble so it cannot cover the new pane; a tabbed parent
keeps its place.

A working floating chat can compact when the background receives focus. Hover or
focus expands it; leaving compacts it again. Completion or a question expands it.
Pointer moves over the compact card recover hover if an enter event was missed,
including a slow approach from above. Portalled chip members count as part of
their chat for interaction; their panel closes when the chat is hidden.
Both panes of a valid split are visible regardless of keyboard focus. Visible
responses do not acquire hidden-chat unread or activity cues.

## State and motion ownership

Render failures stay with the view that failed (ADR 0309). Each tab pane and chat
presentation has a React error boundary; the floating command palette has its own.
The recovery view offers Try again and Close, while the tab strip, split geometry,
and healthy sibling views stay mounted. Retry remounts only the failed content.
Closing and reopening a failed palette starts a fresh search. Failed chats retain
their bubble and tab close actions. A presentation failure keeps the last session
signals until retry rereads the session; it does not announce that the agent has
finished. The window has a final recovery boundary for errors in the shell itself,
with local console diagnostics for every caught error. A detached dock expands
its native bounds and takes pointer input so its recovery controls remain usable.
State held only inside failed content can be lost on unmount. These boundaries
cover React rendering and lifecycle errors; they do not catch arbitrary async
failures, a blocked event loop, or a renderer process crash.

`src/renderer/lib/workspace-state.ts` owns workspace identities, ordering,
serialization, reconciliation and navigation transitions. `workspace-layout.ts`
derives slots. IO, dirty-buffer prompts, native handles and animation scheduling
belong to the host. Delayed animation completion may finish only its initiating
layout, never overwrite newer navigation. Preserve mounted editors, terminals,
browsers and composers through presentation changes.

The [motion contract](../DESIGN.md#motion-contract) applies. Floating surfaces have
compact corner controls and paired 200ms entrance/exit. Settings navigation uses
200ms fade/8px arrival; search uses `useListMotion`. Reduced motion settles
immediately. Empty sidebar text is horizontally centered.

Agent opens and closes (`open_surface`, `surface_control`) take the person's
paths: an open is placed as a press on the surface's chip places it
(`openSurface`), a floating surface leaves with its exit first, and a close is
the tab's close. When either changes the tab in front of the visible workspace,
the content arrives with `pane-in` from that side of the strip; a person's click
stays instant. An open goes in front only when this project and its window are
on screen and the person watches the asking chat, talks with it by voice, or
already looks at the target; otherwise, including for a session with no chat
here, it is prepared in the background and reported so. An agent terminal's
`open` names no session: it asks for the working chat, and opens in front when
there is none. A page opened in front for a chat that is not on screen gets its
own tab instead of replacing the page in front.

## Sidebar defaults

Cmd+L opens a sidebar-hosted browser address field and selects its full URL once
the field is available. A request waiting for sidebar motion yields if the person
moves focus elsewhere, and is canceled when its browser leaves the foreground.

New profiles use top tabs and no framed content. A single sidebar tab hides its
strip. Every list section is a source (ADR 0234); the default left sidebar lists
pinned pages, the library, bookmarks, workflows, apps, the window's tabs (only
while tabs are placed in the sidebar), files and the project's server. There is
no chats list by default: chats are tabs, and the palette finds every chat. With
tabs placed in the sidebar, the Tabs section (`work:tabs`) is the tab list, and
a layout without a section listing tabs keeps them in the top bar whatever the
setting says. The right sidebar is empty by default. A tab whose sections show
only beside a chat (`when: { session: true }`) comes and goes with what is in
front and is never the default choice, so its arrival never changes the tab
shown (ADR 0226). A session-scoped section's links open as the chat's links do.
Left sidebar profile/settings controls remain sticky at the bottom.
The right sidebar toggle stays at the workspace header's right edge, including
before a project is open and while the left sidebar is collapsed.
An empty right sidebar starts closed on launch and context changes. Configured,
authorized sections count as content even when their lists are empty. Automatically
hiding an empty panel never overwrites its populated profile preference. Manual
opening for customization is temporary until content is added.
An empty right sidebar, including a window with no project, shows a centered
Customize sidebar button. Both sidebar controls reveal the same open customization
chat. Starting from an empty window creates the default project and completes any
required agent setup before sending the customization request.

## Verification

Run the workspace-state and workspace-layout unit tests, then Electron suites
`chat-state`, `floating-surfaces`, `dock-modes`, `sidebars`, and `motion` as relevant.
Check native hit targets and resting geometry, not just DOM presence.

## Project windows and the shared dock

Each project has one live workspace owner. Switching projects preserves mounted
editors, terminals, browser pages and agent tool handlers. Opening a project in a
new window (its card's last line in the project switcher, or a Cmd-click on its
row) focuses the window showing it when one is. A project a window only keeps
behind the one it shows moves to the new window instead: its workspace, unsent
chats and running shells go with it (shells on this computer are taken over, not
restarted; a remote chat's shell opens again on its server), its pages load
again, and agent calls for it wait until the new window has opened it. Unsaved edits in a file keep the project where it is
until they are saved or discarded; that window says so. A new window cascades
from the one it came from and carries its project's name, so the macOS Window
menu lists it and Cmd+` reaches it. Closing an occupied window hides it;
explicit Quit owns shutdown. With **Closing a window closes its tabs** on, it
closes for good instead, its projects' tabs with it, once no chat in it is
working (ADR 0386). The palette's **Close current Work window** uses
that same lifecycle, including in an empty window. Cmd+W continues to close the
focused tab or chat. Selecting a profile brings its existing workspace window
forward, including one hidden by Close window. An empty window changes profiles
in place only when that profile has no workspace window. If an empty duplicate
already exists, profile selection prefers a window retaining that profile's work.
**Rename current chat…** uses the existing rename dialog
and names the chat in front, a floating chat or the focused chat tab; a
minimized chat is renamed from its own menu.

Voice shortcuts use the project shown by their workspace window, including keys
pressed in an embedded page. From another app they use the last workspace window.
"Talk to this chat" remembers a chat only within that window and project; hidden
projects do not publish the window's current chat. The assistant retains one
conversation per profile (ADR 0216), with its working screen following the person
(ADR 0265). A new conversation starts in the invoking project when local; a linked
project's assistant uses a local project. Every microphone's "Open assistant chat"
sends the chat destination directly to its owning workspace, including the
detached dock and floating microphone. Cross-project chat links use the same owner
routing before materializing the conversation.

A restart, including an update, restores every workspace window with its profile,
owned project group, active project, normal bounds, maximized/fullscreen modes,
and visible or hidden presentation. The last focused visible window comes
forward after the set is restored. A minimized window stays minimized. An
occupied window that was hidden stays hidden with its project resources alive;
a truly closed empty window is removed. Detached docks, sign-in popups, extension
windows and voice bubbles follow their own existing lifecycles.

The app-owned `window-state.json` stores this window collection. Each project's
existing workspace store remains the one source for tabs, chats and layout.
Startup reserves all saved project owners before renderers begin claiming
projects or monitoring attention, then validates those claims against existing
project records. A fallback selected from profile preferences is only a request:
its project resources and saver mount after the existing ownership claim succeeds.
An empty restored window cannot mount or save another window's project. Deleting a
project removes its claim and retained runtime. Quit
and update restart ask every initialized workspace to flush its current project
saves and await their acknowledgements before freezing the complete window
collection and closing any window. Teardown cannot replace it with the shrinking
set. Failed updates, declined moves and prevented native closes resume persistence
for the next attempt. Positions unavailable on the current screens are recentered.

The profile can show chats from the current project or all its projects, attach
or detach the dock, and choose edge or centered expansion. Current-project scope
also applies to main chats needing attention. Subsessions and forks have no dock
bubbles; they remain accessible through their parent or the sidebar, and an open
child chat keeps its floating or tabbed presentation. Opening
and acknowledging a chat never changes which project it belongs to. Drag the collapsed
bubble or expanded handle horizontally to change bottom corners. It lands on
the resting spot nearest its centre, leaving its own after 40% of the way to
the next, and slides there, back to where it started included. Persist only
left/right, never coordinates. Dragging must not trigger expansion; Escape
cancels and arrow keys select a corner. Settling respects reduced motion.
Folding the strip (its arrows) is the person's choice, saved with the profile
(`dockCollapsed`) and shown in every window and the detached dock until they
open it again from the collapsed bubble. Folded beside an open chat, the strip
folds while that chat minimizes or closes, as one motion, however it leaves
(the arrows, Escape, its own controls, its bubble, the shortcut); the detached
window waits for the chat, since its size follows it. Turned back mid-way,
the fold returns from where it is and its slide and width land together. A
control the fold makes inert hands focus to the one that replaces it (the
arrows and the collapsed bubble, each with `aria-expanded`). A focused chat
tab folds the strip and an open chat opens it beside the chat, each only for
as long as it lasts; neither changes the choice.
A detached dock stays above other apps and follows macOS desktops. Chat cards
and bubbles retain their project's theme; the new-chat control follows the
current project. Files, links and session controls route to their owning project,
using the same resource-opening gestures as other workspace surfaces. Project
switches use a 180ms, low-opacity accent tint; reduced motion disables it.

## Search and resource references

File discovery uses the command palette exclusively. A section's header actions
are its own buttons (ADR 0234): Find files runs `command:search-files`, and a
`search` header action opens a palette scoped to that section's rows. Do not add sidebar search inputs, a second
file-picker modal, or an editor toolbar search button. Content search remains a
separate palette mode. The "Ask agent" action names the default agent as secondary
text and never echoes the draft message.

Every palette mode has one shape (ADR 0186): a chip, typed names, and rows that
are ranked, computed, or loaded. Type a name then Space or Tab, or pick it from
the @ list; Backspace on an empty input leaves. Choice pickers, sidebar searches,
Sites, Commands (also `>`), Skills (also `/`) and workspace.js `palette.modes` all
use it. Results rank by match, row kind and use: commands and surfaces before
pages, frequent destinations first, and rows picked earlier for a query. The
empty palette shows starting actions, the focused site's settings, then up to
six Frequent rows.

The palette's Skills mode (ADR 0270, Cmd+P then `/`): Enter applies a skill to
the chat in front, ⌘↵ starts a chat with it, ⌥↵ a floating one. Tab, or Space
after a full name, puts the skill in the chip and takes its instructions;
Backspace on them returns to the list. Applied to its chat, a skill takes the
pills of a composer with no prose along; a new chat starts with the skill alone.

A composer has menus of its own (ADR 0274), opened by the word the caret ends:
`/` or `@` starting any word, mid-message too, opens a one-line-per-row list
above the composer, and typing goes on in the composer. A second `/` or `@` in
the word (a path, an address) closes it. ↑/↓ move, Enter or Tab picks, Escape
closes the menu for that word and keeps the typing; the next word opens it
again. `/` lists the chat's commands (Status, Agent ›, Model ›, Effort ›,
Permissions ›, Fork chat, Archive chat), which run at once and take their word
away, and the skills, which become a skill pill where the word was (Space after
a full name too). A harness's own commands are listed only when `/` starts an
empty message: Enter sends them as written, Tab keeps them for arguments. `@`
lists open tabs, the chat checkout's files and folders, chats, workflows and
apps, each picked as a pill. Both rank with the palette's index and use.

Find (`find`, Cmd+F) acts on what is in front: a web page opens its find bar,
a diff focuses its own search, and anywhere else the key stays with what has
focus (an editor's own find). In a page the key reaches the page first, as in
Chrome: a page with its own find keeps it, and only what the page leaves opens
the bar (`PAGE_FIRST_ACTIONS`; a find key pressed inside an embedded frame
stays the page's). Cmd+G and Cmd+Shift+G step through the matches. The bar
closes on Escape with the current match selected, and when the tab shows
another page.

Back and forward (`browser-back`, `browser-forward`, Cmd+Left and Cmd+Right)
reach a page first the same way. A text field keeps a caret key for its caret,
whatever the key is bound to (`fieldKeepsKey`): an arrow, Home or End with the
modifiers the platform's text system moves by (none, Option or Cmd on macOS;
none or Ctrl elsewhere; each also with Shift). So in the address bar, the chat
composer, an editor or a page's input, Cmd+Left and Cmd+Right move to the
line's start or end, while a binding such as Cmd+Option+Left still runs there.
Inside an embedded frame, which has no preload, main asks the focused frame:
back and forward go unless the key is a caret key and the frame's focus is (or
may be) a text field. A frame's own claim on the key is not seen there, unlike
the page's main document. Elsewhere they go back and forward.

Default sidebars do not include a project note. Notes are opt-in widgets over
explicit existing documents, not filler in a new project's right sidebar.

Agent replies use standard Markdown resource destinations:

| Resource | Destination | Opens |
|---|---|---|
| Workflow, including drafts | `workflow:<exportName>` | Workflow graph |
| App | `app:<appName>` | App surface |
| Document or source | `file:<project-relative-path>` | Appropriate file surface |
| Existing workspace surface | Its discovered tab key | That same surface |
| Web page | `https://…` | Browser |

Use actual discovered names and URL-encode destination characters. Agents must
link workflow/app deliverables as those concepts. Do not label a TypeScript source
link as the workflow. Source is an explicitly labeled secondary link when useful.
Keep links aligned with `parseSurfaceLink`, `open_surface` and URL sanitization.

## Personal history and browser import

History belongs to the desktop profile. It includes web visits and stable project
surfaces: apps, documents and other files, workflows, chats, runs and artifacts.
Incognito chats, authorization pages and transient utility screens are excluded.
Entries reopen through the same resource-opening gestures and route to the
project's owning window. Search queries the full retained history. Type `history`
then Space in the palette; the History page's search button opens that same mode.

Onboarding and Settings use the same browser profile import dialog. Users choose
categories before starting. On success, onboarding shows its import button as
complete and keeps the existing next actions. Imports preserve existing accounts,
cookie scope and expiry, source visit dates and bookmark folders. Repeat imports
merge without duplicates. Unsupported individual items are omitted quietly.
Whole-operation errors are retryable and cancellation never marks import complete.


## Keyboard and chat identity

Back and Forward, including mouse buttons, keyboard shortcuts, swipes and page
menus, move one explicit Chromium history entry. Automatic full-page and
same-document navigation remains reachable even without page activation.
Work does not manufacture entries for a page's `replaceState` operation.

Clicks on empty chat gutters focus the composer. Links, message text, code and
an active text selection retain their normal behavior. A control in the chat
pressed with the pointer (Retry, an approval, Send or Stop, a disclosure) gives
the composer its keys back once its action has run, and a focused control that
goes away (removed, disabled, or inert as its panel closes, answered questions
included) hands focus to the composer rather than to nowhere, however it was
pressed. Keys pressing a control that stays keep their place on it. Focus the
action, or the region it was in, moves elsewhere within two frames stays there:
a field it opened, a menu, the next question or chip, another surface or
window. So does the person acting again first, text selected in the chat, and a
chat out of front. Presses in regions whose controls move focus themselves
(`data-own-focus`: the chips, a question being answered, the chat's header
controls) leave it where they put it (`lib/use-composer-focus-return.ts`).

Maximizing and floating a chat animate the conversation and composer's maximum
width with their padding. A visible tab becoming floating keeps its opacity;
only an initial floating opening or a return from its bubble plays the dock
entrance. Tab pages never carry that floating rise/fade, even on a fast first
open and switch away. The composer must not briefly narrow and wrap while
the surrounding card expands or contracts. Folder and unsupported-file previews
show their summary; retry is offered only after an actual preview read failure.

Browser pages receive shortcuts that belong to another surface. In particular,
Cmd+Enter (Ctrl+Enter outside macOS) belongs to a focused review comment form only
while that form is focused; a page or embedded frame keeps it for its own submit
action. Work's window and navigation shortcuts retain their configured bindings.

The palette's Ask agent mode shows its agent's harness mark, name, model and
reasoning effort. Clicking that metadata opens the same agent picker as a chat's
status popup. The choice belongs to that palette draft; another draft, the saved
default and an existing chat keep their own agents. Choosing or cancelling keeps
the mounted multiline composer, attachments, pending transfers and selection.
Project agents use the normal approval flow before a choice applies. Until an
agent is explicitly chosen, a draft follows the live resolved default. Unpinned
models resolve from the harness for the current project. Unsupported reasoning
controls are omitted.

### Profile recovery and shared update messages

Profile selection uses the complete project catalog, including projects beyond
its first API page. A later-page failure keeps the previous complete catalog;
it never removes retained workspaces based on a partial result. A change between
pages retries the read. Main validates saved project claims and removes deleted
projects through its confirmed forget event; a catalog refresh never disposes
retained resources. Profile changes restart that catalog read in every window. While profile settings or the project
claim resolve, the shell shows loading. Onboarding appears only for a confirmed
empty profile; a refused claim offers opening the existing project.

Update messages share dismissal across windows. Closing one hides that same
message everywhere, including newly opened windows. Download progress keeps it
closed; a new phase or explicit check can show the next message.

The sidebar panel's overlay thumb passes wheel input to the native scroller
beneath it, preserving the screen edge's scrolling. A press on the thumb still
captures its drag; section thumbs continue to address their own nested lists.

## Onboarding

A new profile opens in a real Default Project, with the normal Tutorial tab
already selected and the dock visible, collapsed on the right. Startup waits
behind the boot veil for the project and workspace to be ready. The default
project operation reuses the profile's project and coalesces simultaneous startup
requests; creating a new project remains an explicit project-switcher action.
Agent-less projects also offer onboarding once project and remote state resolve.
An external page opened at startup retains focus instead of being replaced by
the empty-profile welcome.
Loading and project-load errors remain separate, with retry on failure. Closing
onboarding skips it for that profile during this session. The palette can open it
again using onboarding, tutorial, welcome, tour, getting started, learn, guide,
or help. Reopening resets the same tab to Welcome rather than creating a duplicate.
Project tabs persist their current step across relaunches.

The tutorial introduces themes, agent setup, the dock, keyboard shortcuts, the
palette modes, sidebar customization, and combined browser import/default-browser
setup. The sidebar hero uses the real workspace preview, with a centered chat
and both sidebars expanding and collapsing. Reduced motion shows it statically. The agent step opens
the existing wizard as a modal, retains the tutorial and its step, and shows a
completed action once configured. The dock is already visible before setup; its walkthrough uses the real bubble strip and an animated
cursor, expanding from the right corner into the center of the window, with a
static illustration under reduced motion. Expanding the real dock reserves bottom
space in onboarding over 250ms so the copy and navigation remain clear; the
preview's animation does not change that clearance. The palette and dock
steps show effective shortcuts and the plus icon. Project creation and server
connections stay in the normal project switcher. Done
closes the tutorial and opens an ordinary New Tab palette, keeping other tabs.
An empty workspace retains its New tab control. Each action reuses its
normal implementation. Component previews are inert and use local example data.
Theme customization carries the tutorial into the default project when needed,
opens agent setup in another tab, then starts a normal theme conversation.

First launch opens maximized with both sidebars collapsed. New projects start with an empty right sidebar containing
only the agent customization button. Existing profile
preferences and saved window placement are respected on subsequent launches.

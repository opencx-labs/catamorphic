# 0200 — Sidebars move first; the content settles after them

- **Status:** Accepted
- **Date:** 2026-10-02

## Context

Opening or closing a desktop sidebar animated its width, so the content
beside it changed size on every frame. A web page renders in its own
process, and Chromium does not draw the window until a resized page has
repainted at its new size; a terminal refits and Monaco relays out. With a
GitHub tab showing, a toggle ran several frames of 40–67 ms.

The first fix (2026-09-26) held heavy content at one width through the
transition, pinned to the content's left edge, and resized it once at the
end. The stutter was gone, but the page itself moved: opening dragged the
whole page right and then snapped centered content back when it resized;
closing reflowed the page on the first frame (a 50–67 ms stall as the
motion began) and then slid it.

Any page resize stalls the window until the page repaints (40–300 ms
depending on the page), so the content cannot change size while something
moves without stuttering. Safari's sidebar (US patent 9,761,034) shows how
to hide the change instead: a snapshot of the page moves to where the page's
main content will land, while the real page lays out behind it.

## Decision

**The sidebar moves the moment it is toggled, and the content settles after
it** (`lib/sidebar-motion.ts`). Closing from open, its items move first and
the panel follows them 100 ms later (amended 2026-10-09, below).

- The panel slides with a CSS transform: over the content when opening,
  away from it when closing. The compositor runs it without layout, and
  nothing beside it changes size while it moves. The aside holds the
  sidebar's place in the row and changes only at rest.
- Once the panel is still, the content takes or gives back the space in a
  view transition (`lib/sidebar-transition.ts`). Chromium snapshots the
  content (pages included) on the GPU; the real content lays out once
  behind the snapshots; then the old snapshot fades out exactly where the
  content was as the new one fades in at its new size, linearly over
  300 ms (on the standard curve a fade reads as a snap).
  Nothing moves or scales, so text never stretches. (Amended 2026-10-09:
  the snapshots used to travel with the content's box and its main
  column, and the box growing into place showed the app's background
  around it, which read as a glitch.) A chat tab, which is the content
  where it shows, fades the same way from its own place; a floating chat
  and the bubble strip glide to their new places. The snapshots blend
  plus-lighter, as a browser cross-fade does, so nothing dims midway.
- The tab strip starts at the left sidebar's edge, so it moves with the
  panel (amended 2026-10-13: faded in place, its tabs and + stayed behind
  as the sidebar left, then jumped). While the panel slides, the strip
  slides in step, with the panel's duration, easing and wait for its
  items, to where the settle puts it, and drops that translate in the
  frame the content takes or gives back the space. It is not a page, so
  moving it waits on nothing. Closing, the content, still where it was,
  lets the strip out sideways (never down) over where the sidebar was;
  opening, the strip's far end stays clear of the right sidebar's toggle.
  Framed content keeps its rounded clip, so there the strip glides in its
  own layer while the content settles instead, as it does the rest of the
  way should it ever land off by a little.
- Any page resize waits for the page to repaint, so that wait falls in a
  short hold between the slide and the fade, while nothing moves.
- An overlay sidebar (the compact window's reveal) only slides; the content
  never moves.
- The phase follows the panel's own transform transition
  (`getAnimations`), so an interrupted toggle reverses from where it is and
  a cancelled slide ends at once. One settle runs at a time; it always
  applies, without a transition if the panel has started moving again, and
  then leaves the content alone. The sidebar's toggles and the room the
  chrome makes for it follow the motion, not the setting. Only the visible
  workspace's sidebars fade or carry view transition names, which must be
  unique across the window.
- What slides is what was shown. A sidebar's sections stay live while the
  panel is on screen, sliding included, and pause once it has gone; pausing
  never clears what a section shows. Both sides use one toggle in every
  place it appears. (Amended 2026-10-06.)
- Closing from open, the items leave first and the panel follows them
  (`lib/sidebar-leave.ts`). What shows on each row (its icon or image, its
  label, a description) leaves together toward the edge the sidebar goes
  to and fades, in a 60 ms sweep from the top; a row with text travels its
  own length and draws one hairline thread behind it, and the panel's slide
  starts 100 ms after the click and carries the threads away. Measured
  once, at the click; the motion is Web Animations, so opening again
  mid-close plays the items back from where they are, and a close that
  reverses an opening panel doesn't wait. Nothing runs under reduced
  motion, in a workspace that isn't showing, or when an overlay sidebar's
  reveal closes (a peek goes at once). Opening is unchanged.
  (Amended 2026-10-09.)

- Content Work draws itself and lays out cheaply moves with the panel
  instead (amended 2026-10-14). When nothing heavy shows beside the panel
  (no web page, app frame, terminal or other canvas, code editor;
  `contentMovesWithSidebar` in `lib/sidebar-transition.ts`), a toggle from
  rest docks at once and the sidebar's place in the row grows or shrinks
  on a width transition with the slide's duration, easing and wait, so the
  content's edge stays on the panel's edge on every frame and the content
  lays out as it goes: a chat, a note, Settings. The chrome's sidebar
  toggle folds and unfolds in step, so the tabs after it ride the
  content's edge. The choice is made at the toggle from what shows then;
  a toggle that turns a moving panel around keeps the motion it has, and
  heavy content keeps the slide, hold and fade above.

- Heavy content whose header is in the sidebar (it draws no chrome of its
  own, and no chat shows over it; `contentRidesSidebar`) never waits beside
  the panel or under it (amended 2026-12-12). Waiting left the space the
  panel had crossed empty: closing, the window's background showed where
  the sidebar had been, a pale slab, until the fade brought the page up
  through it, and a toggle read as two motions. Closing from rest, the
  content is undocked on the toggle and lays out at its full width once,
  under the still panel, which then slides off it: nothing is left to
  settle, and the repaint lands before the first moving frame (one to two
  frames, measured on GitHub, MDN and Wikipedia). Opening from rest, the
  content rides the panel's edge by a translate with the slide's duration
  and easing (`ride`), so it arrives where the settle docks it; the settle
  drops the translate in the frame it docks, and the content lays out once,
  at rest, where it already is. Elsewhere the tab strip in the content's
  chrome keeps the choreography above.
- The settle no longer cross-fades a pair (amended 2026-12-12): the new
  content shows whole at once and the old snapshot, on top, fades away
  where it was, linearly over 200 ms. A pair fading across each other let
  whatever was behind the content show wherever only one of them covered.

`lib/layout-transition.ts`, `data-layout-transition` and the per-screen
width-holding wrappers are removed.

Alternatives considered:

- **Morph from the click** (one view transition sliding the sidebar and
  morphing the content together). The motion cannot start until the page
  has repainted at its new size: 80–300 ms after the click with nothing
  moving. Rejected: a toggle must respond at once.
- **Slide, then snap** (dock at rest without a morph). Responsive and
  stutter-free, but the page's one reflow reads as a jump.
- **Hide the page while it repaints** so the morph need not wait. The page
  stops painting while hidden, and showing it again stalled the window
  mid-animation (25–65 ms).
- **Read the page's new layout before animating** (Safari measures where
  its content lands). The resize reaches the page only once the view
  transition resumes rendering, about 400 ms later.

## Consequences

- Both directions respond within a frame or two of the click, and every
  moving frame is a compositor frame: no frame over 20 ms during the slide
  or the fade on a heavy GitHub page, a terminal or app content.
- A toggle lasts longer overall: 200 ms of slide, a hold while the content
  lays out (about 50 ms, up to 150 ms on the heaviest pages), and 200 ms of
  fade (300 ms before 2026-12-12). With the header in the sidebar, closing
  is the slide alone and opening ends in the fade only where the page's
  layout depends on its width. The content visibly follows the sidebar. Closing adds 100 ms
  while the items leave ahead of the panel.
- Content that moves within the box (a centered column) cross-fades
  between its two places instead of travelling.
- Closing leaves the sidebar's background showing where it was until the
  content takes the space, except with the header in the sidebar, where
  the content is already there (2026-12-12).
- The content frame's padding preview in Settings still animates the
  workspace margins, so a page visible beside Settings resizes on each
  frame of that 200 ms preview.
- Anything new that animates layout beside heavy content should move over
  it and let the content settle once, rather than animating a size.
- Content that moves with the panel lays out on every frame of the slide.
  Measured on the isolated test display, a 400-paragraph note re-wrapping
  in a 960px window kept every frame under 27 ms, against 48 to 53 ms for
  the page path's hold; Settings and chats lay out less. The two motions
  differ by what is beside the sidebar: a page's toggle still ends in the
  fade. (Amended 2026-10-14.)

import { VISUAL_EXAMPLE } from "./visual-example.js";

const FENCE = "```";

/**
 * How an agent draws an inline visual in Work (ADR 0386): an HTML fragment
 * in a ```visual block of its reply, drawn in a sandbox with the visual
 * kit. Delivered through the host skill tier.
 */
export const VISUALIZE_SKILL = `---
name: visualize
title: Draw inline visuals
description: Draw an interactive diagram, chart, flow, sequence, comparison or explainer inline in your reply, in a hand-drawn whiteboard style. Load when a picture would explain better than prose, or when the person asks you to draw, diagram, chart, sketch, visualize or show something.
---

# Draw inline visuals

Work draws an HTML fragment you put in a \`visual\` fenced block of your reply,
right in the chat, sized to its content and in Work's theme:

${FENCE}visual
<div class="viz-stack">...</div>
<script>/* draw */</script>
${FENCE}

Write prose around the block as usual: a sentence that says what to look at
before it, and anything to act on after. One visual per idea; several blocks
in one reply are fine.

## What runs

The fragment is the body of a sandboxed page with no network: no fetch, no
external scripts, styles, fonts or images (use inline SVG or data: URLs), no
storage, no forms, no popups. Inline \`<script>\` and \`<style>\` run. Links to
http(s) pages open in Work when clicked. Keep it under 1 MB; build data into
the script. The visual redraws whenever the chat is shown again, so derive
everything from the code, not from earlier clicks.

## The kit

Already loaded before your fragment, so scripts can use it as they parse:

- **sketch(svg, { seed })**: hand-drawn shapes on an \`<svg>\`, in the
  Excalidraw register (rough strokes, Virgil handwriting). Give the svg a
  viewBox from its own width (\`svg.clientWidth\`) and a height, then draw:
  - \`box(x, y, w, h, { label, icon, color, muted, dashed, tooltip })\`
  - \`diamond(cx, cy, w, h, { label, ... })\` for decisions
  - \`ellipse(cx, cy, w, h, { label, ... })\`
  - \`arrow([[x1, y1], [x2, y2], ...], { label, color, muted, dashed, head: "end" | "both" | false, labelDy })\`:
    two points are straight, more bend through them
  - \`line(x1, y1, x2, y2, { stroke, dashed })\`, \`text(x, y, value, { anchor, size, muted })\`,
    \`icon(cx, cy, name, { size, color })\`
  - \`clear()\` before redrawing; the same seed redraws the same strokes.
  Labels wrap inside their shape. \`muted\` greys a shape out: use it for the
  path not taken. Colours are any CSS colour, variables included.
- **Lucide icons**: \`<i data-lucide="calendar-check"></i>\` in HTML, or
  \`icon:\` in sketch shapes, by Lucide name.
- **Classes** for HTML around the drawing: \`viz-stack\` (vertical rhythm),
  \`viz-row\`, \`viz-grid\`, \`viz-controls\`, \`card\`, \`viz-stat\` with
  \`viz-stat-value\`, \`viz-badge\`, \`btn\` (\`aria-pressed="true"\` or
  \`btn-primary\` marks the chosen one), \`btn-ghost\`, \`nav\` with \`nav-link\`,
  \`form-label\`, \`form-control\`, \`form-select\`, \`form-range\`, \`form-check\`,
  \`progress\` with \`progress-bar\`, \`table\`, \`text-small\`, \`text-muted\`,
  \`tabular-nums\`, \`sr-only\`, and \`sketch\` (handwriting on any element).
- **Tabs**: \`role="tablist"\` with \`role="tab" aria-controls="panel-id"\`
  buttons switch their \`role="tabpanel"\` panels on their own.
- **Tooltips**: \`data-tooltip="..."\` on any element, sketch shapes too.
- **Theme variables**: \`--foreground\`, \`--muted-foreground\`, \`--background\`,
  \`--card\`, \`--muted\`, \`--border\`, \`--primary\`, \`--primary-foreground\`,
  and series colours \`--viz-series-1\` to \`--viz-series-6\` for categories.
  Use them, never fixed colours, so the visual reads in light and dark.

## Making it good

- Show the idea, not decoration: a flow's steps, a sequence's messages in
  order, a comparison's real numbers. Short labels, one to four words.
- Make it interactive when there is more than one case: a control that
  switches the case and redraws, as below. Mark the chosen control with
  \`aria-pressed\` and say the change in an \`aria-live\` line for screen readers.
- Fit the width you are given: compute positions from \`svg.clientWidth\` and
  redraw in a \`ResizeObserver\`. The chat is about 600 to 900px wide.
- Give each \`<svg>\` \`role="img"\` and an \`aria-label\` that says what it shows.
- Keep ids unique by prefixing them; scope script to the fragment's root.
- Charts: plain bars and lines drawn with sketch shapes or SVG read best;
  label values directly rather than with a legend where you can.

## Example

An order-tracking workflow and its sequence, switching between two outcomes:

${FENCE}visual
${VISUAL_EXAMPLE}
${FENCE}
`;

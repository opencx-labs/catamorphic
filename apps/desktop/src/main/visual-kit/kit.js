// The visual kit's runtime (ADR 0386), loaded in the <head> of an agent's
// fragment's sandboxed, opaque-origin frame, so the fragment's own scripts
// can draw with it as the page parses. It reports the frame's height to Work,
// draws Lucide icons, gives tabs and tooltips their behaviour, hands links
// to Work, and offers `sketch(svg)`: hand-drawn shapes over rough.js.
(() => {
  const post = (message) => window.parent.postMessage(message, "*");

  // --- Height: the host sizes the frame to its content. ---
  let lastHeight = 0;
  const reportHeight = () => {
    // The root's own box: scrollHeight never drops below the frame's
    // current height, so a visual that shrinks would keep its old size.
    const height = Math.ceil(
      document.documentElement.getBoundingClientRect().height,
    );
    if (height === lastHeight) return;
    lastHeight = height;
    post({ type: "work-visual:size", height });
  };
  window.addEventListener("load", reportHeight);

  // --- Theme: resolve a CSS colour (variables included) for SVG and canvas. ---
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.documentElement.append(probe);
  const color = (value) => {
    if (!value) return "currentColor";
    probe.style.color = "";
    probe.style.color = value;
    return getComputedStyle(probe).color || value;
  };
  /** A colour at an opacity, for soft fills. */
  const soft = (value, alpha) => {
    const resolved = color(value);
    const match = resolved.match(/rgba?\(([^)]+)\)/);
    if (!match) return resolved;
    const [r, g, b] = match[1].split(/[\s,/]+/).filter(Boolean);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  };

  // --- Icons ---
  const pascal = (name) =>
    String(name)
      .split(/[-_\s]+/)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("");
  const drawIcons = () => {
    if (!window.lucide) return;
    window.lucide.createIcons({
      attrs: { width: "1.15em", height: "1.15em", "stroke-width": 2 },
    });
  };
  /** An icon as an SVG element, or null for an unknown name. */
  const iconElement = (name, size = 16) => {
    const node = window.lucide?.icons?.[pascal(name)];
    if (!node) return null;
    const svg = window.lucide.createElement(node);
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    return svg;
  };

  // --- Tabs: role="tab" buttons switch their role="tabpanel". ---
  document.addEventListener("click", (event) => {
    const tab = event.target.closest?.('[role="tab"]');
    if (!tab || tab.disabled) return;
    const list = tab.closest('[role="tablist"]');
    if (!list) return;
    for (const other of list.querySelectorAll('[role="tab"]')) {
      const selected = other === tab;
      other.classList.toggle("active", selected);
      other.setAttribute("aria-selected", String(selected));
      const panel = document.getElementById(
        other.getAttribute("aria-controls"),
      );
      if (
        panel &&
        other.getAttribute("aria-controls") !==
          tab.getAttribute("aria-controls")
      )
        panel.hidden = !selected;
    }
    const panel = document.getElementById(tab.getAttribute("aria-controls"));
    if (panel) panel.hidden = false;
  });

  // --- Links: the frame never navigates; Work opens the page. ---
  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href]");
    if (!link) return;
    event.preventDefault();
    const url = link.href;
    if (/^https?:/i.test(url)) post({ type: "work-visual:open", url });
  });

  // --- Tooltips: [data-tooltip] on hover and focus. ---
  let tip = null;
  const showTip = (target) => {
    const text = target.getAttribute("data-tooltip");
    if (!text) return;
    tip ??= Object.assign(document.createElement("div"), {
      className: "kit-tooltip",
      role: "tooltip",
    });
    tip.textContent = text;
    document.body.append(tip);
    const box = target.getBoundingClientRect();
    const width = tip.offsetWidth;
    const left = Math.max(
      4,
      Math.min(innerWidth - width - 4, box.left + box.width / 2 - width / 2),
    );
    const above = box.top - tip.offsetHeight - 6;
    tip.style.left = `${left}px`;
    tip.style.top = `${above > 4 ? above : box.bottom + 6}px`;
  };
  const hideTip = () => tip?.remove();
  for (const [on, off] of [
    ["pointerover", "pointerout"],
    ["focusin", "focusout"],
  ]) {
    document.addEventListener(on, (event) => {
      const target = event.target.closest?.("[data-tooltip]");
      if (target) showTip(target);
    });
    document.addEventListener(off, (event) => {
      if (event.target.closest?.("[data-tooltip]")) hideTip();
    });
  }

  // --- Sketch: hand-drawn shapes on an <svg>, Excalidraw's register. ---
  const SVG = "http://www.w3.org/2000/svg";
  const make = (tag, attrs = {}) => {
    const element = document.createElementNS(SVG, tag);
    for (const [key, value] of Object.entries(attrs))
      if (value !== undefined && value !== null)
        element.setAttribute(key, String(value));
    return element;
  };
  const measure = document.createElement("canvas").getContext("2d");
  const fontSize = () =>
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
    14;
  /** Words wrapped to a width, in the sketch font. */
  const wrap = (text, width, size) => {
    measure.font = `${size}px Virgil, cursive`;
    const lines = [];
    let line = "";
    for (const word of String(text).split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && measure.measureText(next).width > width) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    if (line) lines.push(line);
    return lines;
  };

  /**
   * sketch(svg, options): a drawer for hand-drawn diagrams on `svg`.
   * Shapes take CSS colours (variables too). Each call returns its <g>.
   */
  window.sketch = (svg, options = {}) => {
    if (!window.rough) throw new Error("The sketch kit did not load.");
    const rc = window.rough.svg(svg);
    let seed = options.seed ?? 7;
    const base = (extra = {}) => ({
      seed: seed++,
      roughness: options.roughness ?? 1.1,
      bowing: 1,
      strokeWidth: 1.6,
      stroke: color(extra.stroke ?? "var(--foreground)"),
      fillStyle: extra.fillStyle ?? "solid",
      fill: extra.fill === undefined ? undefined : extra.fill,
      strokeLineDash: extra.dashed ? [7, 6] : undefined,
    });
    const tone = (opts) => {
      const accent = opts.color ?? "var(--viz-series-1)";
      if (opts.muted)
        return {
          stroke: soft("var(--muted-foreground)", 0.55),
          fill: soft("var(--muted-foreground)", 0.08),
          text: "var(--muted-foreground)",
        };
      return {
        stroke: color(opts.stroke ?? accent),
        fill: opts.fill ?? soft(accent, opts.active === false ? 0.08 : 0.16),
        text: opts.textColor ?? "var(--foreground)",
      };
    };
    const group = (children, opts) => {
      const g = make("g", {
        class: opts.className,
        "data-tooltip": opts.tooltip,
        opacity: opts.opacity,
      });
      for (const child of children) if (child) g.append(child);
      svg.append(g);
      return g;
    };
    /** A label (and optional icon) centred in a box. */
    const label = (cx, cy, width, opts, colorValue) => {
      const children = [];
      const size = opts.size ?? fontSize() * 1.05;
      const lines = opts.label ? wrap(opts.label, width - 16, size) : [];
      const lineHeight = size * 1.25;
      const iconSize = opts.icon ? size * 1.25 : 0;
      const gap = opts.icon && lines.length ? size * 0.4 : 0;
      const total = iconSize + gap + lines.length * lineHeight;
      let y = cy - total / 2;
      if (opts.icon) {
        const icon = iconElement(opts.icon, iconSize);
        if (icon) {
          const holder = make("svg", {
            x: cx - iconSize / 2,
            y,
            width: iconSize,
            height: iconSize,
            viewBox: "0 0 24 24",
            color: color(colorValue),
            overflow: "visible",
          });
          for (const child of [...icon.childNodes]) holder.append(child);
          for (const name of [
            "fill",
            "stroke",
            "stroke-width",
            "stroke-linecap",
            "stroke-linejoin",
          ])
            holder.setAttribute(name, icon.getAttribute(name) ?? "");
          children.push(holder);
        }
        y += iconSize + gap;
      }
      for (const line of lines) {
        const text = make("text", {
          x: cx,
          y: y + lineHeight * 0.78,
          "text-anchor": "middle",
          class: "sketch-label",
          "font-size": size,
          fill: color(colorValue),
        });
        text.textContent = line;
        children.push(text);
        y += lineHeight;
      }
      return children;
    };
    const arrowHead = (x, y, angle, size, stroke) => {
      const spread = Math.PI / 7;
      const left = [
        x - size * Math.cos(angle - spread),
        y - size * Math.sin(angle - spread),
      ];
      const right = [
        x - size * Math.cos(angle + spread),
        y - size * Math.sin(angle + spread),
      ];
      return [
        rc.line(left[0], left[1], x, y, base({ stroke })),
        rc.line(right[0], right[1], x, y, base({ stroke })),
      ];
    };
    const api = {
      /** A rounded box with a centred label and optional icon. */
      box(x, y, w, h, opts = {}) {
        const t = tone(opts);
        const r = Math.min(opts.radius ?? 12, w / 4, h / 4);
        const path = `M${x + r},${y} L${x + w - r},${y} Q${x + w},${y} ${x + w},${y + r} L${x + w},${y + h - r} Q${x + w},${y + h} ${x + w - r},${y + h} L${x + r},${y + h} Q${x},${y + h} ${x},${y + h - r} L${x},${y + r} Q${x},${y} ${x + r},${y} Z`;
        return group(
          [
            rc.path(path, base({ ...opts, stroke: t.stroke, fill: t.fill })),
            ...label(x + w / 2, y + h / 2, w, opts, t.text),
          ],
          opts,
        );
      },
      /** A decision diamond centred on (cx, cy). */
      diamond(cx, cy, w, h, opts = {}) {
        const t = tone(opts);
        return group(
          [
            rc.polygon(
              [
                [cx, cy - h / 2],
                [cx + w / 2, cy],
                [cx, cy + h / 2],
                [cx - w / 2, cy],
              ],
              base({ ...opts, stroke: t.stroke, fill: t.fill }),
            ),
            ...label(cx, cy, w * 0.7, opts, t.text),
          ],
          opts,
        );
      },
      /** An ellipse centred on (cx, cy). */
      ellipse(cx, cy, w, h, opts = {}) {
        const t = tone(opts);
        return group(
          [
            rc.ellipse(
              cx,
              cy,
              w,
              h,
              base({ ...opts, stroke: t.stroke, fill: t.fill }),
            ),
            ...label(cx, cy, w * 0.8, opts, t.text),
          ],
          opts,
        );
      },
      /**
       * An arrow along points [[x, y], ...]: two points are straight, more
       * bend through them. `label` sits at the middle; `head: "both"`,
       * false, or "end" (the default).
       */
      arrow(points, opts = {}) {
        const stroke = opts.muted
          ? soft("var(--muted-foreground)", 0.6)
          : (opts.stroke ?? opts.color ?? "var(--foreground)");
        const children = [
          points.length > 2
            ? rc.curve(points, base({ ...opts, stroke }))
            : rc.line(
                points[0][0],
                points[0][1],
                points[1][0],
                points[1][1],
                base({ ...opts, stroke }),
              ),
        ];
        const size = opts.headSize ?? 10;
        const [ax, ay] = points[points.length - 2];
        const [bx, by] = points[points.length - 1];
        if (opts.head !== false)
          children.push(
            ...arrowHead(bx, by, Math.atan2(by - ay, bx - ax), size, stroke),
          );
        if (opts.head === "both") {
          const [cx, cy] = points[1];
          const [dx, dy] = points[0];
          children.push(
            ...arrowHead(dx, dy, Math.atan2(dy - cy, dx - cx), size, stroke),
          );
        }
        if (opts.label) {
          const middle = points[Math.floor((points.length - 1) / 2)];
          const next = points[Math.floor((points.length - 1) / 2) + 1];
          const text = make("text", {
            x: (middle[0] + next[0]) / 2 + (opts.labelDx ?? 0),
            y: (middle[1] + next[1]) / 2 + (opts.labelDy ?? -8),
            "text-anchor": "middle",
            class: "sketch-label",
            "font-size": opts.size ?? fontSize() * 0.95,
            fill: color(
              opts.muted ? "var(--muted-foreground)" : "var(--foreground)",
            ),
          });
          text.textContent = opts.label;
          children.push(text);
        }
        return group(children, opts);
      },
      /** A plain hand-drawn line. */
      line(x1, y1, x2, y2, opts = {}) {
        return group([rc.line(x1, y1, x2, y2, base(opts))], opts);
      },
      /** Text in the sketch font. `anchor`: start, middle (default), end. */
      text(x, y, value, opts = {}) {
        const text = make("text", {
          x,
          y,
          "text-anchor": opts.anchor ?? "middle",
          class: "sketch-label",
          "font-size": opts.size ?? fontSize() * 1.05,
          fill: color(
            opts.muted
              ? "var(--muted-foreground)"
              : (opts.color ?? "var(--foreground)"),
          ),
        });
        text.textContent = value;
        return group([text], opts);
      },
      /** An icon by Lucide name, centred on (cx, cy). */
      icon(cx, cy, name, opts = {}) {
        return group(
          label(
            cx,
            cy,
            0,
            { icon: name, size: (opts.size ?? 20) / 1.25 },
            opts.color ?? "var(--foreground)",
          ),
          opts,
        );
      },
      /** Remove everything drawn, keeping the seed so redraws match. */
      clear() {
        seed = options.seed ?? 7;
        for (const child of [...svg.childNodes])
          if (!(child.nodeName === "title" || child.nodeName === "desc"))
            child.remove();
      },
      /** The colour helpers, for shapes drawn with `rough` directly. */
      color,
      soft,
      rough: rc,
    };
    return api;
  };
  window.kit = { color, soft, icon: iconElement, drawIcons, reportHeight };

  const start = () => {
    drawIcons();
    reportHeight();
  };
  document.addEventListener("DOMContentLoaded", () => {
    new ResizeObserver(reportHeight).observe(document.body);
    new MutationObserver(() => {
      if (document.querySelector("i[data-lucide]")) drawIcons();
      reportHeight();
    }).observe(document.body, { childList: true, subtree: true });
    start();
    document.fonts?.ready.then(start);
  });

  window.addEventListener("error", (event) =>
    post({ type: "work-visual:error", message: String(event.message ?? "") }),
  );
})();

/**
 * A complete inline visual (ADR 0386): an order-tracking workflow and its
 * sequence, drawn with the sketch kit, switching between two outcomes.
 * The visualize skill shows it as the worked example, and the e2e fake
 * agent answers with it, so the example is the one Work is tested on.
 */
export const VISUAL_EXAMPLE = `<div id="order-flow" class="viz-stack">
  <div class="viz-row">
    <h2>Workflow</h2>
    <div class="viz-controls" role="group" aria-label="Order lookup result">
      <button type="button" class="btn" data-eta="yes" aria-pressed="false">ETA available</button>
      <button type="button" class="btn" data-eta="no" aria-pressed="true">ETA missing</button>
    </div>
  </div>
  <svg class="flow" role="img" aria-label="Order tracking workflow"></svg>
  <hr>
  <h2>Sequence</h2>
  <svg class="sequence" role="img" aria-label="Order tracking messages in order"></svg>
  <p class="sr-only" aria-live="polite"></p>
</div>
<script>
  (() => {
    const root = document.getElementById("order-flow");
    const flow = root.querySelector(".flow");
    const sequence = root.querySelector(".sequence");
    const status = root.querySelector("[aria-live]");
    let eta = false;

    const drawFlow = () => {
      const w = flow.clientWidth;
      const h = 220;
      flow.setAttribute("viewBox", \`0 0 \${w} \${h}\`);
      flow.style.height = h + "px";
      const s = sketch(flow);
      s.clear();
      const bw = Math.min(150, (w - 80) / 4.6);
      const bh = 74;
      const y = 110;
      const xs = [0, 1, 2, 3].map((i) => 6 + i * (bw + (w - 12 - bw * 4) / 3));
      s.box(xs[0], y - bh / 2, bw, bh, { label: "Ask about order", icon: "message-circle" });
      s.box(xs[1], y - bh / 2, bw, bh, { label: "Look up order", icon: "package-search" });
      s.diamond(xs[2] + bw / 2, y, bw * 0.95, 96, { label: "ETA known?" });
      s.box(xs[3], y - 98, bw, bh, { label: "Share ETA", icon: "calendar-check", muted: !eta });
      s.box(xs[3], y + 24, bw, bh, { label: "Hand off to team", icon: "headset", muted: eta });
      s.arrow([[xs[0] + bw + 4, y], [xs[1] - 6, y]], { color: "var(--viz-series-1)" });
      s.arrow([[xs[1] + bw + 4, y], [xs[2] + 2, y]], { color: "var(--viz-series-1)" });
      s.arrow([[xs[2] + bw / 2, y - 48], [xs[2] + bw / 2 + 8, y - 61], [xs[3] - 6, y - 61]], {
        label: "Yes", muted: !eta, color: "var(--viz-series-1)",
      });
      s.arrow([[xs[2] + bw / 2, y + 48], [xs[2] + bw / 2 + 8, y + 61], [xs[3] - 6, y + 61]], {
        label: "No", muted: eta, color: "var(--viz-series-1)", labelDy: 18,
      });
    };

    const drawSequence = () => {
      const w = sequence.clientWidth;
      const steps = eta
        ? [[0, 1, "Where's order #4821?"], [1, 2, "Get order #4821"], [2, 1, "ETA: Thursday", true], [1, 0, "Arrives Thursday.", true]]
        : [[0, 1, "Where's order #4821?"], [1, 2, "Get order #4821"], [2, 1, "No ETA yet", true], [1, 3, "Hand off with history"], [3, 0, "I'll check with the carrier.", true]];
      const top = 34;
      const gap = 52;
      const h = top + 28 + steps.length * gap;
      sequence.setAttribute("viewBox", \`0 0 \${w} \${h}\`);
      sequence.style.height = h + "px";
      const s = sketch(sequence, { seed: 21 });
      s.clear();
      const actors = [["Customer", "user-round"], ["OpenCX AI", "bot"], ["Orders API", "database"], ["Support", "headset"]];
      const x = actors.map((_, i) => (w / actors.length) * (i + 0.5));
      actors.forEach(([name, icon], i) => {
        const idle = !eta ? false : i === 3;
        s.icon(x[i] - 48, 16, icon, { size: 18, color: idle ? "var(--muted-foreground)" : "var(--foreground)" });
        s.text(x[i] + 8, 22, name, { muted: idle });
        s.line(x[i], top, x[i], h - 4, { dashed: true, stroke: "var(--border)" });
      });
      steps.forEach(([from, to, text, reply], i) => {
        const y = top + 34 + i * gap;
        const dir = to > from ? 1 : -1;
        s.arrow([[x[from] + dir * 6, y], [x[to] - dir * 6, y]], {
          label: text, dashed: Boolean(reply), color: "var(--viz-series-1)",
        });
      });
    };

    const draw = () => {
      for (const button of root.querySelectorAll("[data-eta]"))
        button.setAttribute("aria-pressed", String((button.dataset.eta === "yes") === eta));
      drawFlow();
      drawSequence();
      status.textContent = eta ? "ETA available: the AI shares the date." : "ETA missing: the AI hands off to support.";
    };
    root.addEventListener("click", (event) => {
      const button = event.target.closest("[data-eta]");
      if (!button) return;
      eta = button.dataset.eta === "yes";
      draw();
    });
    new ResizeObserver(draw).observe(root);
  })();
</script>`;

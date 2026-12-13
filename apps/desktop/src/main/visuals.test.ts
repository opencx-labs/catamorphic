import { describe, expect, it } from "vitest";
import { VISUAL_CSP, visualDocument, visualTheme } from "./visuals.js";

describe("visual theme", () => {
  it("keeps known keys with colour values and drops the rest", () => {
    expect(
      visualTheme({
        foreground: "rgb(20, 20, 20)",
        primary: "oklch(0.6 0.1 200 / 50%)",
        "color-scheme": "dark",
        border: "red; } body { display: none",
        background: "url(https://example.com/x.png)",
        ring: "</style><script>alert(1)</script>",
        unknown: "#fff",
      }),
    ).toEqual({
      foreground: "rgb(20, 20, 20)",
      primary: "oklch(0.6 0.1 200 / 50%)",
      "color-scheme": "dark",
    });
    expect(visualTheme(null)).toEqual({});
    expect(visualTheme("blue")).toEqual({});
  });

  it("loads only the kit and allows no network", () => {
    const html = visualDocument({ source: "<p>hi</p>", theme: {} });
    const sources = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources)
      expect(source).toMatch(/^work-guest:\/\/visual-kit\//);
    expect(VISUAL_CSP).toContain("connect-src 'none'");
    expect(VISUAL_CSP).toContain("form-action 'none'");
    // The kit loads before the fragment, so its scripts can draw as they parse.
    expect(html.indexOf("kit.js")).toBeLessThan(html.indexOf("<p>hi</p>"));
  });
});

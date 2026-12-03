import { expect, it } from "vitest";
import { resolveTheme } from "../../main/theme.js";
import { pageThemeCss } from "./page-theme.js";

it("gives pages the theme's accent for selection and find matches", () => {
  const css = pageThemeCss(
    resolveTheme({
      selection: "light",
      overrides: { accent: "oklch(0.6 0.2 250)", "accent-fg": "#fafafa" },
    }),
  );
  expect(css).toContain(
    "::selection { background-color: oklch(from oklch(0.6 0.2 250) clamp(0.5, l, 0.65) c h / 0.3); }",
  );
  expect(css).toContain(
    "::search-text { background-color: oklch(from oklch(0.6 0.2 250) clamp(0.5, l, 0.65) c h / 0.35); color: inherit; }",
  );
  expect(css).toContain(
    "::search-text:current { background-color: oklch(from oklch(0.6 0.2 250) clamp(0.5, l, 0.65) c h); color: #fafafa; }",
  );
});

it("keeps a white or black accent's selection visible on any page", () => {
  // A white accent tinted nothing on a white page (Gmail), a black one
  // nothing on a black page: the page accent's lightness stays mid-range.
  for (const accent of ["#ffffff", "#000000"]) {
    const css = pageThemeCss(
      resolveTheme({ selection: "dark", overrides: { accent } }),
    );
    expect(css).toContain(
      `::selection { background-color: oklch(from ${accent} clamp(0.5, l, 0.65) c h / 0.3); }`,
    );
    expect(css).not.toContain("color-mix");
  }
});

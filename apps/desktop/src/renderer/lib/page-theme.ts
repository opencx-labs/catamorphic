import type { ResolvedTheme } from "./desktop-api.js";

/**
 * The accent as a page can show it: its hue and chroma, with its lightness
 * kept between 0.5 and 0.65 (OKLCH). A page may be white or black whatever
 * the theme, so an accent that suits the app can vanish on a page: a white
 * accent tints nothing on white (Gmail), a black one nothing on black.
 * Within that band a tint shows on both. Most presets' accents already lie
 * in or near it and keep their color; the pastel ones (Catppuccin Frappé,
 * Macchiato and Mocha, Nord, Rosé Pine) darken, which shows on white pages.
 */
const pageAccent = (color: string, alpha?: number) =>
  `oklch(from ${color} clamp(0.5, l, 0.65) c h${
    alpha === undefined ? "" : ` / ${alpha}`
  })`;

/**
 * What a web page borrows from the theme, injected into every page's
 * document: selected text and find-in-page matches take the accent, as
 * the app's own selection does, instead of the system highlight and
 * Chromium's yellow and orange. Injected ahead of the page's own styles
 * (preload/webview.ts) and in a cascade layer of its own, the first and so
 * the weakest, so a page that styles its selection keeps it, from a layer
 * (Tailwind's utilities) or not. Chromium paints its find results through
 * `::search-text`; the current match is solid, in the accent's foreground,
 * which reads on that middle lightness whether it is dark or light.
 * Theme colors are validated CSS colors (main/theme.ts), so they cannot
 * leave their declaration.
 */
export function pageThemeCss(theme: ResolvedTheme): string {
  const { accent, "accent-fg": accentFg } = theme.colors;
  return [
    "@layer {",
    `  ::selection { background-color: ${pageAccent(accent, 0.3)}; }`,
    `  ::search-text { background-color: ${pageAccent(accent, 0.35)}; color: inherit; }`,
    `  ::search-text:current { background-color: ${pageAccent(accent)}; color: ${accentFg}; }`,
    "}",
  ].join("\n");
}

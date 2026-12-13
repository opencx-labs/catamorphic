import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import kitCss from "./visual-kit/kit.css?raw";
import kitJs from "./visual-kit/kit.js?raw";

/**
 * An agent's inline visual (ADR 0386): the HTML fragment of a reply's
 * ```visual block, served as its own document on the guest origin to a
 * sandboxed, opaque-origin frame. It loads only the visual kit (this
 * origin's `visual-kit/` files): no network, no API, no credentials.
 */

/** The largest fragment Work draws; a bigger one stays a code block. */
export const VISUAL_MAX_BYTES = 1_000_000;

export const VISUAL_KIT_ORIGIN = "work-guest://visual-kit";

/** The theme variables a visual reads, as Work's renderer resolves them. */
export const VISUAL_THEME_KEYS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "border",
  "input",
  "ring",
  "blue",
  "orange",
  "green",
  "red",
  "purple",
  "yellow",
  "color-scheme",
] as const;

export type VisualTheme = Partial<
  Record<(typeof VISUAL_THEME_KEYS)[number], string>
>;

/** A colour or keyword a theme may carry: nothing that ends a declaration. */
const SAFE_VALUE = /^[#a-zA-Z0-9(),.%\s/-]{1,80}$/;

/** The known keys with safe values; anything else is dropped. */
export function visualTheme(raw: unknown): VisualTheme {
  if (!raw || typeof raw !== "object") return {};
  const theme: VisualTheme = {};
  for (const key of VISUAL_THEME_KEYS) {
    const value: unknown = Reflect.get(raw, key);
    if (typeof value === "string" && SAFE_VALUE.test(value))
      theme[key] = value.trim();
  }
  return theme;
}

export const VISUAL_CSP = [
  "default-src 'none'",
  // The fragment's own inline scripts and styles, and the kit's files.
  `script-src 'unsafe-inline' ${VISUAL_KIT_ORIGIN}`,
  `style-src 'unsafe-inline' ${VISUAL_KIT_ORIGIN}`,
  `font-src ${VISUAL_KIT_ORIGIN} data:`,
  "img-src data: blob:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** The document a fragment is drawn in. */
export function visualDocument(input: {
  source: string;
  theme: VisualTheme;
}): string {
  const variables = Object.entries(input.theme)
    .map(([key, value]) => `--${key}: ${value};`)
    .join(" ");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${VISUAL_KIT_ORIGIN}/kit.css">
<style>:root { ${variables} }</style>
<script src="${VISUAL_KIT_ORIGIN}/rough.js"></script>
<script src="${VISUAL_KIT_ORIGIN}/lucide.js"></script>
<script src="${VISUAL_KIT_ORIGIN}/kit.js"></script>
</head>
<body>
${input.source}
</body>
</html>`;
}

const packageRequire = createRequire(import.meta.url);

/** The kit's files by name: its own, and the libraries it draws with. */
const KIT_FILES: Record<
  string,
  { type: string; load: () => Promise<string | Uint8Array> }
> = {
  "kit.css": { type: "text/css", load: async () => kitCss },
  "kit.js": { type: "text/javascript", load: async () => kitJs },
  "rough.js": {
    type: "text/javascript",
    load: () =>
      readFile(packageRequire.resolve("roughjs/bundled/rough.js"), "utf8"),
  },
  "lucide.js": {
    type: "text/javascript",
    load: () =>
      readFile(packageRequire.resolve("lucide/dist/umd/lucide.min.js"), "utf8"),
  },
  "virgil.woff2": {
    type: "font/woff2",
    load: async () =>
      new Uint8Array(
        await readFile(
          packageRequire.resolve(
            "@fontsource/virgil/files/virgil-latin-400-normal.woff2",
          ),
        ),
      ),
  },
};

const kitCache = new Map<string, Promise<string | Uint8Array>>();

/** A kit file's response, or a 404 for any other name. */
export async function visualKitResponse(name: string): Promise<Response> {
  const file = KIT_FILES[name];
  if (!file) return new Response(null, { status: 404 });
  let body = kitCache.get(name);
  if (!body) {
    body = file.load();
    kitCache.set(name, body);
    body.catch(() => kitCache.delete(name));
  }
  return new Response(await body, {
    headers: {
      "content-type": file.type,
      "x-content-type-options": "nosniff",
      // Opaque-origin frames fetch fonts in CORS mode.
      "access-control-allow-origin": "*",
      "cache-control": "max-age=86400",
    },
  });
}

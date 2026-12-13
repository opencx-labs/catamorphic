import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { desktopApi } from "../lib/desktop-api.js";

/**
 * An agent's inline visual (ADR 0386): a reply's ```visual block, drawn in
 * a sandboxed, opaque-origin frame on the guest origin with the visual kit.
 * The frame reports its height; Work sizes it to fit, and opens the links
 * it hands over. While the reply still streams the block, a placeholder
 * holds its place.
 */

/** Work's tokens, by the name a visual reads them under. */
const THEME_TOKENS: Record<string, string> = {
  background: "var(--color-bg)",
  foreground: "var(--color-fg)",
  card: "var(--color-bg-raised)",
  "card-foreground": "var(--color-fg)",
  popover: "var(--color-bg-raised)",
  "popover-foreground": "var(--color-fg)",
  primary: "var(--color-accent)",
  "primary-foreground": "var(--color-accent-fg)",
  secondary: "var(--color-bg-inset)",
  "secondary-foreground": "var(--color-fg)",
  muted: "var(--color-bg-inset)",
  "muted-foreground": "var(--color-fg-muted)",
  accent: "var(--color-bg-overlay)",
  "accent-foreground": "var(--color-fg)",
  border: "var(--color-border)",
  input: "var(--color-border)",
  ring: "var(--color-accent)",
  blue: "var(--color-info, #3b82f6)",
  orange: "var(--color-warning, #f59e0b)",
  green: "var(--color-success, #10b981)",
  red: "var(--color-danger, #ef4444)",
  purple: "#8b5cf6",
  yellow: "#eab308",
};

/** Work's theme, resolved to plain colours the frame can read. */
function resolveTheme(): Record<string, string> {
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.append(probe);
  const theme: Record<string, string> = {};
  for (const [name, token] of Object.entries(THEME_TOKENS)) {
    probe.style.color = "";
    probe.style.color = token;
    const value = getComputedStyle(probe).color;
    if (value) theme[name] = value;
  }
  probe.remove();
  theme["color-scheme"] =
    document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  return theme;
}

/** Changes whenever the window's theme may have: its root's attributes. */
function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "class", "style"],
  });
  return () => observer.disconnect();
}
const themeKey = () =>
  `${document.documentElement.dataset.theme ?? ""}|${document.documentElement.className}|${document.documentElement.getAttribute("style") ?? ""}`;

const MIN_HEIGHT = 40;
const MAX_HEIGHT = 4000;

export function InlineVisual({
  source,
  complete,
  onOpenLink,
}: {
  source: string;
  /** False while the reply still streams the block. */
  complete: boolean;
  onOpenLink?: (url: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  const theme = useSyncExternalStore(subscribeTheme, themeKey);
  const openLink = useRef(onOpenLink);
  openLink.current = onOpenLink;

  useEffect(() => {
    if (!complete) return;
    let cancelled = false;
    let drawn: string | undefined;
    setFailed(null);
    // Read for its change: a new theme draws the visual again.
    void theme;
    desktopApi
      .visualGuestDocument({ source, theme: resolveTheme() })
      .then((next) => {
        drawn = next;
        if (cancelled) void desktopApi.appGuestClose({ url: next });
        else setUrl(next);
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setFailed(
            error instanceof Error ? error.message : "Could not draw this.",
          );
      });
    return () => {
      cancelled = true;
      if (drawn) void desktopApi.appGuestClose({ url: drawn });
    };
  }, [source, complete, theme]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow)
        return;
      const data: unknown = event.data;
      if (!data || typeof data !== "object") return;
      const type: unknown = Reflect.get(data, "type");
      if (type === "work-visual:size") {
        const next: unknown = Reflect.get(data, "height");
        if (typeof next === "number" && Number.isFinite(next))
          setHeight(Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, next)));
      } else if (type === "work-visual:open") {
        const target: unknown = Reflect.get(data, "url");
        if (typeof target === "string" && /^https?:/i.test(target))
          openLink.current?.(target);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  if (failed)
    return (
      <div
        data-inline-visual="failed"
        className="my-2 rounded-lg border border-border px-3 py-2 text-[13px] text-fg-muted"
      >
        {failed}
      </div>
    );
  return (
    <div
      data-inline-visual={url && height !== null ? "drawn" : "drawing"}
      className="relative my-2 w-full"
      style={{ minHeight: height ?? 120 }}
    >
      {(!url || height === null) && (
        <div className="absolute inset-0 grid place-items-center rounded-lg bg-bg-inset/60 text-[13px] text-fg-muted">
          <span className="animate-pulse">Drawing…</span>
        </div>
      )}
      {url && (
        <iframe
          ref={frame}
          key={url}
          src={url}
          aria-label="Visual"
          // Scripts only: an opaque origin, no forms, popups or navigation
          // of Work's window. The document's own CSP keeps it offline.
          sandbox="allow-scripts"
          className="block w-full border-0 bg-transparent"
          style={{
            height: height ?? 120,
            opacity: height === null ? 0 : 1,
          }}
        />
      )}
    </div>
  );
}

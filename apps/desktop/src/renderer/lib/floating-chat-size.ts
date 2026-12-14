import { useSyncExternalStore } from "react";

/**
 * The floating chat's size, as its person last dragged it: every floating
 * chat shares it, in every window, and it outlives a restart. Unset, the
 * chat keeps its default size (styles.css and the dock's classes).
 */
export interface FloatingChatSize {
  width: number;
  height: number;
}

const KEY = "catamorphic.floating-chat-size";
/** No smaller than a usable composer, or a terminal's 80 columns' half. */
export const FLOATING_CHAT_MIN = { width: 420, height: 260 } as const;

const listeners = new Set<() => void>();
let cached: FloatingChatSize | null | undefined;

function read(): FloatingChatSize | null {
  if (cached !== undefined) return cached;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    cached =
      parsed &&
      typeof parsed === "object" &&
      "width" in parsed &&
      "height" in parsed &&
      typeof parsed.width === "number" &&
      typeof parsed.height === "number"
        ? { width: parsed.width, height: parsed.height }
        : null;
  } catch {
    cached = null;
  }
  return cached;
}

function emit() {
  for (const listener of listeners) listener();
}

/** Sets the size every floating chat takes; null goes back to the default. */
export function setFloatingChatSize(size: FloatingChatSize | null): void {
  cached = size
    ? {
        width: Math.round(Math.max(FLOATING_CHAT_MIN.width, size.width)),
        height: Math.round(Math.max(FLOATING_CHAT_MIN.height, size.height)),
      }
    : null;
  try {
    if (cached) localStorage.setItem(KEY, JSON.stringify(cached));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage full or off: the size holds for this window's life.
  }
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window dragged it.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== KEY) return;
    cached = undefined;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useFloatingChatSize(): FloatingChatSize | null {
  return useSyncExternalStore(subscribe, read, () => null);
}

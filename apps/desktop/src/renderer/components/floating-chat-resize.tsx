import type { PointerEvent as ReactPointerEvent } from "react";
import { setFloatingChatSize } from "../lib/floating-chat-size.js";

type Edge = "top" | "left" | "right" | "top-left" | "top-right";

const EDGES: { edge: Edge; className: string }[] = [
  { edge: "top", className: "inset-x-3 top-0 h-1.5 cursor-ns-resize" },
  { edge: "left", className: "inset-y-3 left-0 w-1.5 cursor-ew-resize" },
  { edge: "right", className: "inset-y-3 right-0 w-1.5 cursor-ew-resize" },
  { edge: "top-left", className: "left-0 top-0 size-3 cursor-nwse-resize" },
  { edge: "top-right", className: "right-0 top-0 size-3 cursor-nesw-resize" },
];

/**
 * The floating chat's edges, to drag its size: the top (it sits on the
 * bottom), the sides and the top corners. Its anchor stays put: centred, a
 * side grows both ways; docked to a side, only the far one shows
 * (styles.css). A double-click goes back to the default size. Every
 * floating chat takes the size ({@link setFloatingChatSize}).
 */
export function FloatingChatResize() {
  const start = (edge: Edge) => (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    const chat = handle.closest<HTMLElement>("[data-floating-chat]");
    const host = chat?.parentElement;
    if (!chat || !host) return;
    event.preventDefault();
    const rect = chat.getBoundingClientRect();
    const room = host.getBoundingClientRect();
    const placement =
      chat
        .closest("[data-dock-placement]")
        ?.getAttribute("data-dock-placement") ?? "center";
    const centre = rect.left + rect.width / 2;
    const sideways = edge !== "top";
    const upward = edge !== "left" && edge !== "right";
    handle.setPointerCapture(event.pointerId);
    // Its own transitions would trail the pointer.
    chat.dataset.resizing = "";
    const move = (moved: PointerEvent) => {
      const width = !sideways
        ? rect.width
        : placement === "left"
          ? moved.clientX - rect.left
          : placement === "right"
            ? rect.right - moved.clientX
            : 2 * Math.abs(moved.clientX - centre);
      const height = upward ? rect.bottom - moved.clientY : rect.height;
      setFloatingChatSize({
        width: Math.min(width, room.width),
        height: Math.min(height, room.height),
      });
    };
    const end = () => {
      delete chat.dataset.resizing;
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };

  return EDGES.map(({ edge, className }) => (
    <div
      key={edge}
      aria-hidden
      data-resize-edge={edge}
      data-testid={`floating-chat-resize-${edge}`}
      onPointerDown={start(edge)}
      onDoubleClick={() => setFloatingChatSize(null)}
      className={`absolute z-40 touch-none ${className}`}
    />
  ));
}

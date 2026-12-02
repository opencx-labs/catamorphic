import {
  CHAT_ICON_COLORS,
  type ChatIconColor,
  parseChatIcon,
} from "../../shared/chat-icons.js";

/**
 * The hues a chat's tab group wears in the strip: the chat icons' colours
 * without their gray, so no group reads as the strip's own chrome.
 */
export const TAB_GROUP_COLORS = [
  "blue",
  "green",
  "purple",
  "orange",
  "teal",
  "yellow",
  "red",
] as const satisfies readonly ChatIconColor[];

export type TabGroupColor = (typeof TAB_GROUP_COLORS)[number];

/** The CSS colour a group's eyebrow and chevrons are drawn in. */
export function tabGroupColorValue(color: TabGroupColor): string {
  return CHAT_ICON_COLORS[color];
}

/** The colour at a place in the cycle, going round past its end. */
function colorAt(index: number): TabGroupColor {
  return (
    TAB_GROUP_COLORS[index % TAB_GROUP_COLORS.length] ?? TAB_GROUP_COLORS[0]
  );
}

function isGroupColor(color: ChatIconColor): color is TabGroupColor {
  return TAB_GROUP_COLORS.some((entry) => entry === color);
}

/** A chat's own hue: the same one every time, wherever its group sits. */
function hashedColor(id: string): TabGroupColor {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index++) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return colorAt(hash >>> 0);
}

/**
 * Each group's colour. A chat the agent gave a coloured icon wears that
 * colour; any other wears a hue of its own, kept while it lives. Groups
 * never share a colour while there are colours to go round: one whose
 * colour is taken wears the next free one. Chats with an icon colour claim
 * first, then the rest, each in the order given.
 */
export function tabGroupColors(
  groups: readonly { id: string; chatIcon?: string | null }[],
): Map<string, TabGroupColor> {
  const preferred = groups.map((group) => {
    const icon = parseChatIcon(group.chatIcon)?.color;
    return icon && isGroupColor(icon)
      ? { id: group.id, color: icon, chosen: true }
      : { id: group.id, color: hashedColor(group.id), chosen: false };
  });
  const colors = new Map<string, TabGroupColor>();
  const taken = new Set<TabGroupColor>();
  for (const group of [
    ...preferred.filter((entry) => entry.chosen),
    ...preferred.filter((entry) => !entry.chosen),
  ]) {
    if (taken.size === TAB_GROUP_COLORS.length) taken.clear();
    const start = TAB_GROUP_COLORS.indexOf(group.color);
    const color =
      Array.from({ length: TAB_GROUP_COLORS.length }, (_, step) =>
        colorAt(start + step),
      ).find((candidate) => !taken.has(candidate)) ?? group.color;
    taken.add(color);
    colors.set(group.id, color);
  }
  return colors;
}

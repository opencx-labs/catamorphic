import { describe, expect, it } from "vitest";
import { TAB_GROUP_COLORS, tabGroupColors } from "./tab-group-colors.js";

describe("tabGroupColors", () => {
  it("gives every group a colour of its own", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const colors = tabGroupColors(ids.map((id) => ({ id })));
    expect([...colors.keys()]).toEqual(ids);
    expect(new Set(colors.values()).size).toBe(ids.length);
  });

  it("keeps a group's colour as other groups come and go", () => {
    const alone = tabGroupColors([{ id: "kept" }]).get("kept");
    const among = tabGroupColors([{ id: "kept" }, { id: "other" }]).get("kept");
    expect(among).toBe(alone);
  });

  it("wears the colour the agent gave the chat's icon", () => {
    const colors = tabGroupColors([
      { id: "a", chatIcon: "rocket:teal" },
      { id: "b", chatIcon: "bug:red" },
    ]);
    expect(colors.get("a")).toBe("teal");
    expect(colors.get("b")).toBe("red");
  });

  it("lets an icon's colour win over a chat that only hashed to it", () => {
    const hashed = tabGroupColors([{ id: "plain" }]).get("plain");
    const colors = tabGroupColors([
      { id: "plain" },
      { id: "iconed", chatIcon: `star:${hashed}` },
    ]);
    expect(colors.get("iconed")).toBe(hashed);
    expect(colors.get("plain")).not.toBe(hashed);
  });

  it("ignores a gray or unknown icon colour", () => {
    const plain = tabGroupColors([{ id: "x" }]).get("x");
    expect(tabGroupColors([{ id: "x", chatIcon: "star:gray" }]).get("x")).toBe(
      plain,
    );
    expect(tabGroupColors([{ id: "x", chatIcon: "nope:blue" }]).get("x")).toBe(
      plain,
    );
  });

  it("goes round the colours again once every one is worn", () => {
    const ids = Array.from(
      { length: TAB_GROUP_COLORS.length + 2 },
      (_, index) => `g${index}`,
    );
    const colors = tabGroupColors(ids.map((id) => ({ id })));
    expect(colors.size).toBe(ids.length);
    const first = ids
      .slice(0, TAB_GROUP_COLORS.length)
      .map((id) => colors.get(id));
    expect(new Set(first).size).toBe(TAB_GROUP_COLORS.length);
  });
});

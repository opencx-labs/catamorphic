import { describe, expect, it } from "vitest";
import { customThemeId, nextCustomLabel } from "./custom-themes.js";

describe("custom theme names", () => {
  it("makes an id from the name that clears presets and kept themes", () => {
    expect(customThemeId("Sunset Glow!", new Set())).toBe("my-sunset-glow");
    expect(customThemeId("Café", new Set())).toBe("my-cafe");
    expect(customThemeId("  ", new Set())).toBe("my-theme");
    expect(customThemeId("Sea", new Set(["my-sea", "my-sea-2"]))).toBe(
      "my-sea-3",
    );
  });

  it("numbers the default name past the ones taken", () => {
    expect(nextCustomLabel([])).toBe("Custom theme");
    expect(
      nextCustomLabel([{ label: "Custom theme" }, { label: "Custom theme 2" }]),
    ).toBe("Custom theme 3");
  });
});

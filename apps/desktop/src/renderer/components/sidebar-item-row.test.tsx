// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { moveFocusAsApp } from "../lib/app-focus.js";
import { SidebarItemRow } from "./sidebar-item-row.js";
import { SIDEBAR_PREVIEW_DELAY_MS } from "./sidebar-preview";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const roots: Root[] = [];
const containers: HTMLElement[] = [];

afterEach(() => {
  vi.useRealTimers();
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  for (const container of containers.splice(0)) container.remove();
});

function mountRow() {
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <SidebarItemRow
        label="Deployments"
        preview={{
          title: "Production deployments",
          description: "Release health at a glance",
          metadata: [
            { label: "Owner", value: "Platform" },
            { label: "Status", value: "Healthy" },
          ],
        }}
        onOpen={() => {}}
        onAction={() => {}}
      />,
    );
  });
  return container;
}

function mountMenuRow(onAction = vi.fn()) {
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <SidebarItemRow
        label="Chat"
        menu={[
          { label: "Mark as unread", action: "mark-unread" },
          { label: "Archive", action: "archive" },
        ]}
        onOpen={() => {}}
        onAction={onAction}
      />,
    );
  });
  return { container, onAction };
}

describe("SidebarItemRow hover preview", () => {
  it("shows configured preview content only after the dwell delay", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const row = container.firstElementChild as HTMLElement;

    act(() =>
      row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })),
    );
    act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS - 1));
    expect(document.querySelector("[data-resource-inspector]")).toBeNull();

    act(() => vi.advanceTimersByTime(1));
    const preview = document.querySelector("[data-resource-inspector]");
    expect(preview?.textContent).toContain("Production deployments");
    expect(preview?.textContent).toContain("Release health at a glance");
    expect(preview?.textContent).toContain("Owner");
    expect(preview?.textContent).toContain("Platform");
    expect(preview?.textContent).toContain("Status");
    expect(preview?.textContent).toContain("Healthy");
  });

  it("offers the same preview when the row receives keyboard focus", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const button = container.querySelector("button");

    act(() => button?.focus());
    act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS));

    expect(
      document.querySelector("[data-resource-inspector]")?.textContent,
    ).toContain("Production deployments");
  });

  it("does not preview focus handed back while the pointer leads", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const button = container.querySelector("button");
    document.documentElement.dataset.focusModality = "pointer";
    try {
      act(() => button?.focus());
      act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS));
      expect(document.querySelector("[data-resource-inspector]")).toBeNull();
    } finally {
      delete document.documentElement.dataset.focusModality;
    }
  });

  it("does not preview focus the app moves, though the keyboard leads", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const button = container.querySelector("button");
    document.documentElement.dataset.focusModality = "keyboard";
    try {
      // An opening sidebar's focus onto the row of what is in front.
      act(() => moveFocusAsApp(() => button?.focus()));
      act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS));
      expect(document.querySelector("[data-resource-inspector]")).toBeNull();
    } finally {
      delete document.documentElement.dataset.focusModality;
    }
  });

  it("keeps the preview open while the pointer moves onto the card", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const row = container.firstElementChild as HTMLElement;

    act(() =>
      row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })),
    );
    act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS));
    const preview = document.querySelector("[data-resource-inspector]");
    expect(preview).not.toBeNull();

    act(() => {
      row.dispatchEvent(
        new MouseEvent("mouseout", {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
      preview?.dispatchEvent(
        new MouseEvent("pointerover", {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
      vi.advanceTimersByTime(200);
    });

    expect(preview?.getAttribute("data-open")).toBe("true");
  });

  const leave = (row: HTMLElement) =>
    act(() => {
      row.dispatchEvent(
        new MouseEvent("mouseout", {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
      vi.advanceTimersByTime(200);
    });

  it("closes a preview the pointer opened once it leaves a row holding focus a menu handed back", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const row = container.firstElementChild as HTMLElement;
    const button = container.querySelector("button");

    // Escape closed the row's menu: focus is back on the row, and the
    // pointer that opened the menu still rests there.
    act(() => moveFocusAsApp(() => button?.focus()));
    act(() =>
      row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })),
    );
    act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS));
    const preview = document.querySelector("[data-resource-inspector]");
    expect(preview?.getAttribute("data-open")).toBe("true");

    leave(row);
    expect(preview?.getAttribute("data-open")).not.toBe("true");
  });

  it("closes a preview the pointer opened once it leaves a row a press focused", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const row = container.firstElementChild as HTMLElement;
    const button = container.querySelector("button");
    document.documentElement.dataset.focusModality = "pointer";
    try {
      act(() => button?.focus());
      act(() =>
        row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })),
      );
      act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS));
      const preview = document.querySelector("[data-resource-inspector]");
      expect(preview?.getAttribute("data-open")).toBe("true");

      leave(row);
      expect(preview?.getAttribute("data-open")).not.toBe("true");
    } finally {
      delete document.documentElement.dataset.focusModality;
    }
  });

  it("keeps a preview keyboard focus opened while the pointer crosses the row", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const row = container.firstElementChild as HTMLElement;
    const button = container.querySelector("button");

    act(() => button?.focus());
    act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS));
    const preview = document.querySelector("[data-resource-inspector]");
    expect(preview?.getAttribute("data-open")).toBe("true");

    act(() =>
      row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })),
    );
    leave(row);
    expect(preview?.getAttribute("data-open")).toBe("true");
  });

  it("dismisses a focused preview when Escape is pressed", () => {
    vi.useFakeTimers();
    const container = mountRow();
    const button = container.querySelector("button");

    act(() => button?.focus());
    act(() => vi.advanceTimersByTime(SIDEBAR_PREVIEW_DELAY_MS));
    const preview = document.querySelector("[data-resource-inspector]");
    expect(preview?.getAttribute("data-open")).toBe("true");

    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    );

    expect(preview?.getAttribute("aria-hidden")).toBe("true");
    act(() => vi.advanceTimersByTime(180));
    expect(document.querySelector("[data-resource-inspector]")).toBeNull();
  });
});

describe("SidebarItemRow menu motion", () => {
  it("returns Escape to the row when no control was focused on opening", () => {
    vi.useFakeTimers();
    const { container } = mountMenuRow();
    expect(document.activeElement).toBe(document.body);
    act(() => {
      container.firstElementChild?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 200 }),
      );
    });
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    );
    act(() => vi.advanceTimersByTime(180));
    expect(document.activeElement).toBe(
      container.querySelector("[data-tree-primary]"),
    );
  });

  it("preserves the previous focus for an action that runs after exit", () => {
    vi.useFakeTimers();
    const { container, onAction } = mountMenuRow();
    const input = document.createElement("input");
    container.append(input);
    act(() => {
      input.focus();
      container.firstElementChild?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 200 }),
      );
    });
    act(() =>
      document
        .querySelector<HTMLButtonElement>('[role="menu"] button')
        ?.click(),
    );
    expect(document.activeElement).toBe(input);
    expect(onAction).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(180));
    expect(document.activeElement).toBe(input);
    expect(onAction).toHaveBeenCalledOnce();
  });

  it.each(["inert", "hidden", "disabled"])(
    "returns to the previous control when the row becomes %s",
    (unavailable) => {
      vi.useFakeTimers();
      const { container } = mountMenuRow();
      const input = document.createElement("input");
      document.body.append(input);
      containers.push(input);
      act(() => {
        input.focus();
        container.firstElementChild?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, clientX: 200 }),
        );
      });
      act(() => {
        const target =
          unavailable === "disabled"
            ? container.querySelector("[data-tree-primary]")
            : container;
        target?.setAttribute(unavailable, "");
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
      act(() => vi.advanceTimersByTime(180));
      expect(document.activeElement).toBe(input);
    },
  );

  it("leaves a replacement menu focused when the previous menu exits", () => {
    vi.useFakeTimers();
    const first = mountMenuRow().container;
    const second = mountMenuRow().container;
    const open = (container: HTMLElement) => {
      act(() => {
        container.querySelector<HTMLElement>("[data-tree-primary]")?.focus();
        container.firstElementChild?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, clientX: 200 }),
        );
      });
    };
    open(first);
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    );
    open(second);
    const replacement = document.querySelector('[role="menu"].animate-pop-in');
    expect(replacement?.contains(document.activeElement)).toBe(true);
    act(() => vi.advanceTimersByTime(180));
    expect(document.querySelector('[role="menu"].animate-pop-in')).toBe(
      replacement,
    );
    expect(replacement?.contains(document.activeElement)).toBe(true);
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    );
    act(() => vi.advanceTimersByTime(180));
    expect(document.activeElement).toBe(
      second.querySelector("[data-tree-primary]"),
    );
  });

  it("leaves another control focused when a menu finishes exiting", () => {
    vi.useFakeTimers();
    const { container } = mountMenuRow();
    const input = document.createElement("input");
    container.append(input);
    act(() => {
      container.querySelector<HTMLElement>("[data-tree-primary]")?.focus();
      container.firstElementChild?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 200 }),
      );
    });
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    );
    act(() => input.focus());
    act(() => vi.advanceTimersByTime(180));
    expect(document.activeElement).toBe(input);
  });

  it("focuses the animated entrance and stays mounted through exit", () => {
    vi.useFakeTimers();
    const { container } = mountMenuRow();
    const row = container.firstElementChild;
    if (!(row instanceof HTMLElement)) throw new Error("row did not mount");

    act(() => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          clientX: 200,
          clientY: 200,
        }),
      );
    });

    const menu = document.querySelector('[role="menu"]');
    if (!(menu instanceof HTMLElement)) throw new Error("menu did not open");
    // The menu itself animates; the list inside it scrolls, so the slide
    // never shows a scrollbar.
    const panel = menu;
    const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button")];
    expect(panel.classList).toContain("animate-pop-in");
    expect(document.activeElement).toBe(buttons[0]);

    act(() => {
      buttons[0]?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(buttons[1]);

    // A press anywhere else lands on the shield under the menu.
    act(() => {
      const shield = document.querySelector("[data-menu-shield]");
      shield?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      shield?.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('[role="menu"]')).toBe(menu);
    expect(panel.classList).toContain("animate-pop-out");

    act(() => vi.advanceTimersByTime(180));
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("stays open while something else scrolls, and closes when its row scrolls", () => {
    vi.useFakeTimers();
    const { container } = mountMenuRow();
    const row = container.firstElementChild;
    if (!(row instanceof HTMLElement)) throw new Error("row did not mount");
    const elsewhere = document.createElement("div");
    document.body.append(elsewhere);
    containers.push(elsewhere);

    act(() => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 200 }),
      );
    });
    const panel = document.querySelector('[role="menu"]');
    if (!(panel instanceof HTMLElement)) throw new Error("menu did not open");

    // A chat timeline following its output scrolls somewhere else.
    act(() => elsewhere.dispatchEvent(new Event("scroll")));
    expect(panel.classList).not.toContain("animate-pop-out");

    // The sidebar scrolling carries the row away from its menu.
    act(() => container.dispatchEvent(new Event("scroll")));
    expect(panel.classList).toContain("animate-pop-out");
  });

  it("applies a selected action only after its exit finishes", () => {
    vi.useFakeTimers();
    const { container, onAction } = mountMenuRow();
    const row = container.firstElementChild;
    if (!(row instanceof HTMLElement)) throw new Error("row did not mount");

    act(() => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 200 }),
      );
    });
    const archive = [
      ...document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent === "Archive");
    if (!archive) throw new Error("archive action missing");

    act(() => archive.click());
    expect(onAction).not.toHaveBeenCalled();
    expect(document.querySelector('[role="menu"]')?.classList).toContain(
      "animate-pop-out",
    );

    act(() => vi.advanceTimersByTime(180));
    expect(onAction).toHaveBeenCalledWith({
      label: "Archive",
      action: "archive",
    });
  });
});

describe("SidebarItemRow icons", () => {
  function mountIconRow(icon: string) {
    const container = document.createElement("div");
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(
        <SidebarItemRow
          label="Support answers"
          icon={icon}
          onOpen={() => {}}
          onAction={() => {}}
        />,
      );
    });
    return container;
  }

  it("resolves Lucide alias names and never prints a name as text", () => {
    const alias = mountIconRow("MessageCircleQuestion");
    expect(alias.querySelector("svg")).not.toBeNull();
    expect(alias.textContent).toBe("Support answers");

    const unknown = mountIconRow("NoSuchIconName");
    expect(unknown.querySelector("svg")).not.toBeNull();
    expect(unknown.textContent).toBe("Support answers");
  });
});

describe("SidebarItemRow disclosure", () => {
  it("ends the row, after its actions, so every row's icon starts in one place", () => {
    const container = document.createElement("div");
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const onToggle = vi.fn();
    act(() => {
      root.render(
        <SidebarItemRow
          label="Engineering"
          icon="Folder"
          actions={[{ label: "Add", action: "add", icon: "Plus" }]}
          menu={[{ label: "Rename", action: "rename" }]}
          disclosure={{ open: false, onToggle }}
          onOpen={() => {}}
          onAction={() => {}}
        />,
      );
    });
    const row = container.firstElementChild as HTMLElement;
    const controls = [...row.querySelectorAll("button")].map((button) =>
      button.getAttribute("aria-label"),
    );
    expect(controls.at(-1)).toBe("Expand Engineering");
    // The label leads: nothing stands before it, with or without children.
    expect(row.firstElementChild?.matches("[data-tree-primary]")).toBe(true);
    const disclosure = row.querySelector<HTMLButtonElement>(
      "[data-row-disclosure]",
    );
    expect(disclosure?.getAttribute("aria-expanded")).toBe("false");
    act(() => disclosure?.click());
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

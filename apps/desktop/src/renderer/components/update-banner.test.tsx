// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopUpdateState } from "../lib/desktop-api.js";
import { desktopApi } from "../lib/desktop-api.js";
import { UpdateBanner } from "./update-banner.js";

vi.mock("../lib/desktop-api.js", () => ({
  desktopApi: {
    updateState: vi.fn(),
    updateDownload: vi.fn(),
    updateInstall: vi.fn(),
    updateMove: vi.fn(),
    updateCheck: vi.fn(),
    updateDismiss: vi.fn(),
    onUpdateStateChanged: vi.fn(() => () => {}),
  },
}));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const roots: Root[] = [];

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  vi.clearAllMocks();
});

async function mount(state: DesktopUpdateState, hasActiveWork = false) {
  vi.mocked(desktopApi.updateState).mockResolvedValue(state);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<UpdateBanner hasActiveWork={hasActiveWork} />);
  });
  return container;
}

describe("UpdateBanner", () => {
  it("shows preparation without offering a second restart", async () => {
    const container = await mount({
      phase: "installing",
      currentVersion: "0.1.0-alpha.1",
      channel: "preview",
      manual: true,
      version: "0.1.0-alpha.2",
    });
    expect(container.textContent).toContain("Preparing to restart");
    expect(container.textContent).not.toContain("Restart to update");
  });

  it("asks to move Work to Applications, even after a background check", async () => {
    const container = await mount({
      phase: "move-required",
      currentVersion: "0.1.0-alpha.1",
      channel: "preview",
      manual: false,
    });
    expect(container.textContent).toContain("Move Work to Applications");
    expect(container.textContent).not.toContain("Restart to update");
    const button = [...container.querySelectorAll("button")].find(
      (element) => element.textContent === "Move to Applications",
    );
    await act(async () => button?.click());
    expect(desktopApi.updateMove).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite an update event with a stale initial snapshot", async () => {
    const initial: DesktopUpdateState = {
      phase: "idle",
      currentVersion: "0.1.0-alpha.1",
      channel: "preview",
      manual: false,
    };
    vi.mocked(desktopApi.onUpdateStateChanged).mockImplementationOnce(
      (receive) => {
        receive({
          ...initial,
          phase: "available",
          version: "0.1.0-alpha.2",
          manual: true,
        });
        return () => {};
      },
    );
    const container = await mount(initial);
    expect(container.textContent).toContain("Work 0.1.0-alpha.2 is available");
  });

  it("offers an explicit download for an available update", async () => {
    const container = await mount({
      phase: "available",
      currentVersion: "0.1.0-alpha.1",
      channel: "preview",
      manual: true,
      version: "0.1.0-alpha.2",
    });

    expect(container.textContent).toContain("Work 0.1.0-alpha.2 is available");
    // Without notes in the feed the version alone describes the release,
    // and nothing links to a release page.
    expect(
      container.querySelector('[data-testid="desktop-update-notes"]'),
    ).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(
      Array.from(container.querySelectorAll("button")).map(
        (button) => button.textContent,
      ),
    ).toEqual(["Download update", ""]);
    const download = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Download update",
    );
    act(() => download?.click());
    expect(desktopApi.updateDownload).toHaveBeenCalledOnce();
  });

  it("shows the update feed's release notes as plain text", async () => {
    const container = await mount({
      phase: "available",
      currentVersion: "0.1.0-alpha.1",
      channel: "preview",
      manual: true,
      version: "0.1.0-alpha.2",
      releaseNotes: "Faster startup.\n<b>Fewer</b> prompts.",
    });
    const notes = container.querySelector(
      '[data-testid="desktop-update-notes"]',
    );
    expect(notes?.textContent).toBe("Faster startup.\n<b>Fewer</b> prompts.");
    expect(notes?.querySelector("b")).toBeNull();
  });

  it("restarts while agents or terminals are active, saying what becomes of them", async () => {
    const container = await mount(
      {
        phase: "downloaded",
        currentVersion: "0.1.0-alpha.1",
        channel: "preview",
        manual: true,
        version: "0.1.0-alpha.2",
      },
      true,
    );

    expect(container.textContent).toContain(
      "Working agents pick up where they left off, and open terminals close.",
    );
    const restart = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Restart to update",
    );
    expect(restart?.disabled).toBe(false);
    act(() => restart?.click());
    expect(desktopApi.updateInstall).toHaveBeenCalledOnce();
  });
});

it("keeps a dismissed download quiet through progress events and reveals readiness", async () => {
  vi.useFakeTimers();
  const state: DesktopUpdateState = {
    phase: "downloading",
    currentVersion: "1",
    channel: "preview",
    manual: true,
    version: "2",
    percent: 10,
  };
  try {
    const container = await mount(state);
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[aria-label="Dismiss update message"]',
        )
        ?.click(),
    );
    expect(container.querySelector('[data-state="closing"]')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const receive = vi
      .mocked(desktopApi.onUpdateStateChanged)
      .mock.calls.at(-1)?.[0];
    act(() => receive?.({ ...state, percent: 40 }));
    expect(
      container.querySelector('[data-testid="desktop-update-banner"]'),
    ).toBeNull();
    act(() => receive?.({ ...state, percent: 40, manualCheckId: 1 }));
    expect(container.textContent).toContain("Downloading Work 2");
    act(() => receive?.({ ...state, phase: "downloaded" }));
    expect(container.textContent).toContain("Update ready");
  } finally {
    vi.useRealTimers();
  }
});

it("closes a banner when another window dismisses it and keeps new windows quiet", async () => {
  vi.useFakeTimers();
  const state: DesktopUpdateState = {
    phase: "up-to-date",
    currentVersion: "1",
    channel: "stable",
    manual: true,
    manualCheckId: 1,
  };
  try {
    const first = await mount(state);
    const second = await mount(state);
    act(() =>
      first
        .querySelector<HTMLButtonElement>(
          '[aria-label="Dismiss update message"]',
        )
        ?.click(),
    );
    expect(desktopApi.updateDismiss).toHaveBeenCalledWith(
      "stable:up-to-date:1:1",
    );
    const receive = vi
      .mocked(desktopApi.onUpdateStateChanged)
      .mock.calls.at(-1)?.[0];
    act(() => receive?.({ ...state, dismissed: true }));
    expect(second.querySelector('[data-state="closing"]')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(
      second.querySelector('[data-testid="desktop-update-banner"]'),
    ).toBeNull();
    const third = await mount({ ...state, dismissed: true });
    expect(
      third.querySelector('[data-testid="desktop-update-banner"]'),
    ).toBeNull();
    act(() => receive?.({ ...state, manualCheckId: 2 }));
    expect(second.textContent).toContain("Work is up to date");
  } finally {
    vi.useRealTimers();
  }
});

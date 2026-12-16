import { describe, expect, it, vi } from "vitest";
import { type DesktopUpdateState, updateMessageKey } from "../shared/update.js";
import {
  DesktopUpdaterController,
  type ProgressInfoLike,
  type UpdateInfoLike,
  type UpdaterAdapter,
} from "./updater-controller.js";

type EventName =
  | "checking-for-update"
  | "update-available"
  | "update-not-available"
  | "download-progress"
  | "update-downloaded"
  | "error";

class FakeUpdater implements UpdaterAdapter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowPrerelease = false;
  allowDowngrade = true;
  channel: string | null = null;
  fullChangelog = true;
  readonly checkForUpdates = vi.fn(async () => undefined);
  readonly downloadUpdate = vi.fn(async () => undefined);
  readonly quitAndInstall = vi.fn();
  private readonly listeners = new Map<
    EventName,
    Array<(...args: never[]) => void>
  >();

  on(event: "checking-for-update", listener: () => void): this;
  on(event: "update-available", listener: (info: UpdateInfoLike) => void): this;
  on(
    event: "update-not-available",
    listener: (info: UpdateInfoLike) => void,
  ): this;
  on(
    event: "download-progress",
    listener: (info: ProgressInfoLike) => void,
  ): this;
  on(
    event: "update-downloaded",
    listener: (info: UpdateInfoLike) => void,
  ): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: EventName, listener: (...args: never[]) => void): this {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
    return this;
  }

  checking(): void {
    this.dispatch("checking-for-update");
  }

  available(version: string, extra: Partial<UpdateInfoLike> = {}): void {
    this.dispatch("update-available", { version, ...extra });
  }

  notAvailable(): void {
    this.dispatch("update-not-available", { version: "0.1.0-alpha.1" });
  }

  progress(percent: number): void {
    this.dispatch("download-progress", { percent });
  }

  downloaded(version: string): void {
    this.dispatch("update-downloaded", { version });
  }

  fail(message: string): void {
    this.dispatch("error", new Error(message));
  }

  private dispatch(event: EventName, value?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) {
      if (value === undefined) listener();
      else Reflect.apply(listener, undefined, [value]);
    }
  }
}

function setup(
  options: Partial<
    Pick<
      ConstructorParameters<typeof DesktopUpdaterController>[0],
      | "installedInPlace"
      | "moveToApplications"
      | "prepareInstall"
      | "cancelInstall"
      | "downloaded"
      | "checkTimeoutMs"
    >
  > = {},
) {
  const updater = new FakeUpdater();
  const states: DesktopUpdateState[] = [];
  const controller = new DesktopUpdaterController({
    currentVersion: "0.1.0-alpha.1",
    channel: "preview",
    supported: true,
    updater,
    broadcast: (state) => states.push(state),
    logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    ...options,
  });
  return { updater, states, controller };
}

describe("DesktopUpdaterController", () => {
  it("configures a user-controlled prerelease updater", () => {
    const { updater } = setup();

    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.allowPrerelease).toBe(true);
    expect(updater.allowDowngrade).toBe(false);
    expect(updater.channel).toBe("alpha");
    expect(updater.fullChangelog).toBe(false);
  });

  it("keeps quiet background checks quiet when no update exists", async () => {
    const { controller, updater } = setup();

    const checking = controller.check(false);
    updater.checking();
    updater.notAvailable();
    await checking;

    expect(controller.current()).toEqual({
      phase: "idle",
      currentVersion: "0.1.0-alpha.1",
      channel: "preview",
      manual: false,
    });
  });

  it("switches channels without allowing an implicit downgrade", () => {
    const { controller, updater } = setup();

    expect(controller.setChannel("stable")).toBe(true);
    expect(updater.channel).toBe("latest");
    expect(updater.allowPrerelease).toBe(false);
    expect(updater.allowDowngrade).toBe(false);
    expect(controller.current()).toEqual({
      phase: "idle",
      currentVersion: "0.1.0-alpha.1",
      channel: "stable",
      manual: false,
    });
  });

  it("holds the channel while a downloaded update is waiting", async () => {
    const { controller, updater } = setup();
    const checking = controller.check(true);
    updater.available("0.1.0-alpha.2");
    await checking;
    const downloading = controller.download();
    updater.downloaded("0.1.0-alpha.2");
    await downloading;

    expect(controller.setChannel("stable")).toBe(false);
    expect(controller.current().channel).toBe("preview");
  });

  it("preserves an actionable update across later background checks", async () => {
    const { controller, updater } = setup();

    const checking = controller.check(false);
    updater.available("0.1.0-alpha.2");
    await checking;
    await controller.check(false);

    expect(updater.checkForUpdates).toHaveBeenCalledOnce();
    expect(controller.current()).toMatchObject({
      phase: "available",
      version: "0.1.0-alpha.2",
    });
  });

  it("makes an in-flight background check visible when requested manually", async () => {
    const { controller, updater } = setup();
    let finishCheck: (() => void) | undefined;
    updater.checkForUpdates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = () => resolve(undefined);
        }),
    );

    const background = controller.check(false);
    const manual = controller.check(true);
    expect(controller.current()).toMatchObject({
      phase: "checking",
      manual: true,
    });
    finishCheck?.();
    await Promise.all([background, manual]);
  });

  it("downloads and installs only after explicit actions", async () => {
    const { controller, updater } = setup();

    const checking = controller.check(true);
    updater.available("0.1.0-alpha.2");
    await checking;
    expect(controller.current()).toMatchObject({
      phase: "available",
      manual: true,
      version: "0.1.0-alpha.2",
    });

    const downloading = controller.download();
    updater.progress(48.4);
    expect(controller.current()).toMatchObject({
      phase: "downloading",
      percent: 48.4,
    });
    updater.downloaded("0.1.0-alpha.2");
    await downloading;

    await controller.install();
    expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true);
  });

  it("carries the feed's release notes and links to no release page", async () => {
    const { controller, updater } = setup();

    const checking = controller.check(true);
    updater.available("0.1.0-alpha.2", { releaseNotes: "  Faster startup.\n" });
    await checking;
    expect(controller.current()).toMatchObject({
      phase: "available",
      version: "0.1.0-alpha.2",
      releaseNotes: "Faster startup.",
    });
    expect(controller.current()).not.toHaveProperty("releaseUrl");

    const quiet = setup();
    const again = quiet.controller.check(true);
    quiet.updater.available("0.1.0-alpha.2", {
      releaseNotes: [{ version: "0.1.0-alpha.2", note: "listed" }],
    });
    await again;
    expect(quiet.controller.current()).not.toHaveProperty("releaseNotes");
  });

  it("surfaces manual failures but suppresses background failures", async () => {
    const { controller, updater } = setup();

    const background = controller.check(false);
    updater.fail("offline");
    await background;
    expect(controller.current().phase).toBe("idle");

    const manual = controller.check(true);
    updater.fail("still offline");
    await manual;
    expect(controller.current()).toMatchObject({
      phase: "error",
      manual: true,
      message: "still offline",
    });
  });

  it("reports whether the feed answered, and fails a check that never settles", async () => {
    const { controller, updater } = setup({ checkTimeoutMs: 20 });
    expect(await controller.check(false)).toBe(true);

    updater.checkForUpdates.mockImplementationOnce(() => new Promise(() => {}));
    const abandoned = vi.fn();
    Object.assign(updater, { abandonCheck: abandoned });
    expect(await controller.check(false)).toBe(false);
    expect(abandoned).toHaveBeenCalledOnce();
    expect(controller.current().phase).toBe("idle");
    // The stuck request no longer holds later checks.
    expect(await controller.check(true)).toBe(true);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("does not let manual checks replace a download or pending installation", async () => {
    const { controller, updater } = setup();
    updater.available("0.1.0-alpha.2");
    await controller.download();
    await controller.check(true);
    expect(controller.current().phase).toBe("downloading");
    updater.downloaded("0.1.0-alpha.2");
    await controller.check(true);
    expect(controller.current().phase).toBe("downloaded");
    await controller.install();
    await controller.install();
    await controller.check(true);
    expect(controller.current().phase).toBe("installing");
    expect(controller.setChannel("stable")).toBe(false);
    expect(updater.quitAndInstall).toHaveBeenCalledOnce();
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
  });

  it("surfaces a native updater preparation failure without shutting down the host", async () => {
    const { controller, updater } = setup();
    updater.downloaded("0.1.0-alpha.2");
    await controller.install();
    // Squirrel prepares the ZIP asynchronously after quitAndInstall returns.
    expect(controller.current().phase).toBe("installing");
    updater.fail("macOS could not prepare the update");
    expect(controller.current()).toMatchObject({
      phase: "error",
      manual: true,
    });
    await controller.check(true);
    updater.downloaded("0.1.0-alpha.2");
    await controller.install();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
  });

  it("asks to move Work to Applications instead of downloading an update it cannot install", async () => {
    const moveToApplications = vi.fn(async () => true);
    const { controller, updater } = setup({
      installedInPlace: () => false,
      moveToApplications,
    });
    await controller.check(false);
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
    expect(controller.current()).toMatchObject({ phase: "move-required" });
    await controller.move();
    expect(moveToApplications).toHaveBeenCalledTimes(1);
  });

  it("turns Squirrel's read-only volume refusal into the move request", async () => {
    const { controller, updater } = setup({
      prepareInstall: async () => {
        throw new Error(
          "Cannot update while running on a read-only volume. The application is on a read-only volume. Please move the application and try again.",
        );
      },
    });
    updater.downloaded("0.1.0-alpha.2");
    await controller.install();
    expect(controller.current()).toMatchObject({
      phase: "move-required",
      manual: true,
    });
    expect(controller.current().message).toBeUndefined();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("releases prepared workspace state when native installation throws, then permits a retry", async () => {
    const prepareInstall = vi.fn(async () => {});
    const cancelInstall = vi.fn();
    const { controller, updater } = setup({ prepareInstall, cancelInstall });
    updater.downloaded("0.1.0-alpha.2");
    updater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error("Native installation failed");
    });
    await controller.install();
    expect(cancelInstall).toHaveBeenCalledOnce();
    expect(controller.current().phase).toBe("downloaded");
    await controller.install();
    expect(prepareInstall).toHaveBeenCalledTimes(2);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
  });

  it("keeps Work where it is when the person declines the move", async () => {
    const moveToApplications = vi.fn(async () => false);
    const { controller } = setup({
      installedInPlace: () => false,
      moveToApplications,
    });
    await controller.check(true);
    await controller.move();
    expect(moveToApplications).toHaveBeenCalledTimes(1);
    expect(controller.current()).toMatchObject({
      phase: "move-required",
      message: expect.stringMatching(/stayed where it is/),
    });
  });

  it("holds channel selection while the current feed is being checked", async () => {
    const { controller, updater } = setup();
    let finish = () => {};
    updater.checkForUpdates.mockReturnValueOnce(
      new Promise<undefined>((resolve) => {
        finish = () => resolve(undefined);
      }),
    );
    const checking = controller.check(true);
    expect(controller.setChannel("stable")).toBe(false);
    expect(updater.channel).toBe("alpha");
    finish();
    await checking;
    expect(controller.setChannel("stable")).toBe(true);
  });
});

it("offers Restart, not Download, for a release downloaded before Work last quit", async () => {
  let remembered: string | undefined;
  const downloaded = {
    load: () => remembered,
    save: (version: string | undefined) => {
      remembered = version;
    },
  };
  const first = setup({ downloaded });
  const checking = first.controller.check(false);
  first.updater.available("0.1.0-alpha.2");
  await checking;
  const downloading = first.controller.download();
  first.updater.downloaded("0.1.0-alpha.2");
  await downloading;
  expect(remembered).toBe("0.1.0-alpha.2");

  // Work quit without restarting; the next launch finds the release again.
  const next = setup({ downloaded });
  const found = next.controller.check(false);
  next.updater.available("0.1.0-alpha.2");
  await found;
  expect(next.updater.downloadUpdate).toHaveBeenCalledOnce();
  next.updater.downloaded("0.1.0-alpha.2");
  expect(next.states.map((state) => state.phase)).not.toContain("available");
  expect(next.controller.current()).toMatchObject({
    phase: "downloaded",
    version: "0.1.0-alpha.2",
  });

  // A newer release than the one downloaded is offered as usual.
  const newer = setup({ downloaded });
  const checked = newer.controller.check(false);
  newer.updater.available("0.1.0-alpha.3");
  await checked;
  expect(newer.updater.downloadUpdate).not.toHaveBeenCalled();
  expect(newer.controller.current().phase).toBe("available");
});

it("offers the download again when the remembered one cannot be had", async () => {
  const { controller, updater } = setup({
    downloaded: { load: () => "0.1.0-alpha.2", save: () => {} },
  });
  updater.downloadUpdate.mockRejectedValueOnce(new Error("offline"));
  const checking = controller.check(false);
  updater.available("0.1.0-alpha.2");
  await checking;
  await vi.waitFor(() =>
    expect(controller.current()).toMatchObject({
      phase: "available",
      version: "0.1.0-alpha.2",
    }),
  );
});

it("holds the channel while a remembered release is verified again", async () => {
  const { controller, updater } = setup({
    downloaded: { load: () => "0.1.0-alpha.2", save: () => {} },
  });
  let verified = () => {};
  updater.downloadUpdate.mockReturnValueOnce(
    new Promise<undefined>((resolve) => {
      verified = () => resolve(undefined);
    }),
  );
  const checking = controller.check(false);
  updater.available("0.1.0-alpha.2");
  await checking;
  expect(controller.setChannel("stable")).toBe(false);
  expect(await controller.check(true)).toBe(true);
  expect(updater.checkForUpdates).toHaveBeenCalledOnce();
  verified();
  updater.downloaded("0.1.0-alpha.2");
  expect(controller.current().phase).toBe("downloaded");
});

it("forgets the downloaded release once it is the one running", () => {
  let remembered: string | undefined = "0.1.0-alpha.1";
  setup({
    downloaded: {
      load: () => remembered,
      save: (version) => {
        remembered = version;
      },
    },
  });
  expect(remembered).toBeUndefined();
});

it("distinguishes an explicit status request from background progress", async () => {
  const { controller, updater } = setup();
  updater.available("2");
  await controller.download();
  await controller.check(true);
  const first = controller.current().manualCheckId;
  updater.progress(40);
  expect(controller.current().manualCheckId).toBe(first);
  await controller.check(true);
  expect(controller.current().manualCheckId).toBe((first ?? 0) + 1);
});

it("shares dismissal with every window and new snapshots, keeping progress quiet", async () => {
  const { controller, updater, states } = setup();
  updater.available("0.1.0-alpha.2");
  await controller.download();
  const key = updateMessageKey(controller.current());
  controller.dismiss(key);
  expect(states.at(-1)?.dismissed).toBe(true);
  expect(controller.current().dismissed).toBe(true);
  updater.progress(40);
  expect(states.at(-1)).toMatchObject({ percent: 40, dismissed: true });
  updater.downloaded("0.1.0-alpha.2");
  expect(controller.current().dismissed).not.toBe(true);
  // A click from the old phase cannot hide the readiness notification.
  controller.dismiss(key);
  expect(controller.current().dismissed).not.toBe(true);
  controller.dismiss(updateMessageKey(controller.current()));
  expect(controller.current().dismissed).toBe(true);
  await controller.check(true);
  expect(controller.current().dismissed).not.toBe(true);
});

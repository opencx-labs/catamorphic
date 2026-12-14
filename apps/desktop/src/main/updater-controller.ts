import {
  type DesktopUpdateChannel,
  type DesktopUpdateState,
  updateMessageKey,
} from "../shared/update.js";

export interface UpdateInfoLike {
  version: string;
  releaseName?: string | null;
  /** Text with `fullChangelog` off, which is how the controller sets it. */
  releaseNotes?: string | readonly unknown[] | null;
}

export interface ProgressInfoLike {
  percent: number;
}

export interface UpdaterAdapter {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  channel: string | null;
  fullChangelog: boolean;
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
  checkForUpdates(): Promise<unknown>;
  /**
   * Forget a check that never settled, so the next one sends a new request
   * (electron-updater otherwise hands back the stuck promise forever).
   */
  abandonCheck?(): void;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface DesktopUpdaterControllerOptions {
  currentVersion: string;
  channel: DesktopUpdateChannel;
  supported: boolean;
  updater: UpdaterAdapter | null;
  broadcast: (state: DesktopUpdateState) => void;
  logger?: Pick<Console, "error" | "info" | "warn">;
  prepareInstall?: () => Promise<void>;
  /** Installation did not proceed; release any prepared workspace freeze. */
  cancelInstall?: () => void;
  /**
   * The release downloaded and not installed yet, kept across launches: a
   * check that finds it again has electron-updater verify its cached copy
   * and offers Restart, never Download a second time.
   */
  downloaded?: {
    load(): string | undefined;
    save(version: string | undefined): void;
  };
  /**
   * Whether the app runs from a place macOS can update in place. An app
   * opened from its disk image or from Downloads runs from a read-only
   * copy, and Squirrel refuses to replace it.
   */
  installedInPlace?: () => boolean;
  /** Moves the app into Applications and relaunches; false when declined. */
  moveToApplications?: () => Promise<boolean>;
  /** How long a check may take before it counts as failed. */
  checkTimeoutMs?: number;
}

/** Squirrel.Mac's refusal for a translocated or disk-image copy. */
function needsMove(error: unknown): boolean {
  return (
    error instanceof Error &&
    /read-only volume|move the application/i.test(error.message)
  );
}

/**
 * What the state says about a release found. Notes come only from the
 * update feed: the source repository is private, so there is no public
 * release page to link to (ADR 0374).
 */
function release(info: UpdateInfoLike) {
  const notes =
    typeof info.releaseNotes === "string" ? info.releaseNotes.trim() : "";
  return {
    version: info.version,
    ...(info.releaseName ? { releaseName: info.releaseName } : {}),
    ...(notes ? { releaseNotes: notes } : {}),
  };
}

function messageFor(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "The update service could not be reached.";
}

export class DesktopUpdaterController {
  private state: DesktopUpdateState;
  private preparing = false;
  private manualCheckId = 0;
  private dismissedMessage: string | null = null;
  private checking: Promise<boolean> | null = null;
  private downloading: Promise<void> | null = null;
  private readonly logger: Pick<Console, "error" | "info" | "warn">;

  constructor(private readonly options: DesktopUpdaterControllerOptions) {
    this.logger = options.logger ?? console;
    this.state = {
      phase: "idle",
      currentVersion: options.currentVersion,
      channel: options.channel,
      manual: false,
    };
    // The release that waited is the one running now.
    if (options.downloaded?.load() === options.currentVersion)
      options.downloaded.save(undefined);
    const updater = options.updater;
    if (!options.supported || !updater) return;

    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    this.configureChannel(options.channel);
    updater.fullChangelog = false;
    updater.on("checking-for-update", () => {
      this.setState({
        phase: "checking",
        currentVersion: options.currentVersion,
        channel: this.state.channel,
        manual: this.state.manual,
      });
    });
    updater.on("update-available", (info) => {
      // Downloaded before Work last quit: its cached copy is verified (or
      // fetched again) without asking, and the release shows once ready.
      // Failing that, it is offered for download as any release is.
      if (info.version === options.downloaded?.load()) {
        this.setState({ ...this.state, ...release(info) });
        void this.fetchRelease((error) => {
          this.logger.warn("[desktop] downloaded update unavailable:", error);
          this.setReleaseState("available", info);
        });
        return;
      }
      this.setReleaseState("available", info);
    });
    updater.on("update-not-available", () => {
      this.setState({
        phase: this.state.manual ? "up-to-date" : "idle",
        currentVersion: options.currentVersion,
        channel: this.state.channel,
        manual: this.state.manual,
      });
    });
    updater.on("download-progress", (info) => {
      this.setState({
        ...this.state,
        phase: "downloading",
        manual: true,
        percent: Math.max(0, Math.min(100, info.percent)),
      });
    });
    updater.on("update-downloaded", (info) => {
      options.downloaded?.save(info.version);
      this.setReleaseState("downloaded", info);
    });
    updater.on("error", (error) => {
      if (this.preparing) return;
      if (this.state.phase === "installing") this.options.cancelInstall?.();
      if (needsMove(error)) {
        this.moveRequired(true);
        return;
      }
      this.handleError(error);
    });
  }

  current(): DesktopUpdateState {
    return updateMessageKey(this.state) === this.dismissedMessage
      ? { ...this.state, dismissed: true }
      : this.state;
  }

  /** A delayed click cannot dismiss a newer check or phase. */
  dismiss(messageKey: string): void {
    if (messageKey !== updateMessageKey(this.state)) return;
    this.dismissedMessage = messageKey;
    this.options.broadcast(this.current());
  }

  setChannel(channel: DesktopUpdateChannel): boolean {
    if (
      this.checking ||
      // A remembered release being verified again, phase still "checking".
      this.downloading ||
      this.state.phase === "downloading" ||
      this.state.phase === "downloaded" ||
      this.state.phase === "installing"
    ) {
      return false;
    }
    if (channel === this.state.channel) return true;
    this.configureChannel(channel);
    this.setState({
      phase: "idle",
      currentVersion: this.options.currentVersion,
      channel,
      manual: false,
    });
    return true;
  }

  /** Look for an update; resolves whether the update feed answered. */
  async check(manual: boolean): Promise<boolean> {
    if (manual) this.manualCheckId += 1;
    if (!this.options.supported || !this.options.updater) {
      this.setState({
        phase: "unsupported",
        currentVersion: this.options.currentVersion,
        channel: this.state.channel,
        manual,
        message: "Updates are checked by installed macOS builds.",
      });
      return false;
    }
    if (this.options.installedInPlace && !this.options.installedInPlace()) {
      this.moveRequired(manual);
      return false;
    }
    if (
      this.downloading ||
      this.state.phase === "downloading" ||
      this.state.phase === "downloaded" ||
      this.state.phase === "installing" ||
      (!manual && this.state.phase === "available")
    ) {
      if (manual) this.setState({ ...this.state, manual: true });
      return true;
    }
    if (this.checking) {
      if (manual) {
        this.setState({ ...this.state, manual: true });
      }
      return this.checking;
    }
    this.setState({
      phase: "checking",
      currentVersion: this.options.currentVersion,
      channel: this.state.channel,
      manual,
    });
    const updater = this.options.updater;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A request that never settles (a connection lost across sleep) must
    // not hold every later check: it fails after a while and is forgotten.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          updater.abandonCheck?.();
          reject(new Error("The update service did not answer in time."));
        },
        this.options.checkTimeoutMs ?? 2 * 60_000,
      );
    });
    this.checking = Promise.race([updater.checkForUpdates(), timedOut])
      .then(() => true)
      .catch((error) => {
        this.handleError(error);
        return false;
      })
      .finally(() => {
        clearTimeout(timer);
        this.checking = null;
      });
    return this.checking;
  }

  async download(): Promise<void> {
    if (!this.options.updater || this.state.phase !== "available") return;
    if (this.downloading) return this.downloading;
    this.setState({
      ...this.state,
      phase: "downloading",
      manual: true,
      percent: 0,
    });
    return this.fetchRelease();
  }

  /** Start electron-updater's download of the release found, or join it. */
  private fetchRelease(
    failed: (error: unknown) => void = (error) => this.handleError(error),
  ): Promise<void> {
    const updater = this.options.updater;
    if (!updater) return Promise.resolve();
    this.downloading ??= updater
      .downloadUpdate()
      .then(() => undefined)
      .catch(failed)
      .finally(() => {
        this.downloading = null;
      });
    return this.downloading;
  }

  async install(): Promise<void> {
    if (!this.options.updater || this.state.phase !== "downloaded") return;
    const downloaded = this.state;
    this.setState({
      ...downloaded,
      phase: "installing",
      manual: true,
      message: undefined,
    });
    try {
      // Work never waits on agents or terminals to restart: working agents
      // continue after it, and the rest ends with Work (ADR 0246). Never
      // call MacUpdater.quitAndInstall until native preparation has
      // completed. Its preparation path registers an uncancellable late quit.
      this.preparing = true;
      try {
        await this.options.prepareInstall?.();
      } finally {
        this.preparing = false;
      }
      if (this.current().phase !== "installing") {
        this.options.cancelInstall?.();
        return;
      }
      this.options.updater.quitAndInstall(false, true);
    } catch (error) {
      this.options.cancelInstall?.();
      this.logger.error("[desktop] update preparation failed:", error);
      if (needsMove(error)) {
        this.moveRequired(true);
        return;
      }
      this.setState({
        ...downloaded,
        manual: true,
        message: messageFor(error),
      });
    }
  }

  /** Moves Work into Applications; Electron relaunches it from there. */
  async move(): Promise<void> {
    if (
      this.state.phase !== "move-required" ||
      !this.options.moveToApplications
    )
      return;
    try {
      // Moving relaunches Work, as an update restart does (ADR 0246).
      const moved = await this.options.moveToApplications();
      if (!moved)
        this.setState({
          ...this.state,
          manual: true,
          message:
            "Work stayed where it is. Move it to Applications to get updates.",
        });
    } catch (error) {
      this.logger.error("[desktop] moving to Applications failed:", error);
      this.setState({
        ...this.state,
        manual: true,
        message: `Work could not move itself (${messageFor(error)}). Drag Work into Applications, then open it from there.`,
      });
    }
  }

  private moveRequired(manual: boolean): void {
    this.setState({
      phase: "move-required",
      currentVersion: this.options.currentVersion,
      channel: this.state.channel,
      manual,
    });
  }

  private setReleaseState(
    phase: "available" | "downloaded",
    info: UpdateInfoLike,
  ): void {
    this.setState({
      phase,
      currentVersion: this.options.currentVersion,
      channel: this.state.channel,
      manual: true,
      ...release(info),
    });
  }

  private handleError(error: unknown): void {
    this.logger.error("[desktop] update failed:", error);
    const visible = this.state.manual || this.state.phase === "downloading";
    this.setState(
      visible
        ? {
            ...this.state,
            phase: "error",
            manual: true,
            message: messageFor(error),
          }
        : {
            phase: "idle",
            currentVersion: this.options.currentVersion,
            channel: this.state.channel,
            manual: false,
          },
    );
  }

  private setState(state: DesktopUpdateState): void {
    this.state = {
      ...state,
      ...(this.manualCheckId ? { manualCheckId: this.manualCheckId } : {}),
    };
    this.options.broadcast(this.current());
  }

  private configureChannel(channel: DesktopUpdateChannel): void {
    const updater = this.options.updater;
    if (!updater) return;
    updater.channel = channel === "stable" ? "latest" : "alpha";
    updater.allowPrerelease = channel === "preview";
    // Setting electron-updater's channel enables downgrades implicitly. A
    // channel switch waits for a newer matching build instead of replacing a
    // user's app with an older release.
    updater.allowDowngrade = false;
  }
}

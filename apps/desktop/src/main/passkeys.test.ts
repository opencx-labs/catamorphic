import { randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PasskeyAnswer, PasskeyRequest } from "../shared/passkeys.js";
import type { PasswordVault } from "./browser-vault.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => unknown>(),
);

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
    on: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
    removeListener: (channel: string) => handlers.delete(channel),
  },
  webContents: { fromId: () => null },
}));
vi.mock("./shell-ipc.js", () => ({
  shellIpcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
  },
}));

const { registerPasskeys, VERIFICATION_WATCH_MS } = await import(
  "./passkeys.js"
);

const origin = "https://lab.example.com";

/** A tab whose site asks to create a passkey that Touch ID must confirm. */
function setup() {
  let touchId = false;
  const vault = {
    canVerifyUser: vi.fn(() => touchId),
    verifyUser: vi.fn(async () => (touchId ? "verified" : "unavailable")),
    listPasskeys: vi.fn(async () => []),
  };
  const host = { id: 1, isDestroyed: () => false, send: vi.fn() };
  const guest = {
    id: 7,
    getType: () => "webview",
    hostWebContents: host,
    isDestroyed: () => false,
    getURL: () => `${origin}/settings`,
    on: vi.fn(),
    once: vi.fn(),
  };
  const dispose = registerPasskeys({
    vault: vault as unknown as PasswordVault,
    profileFor: () => "profile-1",
    windows: {
      profileOf: () => undefined,
      sheet: () => null,
      show: vi.fn(),
      hide: vi.fn(),
    },
    onVaultChanged: vi.fn(),
  });
  const begin = () => {
    const id = randomUUID();
    const answer = handlers.get("catamorphic:passkey-begin")?.(
      {
        sender: guest,
        senderFrame: { detached: false, parent: null, origin },
      },
      {
        id,
        kind: "create",
        mediation: "modal",
        focused: true,
        options: {
          challenge: "Y2hhbGxlbmdl",
          rp: { name: "Lab" },
          user: { id: "AQID", name: "ada", displayName: "Ada Lovelace" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { userVerification: "required" },
        },
      },
    ) as Promise<PasskeyAnswer>;
    return { id, answer };
  };
  const shown = (): PasskeyRequest[] =>
    host.send.mock.calls
      .filter(([channel]) => channel === "catamorphic:passkey-request")
      .map(([, request]) => request as PasskeyRequest);
  return {
    vault,
    host: host as unknown as WebContents,
    begin,
    shown,
    dispose,
    setTouchId: (value: boolean) => {
      touchId = value;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  handlers.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("passkey sheets follow Touch ID", () => {
  it("offers the passkey in place once Touch ID becomes available", async () => {
    const tab = setup();
    const { id } = tab.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.shown()).toEqual([
      expect.objectContaining({
        id,
        unavailable: "verification-unavailable",
        verifies: false,
      }),
    ]);

    // Nothing changed: the sheet is left alone.
    await vi.advanceTimersByTimeAsync(VERIFICATION_WATCH_MS * 3);
    expect(tab.shown()).toHaveLength(1);

    // The lid opens.
    tab.setTouchId(true);
    await vi.advanceTimersByTimeAsync(VERIFICATION_WATCH_MS);
    expect(tab.shown()).toHaveLength(2);
    expect(tab.shown()[1]).toMatchObject({ id, verifies: true });
    expect(tab.shown()[1]?.unavailable).toBeUndefined();

    // The sheet that now offers Save answers through Touch ID.
    await expect(
      handlers.get("catamorphic:passkey-requests")?.({ sender: tab.host }),
    ).toEqual([expect.objectContaining({ id, verifies: true })]);

    // And the lid closes again.
    tab.setTouchId(false);
    await vi.advanceTimersByTimeAsync(VERIFICATION_WATCH_MS);
    expect(tab.shown()[2]).toMatchObject({
      id,
      unavailable: "verification-unavailable",
      verifies: false,
    });
    tab.dispose();
  });

  it("stops checking once no sheet waits", async () => {
    const tab = setup();
    const { id, answer } = tab.begin();
    await vi.advanceTimersByTimeAsync(0);
    const checks = tab.vault.canVerifyUser.mock.calls.length;
    await vi.advanceTimersByTimeAsync(VERIFICATION_WATCH_MS);
    expect(tab.vault.canVerifyUser.mock.calls.length).toBeGreaterThan(checks);

    await handlers.get("catamorphic:passkey-cancel")?.(
      { sender: tab.host },
      { id },
    );
    await expect(answer).resolves.toEqual({
      status: "error",
      name: "NotAllowedError",
    });
    await vi.advanceTimersByTimeAsync(VERIFICATION_WATCH_MS);
    const stopped = tab.vault.canVerifyUser.mock.calls.length;
    await vi.advanceTimersByTimeAsync(VERIFICATION_WATCH_MS * 5);
    expect(tab.vault.canVerifyUser.mock.calls.length).toBe(stopped);
    expect(vi.getTimerCount()).toBe(0);
    tab.dispose();
  });
});

import { describe, expect, it } from "vitest";
import { electronLaunchArgs } from "./harness-args.js";

const MADE_UP_HOSTS_FAIL_HERE =
  "--host-resolver-rules=MAP *.test ~NOTFOUND, MAP *.example ~NOTFOUND, MAP *.invalid ~NOTFOUND";

describe("electronLaunchArgs", () => {
  it("answers the hosts tests make up on the machine, not through its resolver", () => {
    expect(
      electronLaunchArgs({ cdpPort: 9342, ci: "true", platform: "darwin" }),
    ).toContain(MADE_UP_HOSTS_FAIL_HERE);
  });
  it("isolates fake credentials from the macOS Keychain", () => {
    expect(
      electronLaunchArgs({
        cdpPort: 9342,
        ci: undefined,
        platform: "darwin",
        useMockKeychain: true,
      }),
    ).toContain("--use-mock-keychain");
    expect(
      electronLaunchArgs({
        cdpPort: 9342,
        ci: undefined,
        platform: "darwin",
        useMockKeychain: false,
      }),
    ).not.toContain("--use-mock-keychain");
  });
  it("plays a recording into the synthetic microphone once", () => {
    expect(
      electronLaunchArgs({
        cdpPort: 9342,
        ci: undefined,
        platform: "linux",
        fakeAudioCapture: "/tmp/request.wav",
      }),
    ).toEqual([
      ".",
      "--remote-debugging-port=9342",
      "--use-fake-device-for-media-stream",
      MADE_UP_HOSTS_FAIL_HERE,
      "--use-file-for-fake-audio-capture=/tmp/request.wav%noloop",
    ]);
  });

  it("disables Chromium's SUID sandbox only on Linux CI runners", () => {
    expect(
      electronLaunchArgs({ cdpPort: 9342, ci: "true", platform: "linux" }),
    ).toEqual([
      ".",
      "--remote-debugging-port=9342",
      "--use-fake-device-for-media-stream",
      MADE_UP_HOSTS_FAIL_HERE,
      "--no-sandbox",
    ]);
  });

  it("keeps sandboxed renderers there for suites that need them", () => {
    expect(
      electronLaunchArgs({
        cdpPort: 9342,
        ci: "true",
        platform: "linux",
        sandboxedRenderers: true,
      }),
    ).toEqual([
      ".",
      "--remote-debugging-port=9342",
      "--use-fake-device-for-media-stream",
      MADE_UP_HOSTS_FAIL_HERE,
      "--no-sandbox",
      "--enable-sandbox",
    ]);
  });

  it("preserves the normal Electron sandbox outside Linux CI", () => {
    expect(
      electronLaunchArgs({ cdpPort: 9342, ci: undefined, platform: "linux" }),
    ).toEqual([
      ".",
      "--remote-debugging-port=9342",
      "--use-fake-device-for-media-stream",
      MADE_UP_HOSTS_FAIL_HERE,
    ]);
    expect(
      electronLaunchArgs({ cdpPort: 9342, ci: "true", platform: "darwin" }),
    ).toEqual([
      ".",
      "--remote-debugging-port=9342",
      "--use-fake-device-for-media-stream",
      MADE_UP_HOSTS_FAIL_HERE,
    ]);
  });
});

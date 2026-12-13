import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PREFS, normalizePrefs } from "../shared/app-prefs.js";
import { PrefsStore } from "./prefs.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function store(): { file: string; value: PrefsStore } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-prefs-"));
  directories.push(directory);
  const file = path.join(directory, "prefs.json");
  return { file, value: new PrefsStore(file) };
}

describe("PrefsStore", () => {
  it("starts fresh profiles with top tabs and no frame", () => {
    expect(store().value.load()).toMatchObject({
      tabPlacement: "top",
      headerPlacement: "top",
      contentFrame: false,
    });
  });

  it("defaults session presentation state to empty lists", () => {
    expect(normalizePrefs({})).toEqual(DEFAULT_PREFS);
  });

  it("starts the dock folded on the right and keeps the person's choice", () => {
    expect(normalizePrefs({})).toMatchObject({
      dockCollapsed: true,
      dockSide: "right",
    });
    expect(normalizePrefs({ dockCollapsed: true }).dockCollapsed).toBe(true);
    expect(normalizePrefs({ dockCollapsed: false }).dockCollapsed).toBe(false);
    expect(normalizePrefs({ dockCollapsed: "yes" }).dockCollapsed).toBe(true);
    expect(normalizePrefs({ dockSide: "left" }).dockSide).toBe("left");
  });

  it("shows the window buttons unless turned off", () => {
    expect(normalizePrefs({}).windowButtons).toBe(true);
    expect(normalizePrefs({ windowButtons: false }).windowButtons).toBe(false);
    expect(normalizePrefs({ windowButtons: "no" }).windowButtons).toBe(true);
  });

  it("keeps closed windows' tabs unless turned on", () => {
    expect(normalizePrefs({}).closeWindowClosesTabs).toBe(false);
    expect(
      normalizePrefs({ closeWindowClosesTabs: true }).closeWindowClosesTabs,
    ).toBe(true);
    expect(
      normalizePrefs({ closeWindowClosesTabs: "yes" }).closeWindowClosesTabs,
    ).toBe(false);
  });

  it("keeps each choice for how a running turn reads, and only those", () => {
    for (const choice of ["all", "latest", "notes"])
      expect(normalizePrefs({ chatWorkLive: choice }).chatWorkLive).toBe(
        choice,
      );
    expect(normalizePrefs({ chatWorkLive: "steps" }).chatWorkLive).toBe("all");
  });

  it("normalizes and deduplicates persisted session ids", () => {
    expect(
      normalizePrefs({
        unreadSessionIds: ["unread", null, "unread"],
      }),
    ).toMatchObject({
      unreadSessionIds: ["unread"],
    });
  });

  it("persists session state while preserving unknown preferences", () => {
    const { file, value } = store();
    fs.writeFileSync(file, '{"futureSetting":true}\n');

    value.save({
      unreadSessionIds: ["session-b"],
    });

    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
      futureSetting: true,
      unreadSessionIds: ["session-b"],
    });
  });
});

it("requires an explicit GitHub CLI opt-in and persists disconnect", () => {
  const { value, file } = store();
  expect(normalizePrefs({}).githubCliEnabled).toBe(false);
  expect(normalizePrefs({ githubCliEnabled: "true" }).githubCliEnabled).toBe(
    false,
  );
  value.save({ githubCliEnabled: true });
  expect(new PrefsStore(file).load().githubCliEnabled).toBe(true);
  value.save({ githubCliEnabled: false });
  expect(new PrefsStore(file).load().githubCliEnabled).toBe(false);
});

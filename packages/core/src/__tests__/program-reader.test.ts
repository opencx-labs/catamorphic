import type { ProjectDraft } from "@catamorphic/git";
import { describe, expect, it } from "vitest";
import { readProgramFile } from "../services/program-reader.js";

/** A working tree whose read of any file ends as given. */
const tree = (read: () => Promise<string>) =>
  ({ readFile: read }) as unknown as ProjectDraft;

const failure = (code: string) =>
  Object.assign(new Error(`${code}: the read failed`), { code });

describe("a program file read from a working tree", () => {
  it("is its content", async () => {
    expect(
      await readProgramFile(
        tree(async () => "{}"),
        null,
        ".work/project.json",
      ),
    ).toBe("{}");
  });

  it.each(["ENOENT", "ENOTDIR", "EISDIR"])(
    "is absent when no file is there (%s)",
    async (code) => {
      expect(
        await readProgramFile(
          tree(async () => {
            throw failure(code);
          }),
          null,
          ".work/project.json",
        ),
      ).toBeNull();
    },
  );

  it("throws a read that failed, instead of answering that the file is absent", async () => {
    // Taken for absent, a project's manifest would give way to the default
    // Environment policy.
    for (const error of [
      failure("EIO"),
      failure("EMFILE"),
      new Error("Symbolic links cannot be read or written here"),
    ])
      await expect(
        readProgramFile(
          tree(async () => {
            throw error;
          }),
          null,
          ".work/project.json",
        ),
      ).rejects.toBe(error);
  });
});

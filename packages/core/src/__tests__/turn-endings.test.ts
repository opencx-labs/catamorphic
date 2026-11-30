import { describe, expect, it } from "vitest";
import {
  continuationPrompt,
  cutShortMessage,
  cutShortNote,
  endingLine,
  type UnaskedEnding,
  unaskedEnding,
} from "../services/sessions/turn-endings.js";

/*
 * Why a turn ended, and the words for it (ADR 0357). Nothing an agent or a
 * person reads about a turn nobody stopped says, or lets them infer, that
 * somebody did.
 */

const UNASKED: UnaskedEnding[] = [
  { cause: "host_stopped" },
  { cause: "process_ended", signal: "SIGTERM" },
  { cause: "process_ended", exitCode: 137 },
  { cause: "process_ended" },
  { cause: "machine_lost" },
];

describe("why an attempt's end is nobody's stop", () => {
  it("takes a stop made while Work was stopping as Work's", () => {
    expect(
      unaskedEnding({ status: "interrupted" }, { hostStopping: true }),
    ).toEqual({ cause: "host_stopped" });
  });

  it("takes a harness that ended its own turn, unasked, as its process ending", () => {
    expect(
      unaskedEnding({ status: "interrupted" }, { hostStopping: false }),
    ).toEqual({ cause: "process_ended" });
  });

  it("takes a failure with a process exit as the process ending, with how", () => {
    expect(
      unaskedEnding(
        {
          status: "failed",
          error: { message: "terminated by signal SIGKILL" },
          process: { signal: "SIGKILL" },
        },
        { hostStopping: false },
      ),
    ).toEqual({ cause: "process_ended", signal: "SIGKILL" });
  });

  it("leaves a failure its harness named as that failure, whatever its process did", () => {
    expect(
      unaskedEnding(
        {
          status: "failed",
          error: { message: "401 token expired", kind: "auth" },
          process: { exitCode: 1 },
        },
        { hostStopping: false },
      ),
    ).toBeUndefined();
  });

  it("has nothing to say of a completed turn or an ordinary failure", () => {
    expect(
      unaskedEnding({ status: "completed" }, { hostStopping: true }),
    ).toBeUndefined();
    expect(
      unaskedEnding(
        { status: "failed", error: { message: "The model refused." } },
        { hostStopping: true },
      ),
    ).toBeUndefined();
  });
});

describe("the words for a turn nobody stopped", () => {
  it.each(UNASKED)(
    "tell the agent what happened and that nobody asked it to stop (%o)",
    (ending) => {
      for (const text of [continuationPrompt(ending), cutShortNote(ending)]) {
        expect(text).toContain("Nobody asked you to stop");
        expect(text).toContain("First check what was already done");
        expect(text).not.toMatch(/as you asked|you stopped|person stopped/i);
        // Plain words for people and agents: no long dashes.
        expect(text).not.toMatch(/[–—]/);
      }
    },
  );

  it("name how a process ended when that is known", () => {
    expect(cutShortMessage({ cause: "process_ended", signal: "SIGTERM" })).toBe(
      "The agent's process ended before this turn finished (signal SIGTERM). Nobody stopped it.",
    );
    expect(cutShortMessage({ cause: "process_ended", exitCode: 137 })).toBe(
      "The agent's process ended before this turn finished (exit code 137). Nobody stopped it.",
    );
    expect(
      continuationPrompt({ cause: "process_ended", exitCode: 137 }),
    ).toContain("your own process ended unexpectedly (exit code 137)");
  });

  it("say plainly that quitting Work is not a stop of the turn", () => {
    expect(cutShortMessage({ cause: "host_stopped" })).toBe(
      "Work stopped (it quit, restarted or was ended) while this turn was running, so the turn was cut short. Quitting Work does not stop a turn: nobody stopped this one.",
    );
  });

  it("say a lost machine's turn was cut short, as before, and now that nobody asked", () => {
    expect(continuationPrompt(null)).toBe(
      continuationPrompt({ cause: "machine_lost" }),
    );
    expect(continuationPrompt(null)).toContain(
      "because the machine running it stopped",
    );
  });
});

describe("a turn's ending as its chat's transcript says it", () => {
  it("names who stopped it, and how when it was not the chat's own stop", () => {
    expect(
      endingLine({
        ending: { cause: "stopped", by: "amira" },
        continued: false,
      }),
    ).toBe("This turn was stopped by amira before it finished.");
    expect(
      endingLine({
        ending: { cause: "stopped", by: "amira", through: "message" },
        continued: false,
      }),
    ).toBe(
      "This turn was stopped by amira (a message sent to run at once took its place) before it finished.",
    );
    expect(
      endingLine({
        ending: { cause: "stopped", by: "amira", through: "closing" },
        continued: false,
      }),
    ).toContain("(the chat was closed or archived)");
  });

  it.each(UNASKED)(
    "never reads as a stop when nobody stopped it (%o)",
    (ending) => {
      for (const continued of [true, false]) {
        const line = endingLine({ ending, continued });
        expect(line).not.toContain("was stopped by");
        expect(line).toContain(
          continued
            ? "It continued by itself."
            : "It did not continue by itself: it waits for a message.",
        );
      }
    },
  );
});

import { describe, expect, it } from "vitest";
import { inTurn } from "../serial-locks.js";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("work in turn, stopped by its caller (ADR 0383)", () => {
  it("answers a caller whose work began only once that work has ended", async () => {
    const locks = new Map<string, Promise<unknown>>();
    const stop = new AbortController();
    let began = false;
    let ended = false;
    const turn = inTurn({
      locks,
      key: "mirror",
      signal: stop.signal,
      work: async () => {
        began = true;
        // Seen the abort, it takes a while to put things back.
        await new Promise<void>((resolve) =>
          stop.signal.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        await sleep(100);
        ended = true;
        throw stop.signal.reason;
      },
    });
    while (!began) await sleep(5);

    stop.abort(new Error("stopped"));
    await expect(turn).rejects.toThrow("stopped");

    expect(ended).toBe(true);
  });

  it("stops a caller still waiting at once, its work never run, and the queue goes on", async () => {
    const locks = new Map<string, Promise<unknown>>();
    let release: () => void = () => {};
    const first = inTurn({
      locks,
      key: "mirror",
      work: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    const stop = new AbortController();
    let ran = false;
    const waiting = inTurn({
      locks,
      key: "mirror",
      signal: stop.signal,
      work: async () => {
        ran = true;
      },
    });
    let thirdRan = false;
    const third = inTurn({
      locks,
      key: "mirror",
      work: async () => {
        thirdRan = true;
      },
    });

    stop.abort(new Error("stopped"));
    await expect(waiting).rejects.toThrow("stopped");
    expect(thirdRan).toBe(false);
    release();
    await first;
    await third;

    expect(ran).toBe(false);
    expect(thirdRan).toBe(true);
    expect(locks.size).toBe(0);
  });
});

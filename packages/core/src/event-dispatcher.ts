import type { CatamorphicCore } from "./core.js";
import { PollPacer } from "./services/work-wakeups.js";

/**
 * Deliver Project Events: webhooks, chat events and polled events start the
 * workflows bound to them within about a second. Every host that runs
 * workflows starts one. It waits `pollEveryMs` after each delivery pass;
 * with the host's `idlePollMs` it waits that long while nothing arrives,
 * and an event recorded in this process wakes it at once (ADR 0229). An
 * event its emitter waits for (ADR 0355) ends even the wait after a
 * delivery pass: a turn is held until its runs start (ADR 0358).
 */
export function startEventDispatcher(input: {
  core: Pick<CatamorphicCore, "dispatchEvents"> &
    Partial<Pick<CatamorphicCore, "wakeups" | "idlePollMs">>;
  pollEveryMs?: number;
  idlePollMs?: number;
}): { stop: () => Promise<void> } {
  const stop = new AbortController();
  const pacer = new PollPacer({
    quickMs: input.pollEveryMs ?? 1_000,
    idleMs: input.idlePollMs ?? input.core.idlePollMs,
    signal: stop.signal,
    wakeups: input.core.wakeups,
    topic: "events",
    urgentTopic: "waited",
  });
  const loop = async () => {
    while (!stop.signal.aborted) {
      const dispatched = await input.core.dispatchEvents().catch((error) => {
        console.warn("[catamorphic] Event dispatch failed", error);
        return 0;
      });
      if (dispatched > 0) pacer.busy();
      if (stop.signal.aborted) return;
      await pacer.wait();
    }
  };
  const pending = loop();
  return {
    stop: async () => {
      stop.abort();
      await pending;
    },
  };
}

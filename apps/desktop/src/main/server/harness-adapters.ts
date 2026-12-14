import {
  type AttemptControl,
  type AttemptHost,
  type AttemptStart,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEvent,
  NO_CAPABILITIES,
} from "@catamorphic/agent-protocol/runner";
import { friendlyTurnError } from "./agent-errors.js";

/** The adapter an attempt runs on, and the attempt as it should start. */
export interface PreparedAttempt {
  adapter: HarnessAdapter;
  attempt: AttemptStart;
}

/** Who failed, for errors rewritten into words the person can act on. */
export interface AgentErrorLabels {
  agentName: string;
  /** The harness or model provider: "Claude Code", "OpenRouter". */
  providerLabel: string;
}

/**
 * A desktop agent's harness (ADR 0198): an adapter whose attempt needs
 * readying first, on the host, before the harness starts. The integrity
 * pinned executable may still be downloading, or a project secret still
 * resolving, so `prepare` may take a while; it says what it waits for on
 * the turn's activity line through `report`. The attempt is running
 * meanwhile, and an interrupt ends it at once. Failed turns carry friendly
 * errors; a failure to get ready is this machine's, said as it is.
 *
 * The id and capabilities are the inner adapter's, stated up front: the
 * runner reports them before the attempt starts.
 */
export function desktopAdapter({
  id,
  capabilities,
  prepare,
  errors,
}: {
  id: string;
  capabilities: () => HarnessCapabilities;
  prepare: (
    attempt: AttemptStart,
    report: (activity: string) => void,
  ) => Promise<PreparedAttempt>;
  errors?: AgentErrorLabels;
}): HarnessAdapter {
  return {
    id,
    capabilities,
    start: (attempt, host, local) => {
      const friendly = errors ? friendlyHost({ host, errors }) : host;
      let inner: AttemptControl | undefined;
      let readied = false;
      // Stopped while still getting ready: the turn ends now, and whatever
      // `prepare` waits for (a shared download) goes on for the next one.
      let stopped = false;
      let endEarly = () => {};
      const ended = new Promise<void>((resolve) => {
        endEarly = resolve;
      });
      const ready = prepare(attempt, (activity) => {
        if (!stopped) host.emit({ type: "status", text: activity });
      }).then((prepared) => {
        readied = true;
        if (stopped) return undefined;
        inner = prepared.adapter.start(prepared.attempt, friendly, local);
        return inner;
      });
      const finished = Promise.race([
        ready
          .then((control) => control?.finished)
          .catch((error: unknown) => {
            if (stopped) return;
            (readied ? friendly : host).emit({
              type: "turn.completed",
              status: "failed",
              error: {
                message: error instanceof Error ? error.message : String(error),
              },
            });
          }),
        ended,
      ]);
      return {
        steer: async (input) => {
          const control = await ready.catch(() => undefined);
          return control ? control.steer(input) : false;
        },
        interrupt: (input) => {
          if (inner) inner.interrupt(input);
          else if (!stopped) {
            stopped = true;
            host.emit({ type: "turn.completed", status: "interrupted" });
            endEarly();
          }
        },
        finished,
      };
    },
  };
}

/** The host as the adapter sees it: failed turns say what to do next. */
function friendlyHost({
  host,
  errors,
}: {
  host: AttemptHost;
  errors: AgentErrorLabels;
}): AttemptHost {
  const emit = (event: HarnessEvent) =>
    host.emit(
      event.type === "turn.completed" && event.error
        ? {
            ...event,
            error: friendlyTurnError({ error: event.error, ...errors }),
          }
        : event,
    );
  return {
    emit,
    callTool: (input) => host.callTool(input),
    authorize: (input) => host.authorize(input),
    request: (key, request, options) => host.request(key, request, options),
    nativeState: host.nativeState,
    replaceThread: () => host.replaceThread(),
    signal: host.signal,
    now: () => host.now(),
  };
}

/**
 * An agent that cannot run (an unconsented, invalid or unsupported project
 * agent) but must never hang a turn: every attempt fails at once with the
 * message, which says how to fix it. Its id never matches a real harness,
 * so once the blocker clears the chat starts a thread on the real one.
 */
export function unavailableAdapter(message: string): HarnessAdapter {
  return {
    id: "unavailable",
    capabilities: () => NO_CAPABILITIES,
    start: () => {
      throw new Error(message);
    },
  };
}

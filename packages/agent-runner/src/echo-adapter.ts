import { randomUUID } from "node:crypto";
import type { JsonValue } from "@catamorphic/agent-protocol";
import {
  type AttemptControl,
  type AttemptHost,
  type AttemptStart,
  type HarnessAdapter,
  type HarnessCapabilities,
  RequestClosedError,
} from "@catamorphic/agent-protocol/runner";

const CAPABILITIES: HarnessCapabilities = {
  steer: true,
  interrupt: true,
  retry: true,
  fork: true,
  rollback: true,
  questions: true,
  approvals: true,
  elicitations: false,
  toolSearch: false,
  subagents: false,
  streamsText: true,
  streamsReasoning: false,
  nativeState: "store",
  ids: { thread: "strong", turn: "strong", item: "strong" },
};

/**
 * A deterministic harness for tests, e2e runs and fake-agent hosts. It
 * answers `Echo: <message>` and follows directives in the message:
 *
 * - `[[tool <name> <json>]]` calls a host tool
 * - `[[approve <server> <tool>]]` asks the tool policy
 * - `[[ask <question>]]` asks the person and echoes the answer
 * - `[[wait <ms>]]` works for a while (interruptible)
 * - `[[hang]]` works until interrupted
 * - `[[until-heard <text>]]` works until its input, or something steered
 *   in, says the text (interruptible): a turn that ends on what it hears,
 *   however long that takes to arrive
 * - `[[fail <message>]]` fails the turn
 * - `[[die <signal or code>]]` ends the turn as a harness whose process
 *   ended with nobody asking does: by that signal (`SIGKILL`) or exit code
 * - `[[title <text>]]` sets the chat title
 * - `[[env <NAME>]]` says the variable as the attempt's environment has it
 * - `[[big <n>]]` says, and stores under subpath `big`, n three-byte characters
 * - `[[late <ms>]]` stores the turn a moment (or `ms`) after it ended,
 *   interrupted too, as a harness that writes its transcript on its way out
 *   does
 * - `[[refuse-steers]]` refuses steered input, as a harness that cannot take
 *   input mid-turn: the turn restarts with it
 * - `[[defer-steers]]` takes steered input in at its next step (the end of
 *   a directive), as a harness mid-answer does: until then it is unread
 * - `[[read-on-stop]]` (with `[[defer-steers]]`) takes it in as it is
 *   interrupted, as a harness whose step had already folded it in
 * - `[[rate-limit <ms>]]` works for a while, then fails the turn's first
 *   attempt as a rate limit Work retries; a retry passes it by
 * - `[[slow-start <ms>]]` takes a while to begin a turn's first attempt
 *   (no thread, no turn yet), as a harness still starting does
 * - `[[forgot]]` finds the thread it resumes gone, as an ACP agent whose
 *   sandbox was replaced does: it says so, asks Work for a new thread's
 *   input and goes on in a new thread told it (ADR 0379), or fails when
 *   refused; `[[forgot unopened]]` fails to open the new thread once told;
 *   `[[forgot after <ms>]]` asks only that long after saying so (sooner
 *   when interrupted);
 *   `[[forgot late]]` finds it gone only after the turn began
 *
 * Its native state is the list of turns it saw, stored with Work, so a
 * restored thread remembers ("turn 3") wherever it resumes.
 */
export class EchoAdapter implements HarnessAdapter {
  readonly id = "echo";

  capabilities(): HarnessCapabilities {
    return CAPABILITIES;
  }

  start(attempt: AttemptStart, host: AttemptHost): AttemptControl {
    let interrupted = false;
    let wake: (() => void) | undefined;
    /** Ends an `[[until-heard]]` step's wait: something was steered in. */
    let heard: (() => void) | undefined;
    const steered: string[] = [];
    /** Accepted, not taken in yet (`[[defer-steers]]`). */
    const deferred: Array<{ itemId: string; text: string }> = [];
    const takeDeferred = () => {
      const taken = deferred.splice(0);
      if (taken.length === 0) return;
      steered.push(...taken.map((input) => input.text));
      host.emit({
        type: "input.consumed",
        itemIds: taken.map((input) => input.itemId),
      });
    };
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    const run = async () => {
      const slowStart = directives(attempt.input?.text ?? "").find(
        (directive) => directive.split(" ")[0] === "slow-start",
      );
      if (slowStart && attempt.reason === "initial") {
        await sleep(Number(slowStart.split(" ")[1]) || 1_000);
        if (interrupted) {
          host.emit({ type: "turn.completed", status: "interrupted" });
          return;
        }
      }
      let thread = attempt.thread;
      let input = attempt.input;
      const forgot = directives(input?.text ?? "").find(
        (directive) => directive.split(" ")[0] === "forgot",
      );
      const resuming = thread.mode === "resume" || thread.mode === "restore";
      /** The thread it resumes is gone: Work hears, and is asked for a new one's input. */
      const lose = async () => {
        const reason = "Its earlier session is gone.";
        host.emit({ type: "thread.lost", reason });
        const after = forgot?.match(/^forgot after (\d+)$/)?.[1];
        if (after) await sleep(Number(after));
        return { reason, told: await host.replaceThread() };
      };
      if (resuming && forgot && forgot !== "forgot late") {
        const { reason, told } = await lose();
        if (!told || forgot === "forgot unopened") {
          host.emit({
            type: "turn.completed",
            status: "failed",
            error: {
              message: told
                ? "The echo agent couldn't open a new session."
                : "The echo agent couldn't reopen its earlier session.",
            },
          });
          return;
        }
        host.emit({ type: "thread.replaced", reason });
        thread = { mode: "fresh", providerThreadId: thread.providerThreadId };
        input = {
          ...(input ?? { itemId: "", attachments: [] }),
          text: told.text,
        };
      }
      const ref =
        thread.mode === "fresh"
          ? { id: randomUUID(), strength: "strong" as const }
          : thread.mode === "fork"
            ? { id: randomUUID(), strength: "strong" as const }
            : thread.nativeRef;
      host.emit({ type: "thread", ref });
      const seen =
        thread.mode === "fresh"
          ? []
          : thread.mode === "fork"
            ? await forkedFrom(host, thread)
            : ((await host.nativeState.load({})) ?? []);
      const turnNumber = seen.length + 1;
      host.emit({
        type: "turn.started",
        ref: { id: `${ref.id}:${turnNumber}`, strength: "strong" },
      });
      // Found gone once the turn began: too late for a new thread.
      if (resuming && forgot === "forgot late") {
        const { told } = await lose();
        host.emit({
          type: "turn.completed",
          status: "failed",
          error: {
            message: told
              ? "The echo agent was given a new thread mid-turn."
              : "The echo agent lost its session mid-turn.",
          },
        });
        return;
      }
      const text = input?.text ?? lastText(seen) ?? "";
      for (const directive of directives(text)) {
        if (interrupted) break;
        // The step before this one ended: what was steered meanwhile is in.
        takeDeferred();
        const [name, ...rest] = directive.split(" ");
        const argument = rest.join(" ");
        if (name === "tool") {
          const [tool = "tool", ...json] = rest;
          const key = `tool:${tool}:${randomUUID()}`;
          const input = parseJson(json.join(" "));
          host.emit({
            type: "item.started",
            key,
            item: {
              kind: "tool_call",
              tool,
              server: "workspace",
              description: null,
              input,
              result: null,
              error: null,
            },
          });
          try {
            const result = await host.callTool({
              name: tool,
              input,
              itemKey: key,
            });
            host.emit({
              type: "item.completed",
              key,
              status: result.isError ? "failed" : "completed",
              item: { result: JSON.parse(JSON.stringify(result)) as JsonValue },
            });
          } catch (error) {
            host.emit({
              type: "item.completed",
              key,
              status: "failed",
              item: {
                error: error instanceof Error ? error.message : String(error),
              },
            });
          }
        } else if (name === "approve") {
          const [server = "server", tool = "tool"] = rest;
          const verdict = await host.authorize({ server, tool, input: {} });
          say(
            host,
            `approval:${randomUUID()}`,
            verdict.allowed ? `Allowed ${tool}.` : verdict.message,
          );
        } else if (name === "ask") {
          try {
            const response = await host.request(`ask:${randomUUID()}`, {
              kind: "question",
              blocking: true,
              title: "Question",
              origin: { kind: "tool", id: "ask_user", displayName: "Ask User" },
              questions: [
                {
                  question: argument || "Which one?",
                  header: "Question",
                  multiSelect: false,
                  options: [
                    { label: "Yes", description: "Go ahead" },
                    { label: "No", description: "Stop" },
                  ],
                },
              ],
            });
            say(
              host,
              `answer:${randomUUID()}`,
              response.kind === "question"
                ? `You answered: ${response.answers.join(", ")}`
                : "No answer.",
            );
          } catch (error) {
            if (!(error instanceof RequestClosedError)) throw error;
          }
        } else if (name === "wait") {
          host.emit({ type: "status", text: "Waiting" });
          await sleep(Number(argument) || 1_000);
        } else if (name === "hang") {
          host.emit({ type: "status", text: "Working" });
          while (!interrupted) await sleep(60_000);
        } else if (name === "until-heard") {
          host.emit({ type: "status", text: "Working" });
          // What a prompt carried counts as much as what was steered in:
          // input that arrived before the attempt began is in its text.
          const said = () =>
            [stripDirectives(text), ...steered].some((part) =>
              part.includes(argument),
            );
          while (!interrupted && !said())
            await new Promise<void>((resolve) => {
              wake = resolve;
              heard = resolve;
            });
        } else if (name === "rate-limit") {
          if (attempt.reason !== "initial") continue;
          await sleep(Number(argument) || 1_000);
          if (interrupted) break;
          host.emit({
            type: "turn.completed",
            status: "failed",
            error: {
              message: "429 rate limit exceeded",
              kind: "rate_limit",
              retrySafe: true,
            },
          });
          return;
        } else if (name === "die") {
          const code = Number(argument);
          host.emit({
            type: "turn.completed",
            status: "failed",
            error: {
              message: `The echo harness's process ended (${argument || "unknown"}).`,
            },
            process: Number.isInteger(code)
              ? { exitCode: code }
              : argument
                ? { signal: argument }
                : {},
          });
          return;
        } else if (name === "fail") {
          host.emit({
            type: "turn.completed",
            status: "failed",
            error: { message: argument || "The echo harness failed." },
          });
          return;
        } else if (name === "env") {
          const value = attempt.env[argument];
          say(
            host,
            `env:${randomUUID()}`,
            value === undefined
              ? `${argument} is not set`
              : `${argument}=${value}`,
          );
        } else if (name === "title") {
          host.emit({ type: "title", text: argument });
        } else if (name === "big") {
          // Larger than one host read in UTF-8: the message is shortened,
          // the stored entry must arrive whole.
          const big = "界".repeat(Number(argument) || 400_000);
          say(host, `big:${randomUUID()}`, big);
          await host.nativeState.append({
            subpath: "big",
            entries: [{ big }],
          });
        }
      }
      const late = directives(text).find(
        (directive) => directive.split(" ")[0] === "late",
      );
      const store = () =>
        host.nativeState.append({ entries: [{ turn: turnNumber, text }] });
      const storeLate = async () => {
        const given = Number(late?.split(" ")[1]);
        const ms = Number.isNaN(given) ? LATE_STORE_MS : given;
        await new Promise((resolve) => setTimeout(resolve, ms));
        await store();
      };
      if (!interrupted) takeDeferred();
      if (interrupted) {
        host.emit({ type: "turn.completed", status: "interrupted" });
        if (late) await storeLate();
        return;
      }
      const reply = `Echo: ${stripDirectives(text)}${seen.length ? ` (turn ${turnNumber})` : ""}`;
      const key = `reply:${turnNumber}`;
      host.emit({
        type: "item.started",
        key,
        item: { kind: "assistant_message", text: "", agentId: null },
      });
      const half = Math.ceil(reply.length / 2);
      host.emit({
        type: "item.delta",
        key,
        field: "text",
        text: reply.slice(0, half),
      });
      host.emit({
        type: "item.delta",
        key,
        field: "text",
        text: reply.slice(half),
      });
      for (const steer of steered)
        host.emit({
          type: "item.delta",
          key,
          field: "text",
          text: `\nSteered: ${steer}`,
        });
      host.emit({ type: "item.completed", key, status: "completed" });
      if (!late) await store();
      host.emit({
        type: "usage",
        usage: {
          inputTokens: text.length,
          outputTokens: reply.length,
          model: "echo",
        },
      });
      host.emit({
        type: "turn.completed",
        status: "completed",
        ref: { id: `${ref.id}:${turnNumber}`, strength: "strong" },
      });
      if (late) await storeLate();
    };
    const finished = run().catch((error: unknown) => {
      host.emit({
        type: "turn.completed",
        status: "failed",
        error: {
          message: error instanceof Error ? error.message : String(error),
        },
      });
    });
    const refusesSteers = directives(attempt.input?.text ?? "").includes(
      "refuse-steers",
    );
    const defersSteers = directives(attempt.input?.text ?? "").includes(
      "defer-steers",
    );
    const readsOnStop = directives(attempt.input?.text ?? "").includes(
      "read-on-stop",
    );
    return {
      steer: async (input) => {
        if (refusesSteers) return false;
        if (defersSteers) {
          deferred.push({ itemId: input.itemId, text: input.text });
          return true;
        }
        steered.push(input.text);
        host.emit({ type: "input.consumed", itemIds: [input.itemId] });
        heard?.();
        return true;
      },
      interrupt: ({ cause }) => {
        // What it was told, for tests: a real harness acts on it (ADR 0357).
        if (!interrupted)
          host.emit({
            type: "diagnostic",
            level: "info",
            message: `echo: told to stop (${cause})`,
          });
        if (readsOnStop && !interrupted) takeDeferred();
        interrupted = true;
        wake?.();
      },
      finished,
    };
  }
}

/** How long after its turn ended a `[[late]]` turn is stored. */
const LATE_STORE_MS = 100;

function say(host: AttemptHost, key: string, text: string): void {
  host.emit({
    type: "item.started",
    key,
    status: "completed",
    item: { kind: "assistant_message", text, agentId: null },
  });
}

function directives(text: string): string[] {
  return [...text.matchAll(/\[\[([^\]]+)\]\]/g)].map((match) =>
    (match[1] ?? "").trim(),
  );
}

function stripDirectives(text: string): string {
  return text
    .replace(/\[\[[^\]]+\]\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function lastText(seen: JsonValue[]): string | undefined {
  const last = seen.at(-1);
  return last &&
    typeof last === "object" &&
    !Array.isArray(last) &&
    typeof last.text === "string"
    ? last.text
    : undefined;
}

function parseJson(text: string): JsonValue {
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

/**
 * A fork's history: the source thread's turns through the fork point, read
 * from the source and kept as this thread's own, as a native fork does.
 */
async function forkedFrom(
  host: AttemptHost,
  thread: Extract<AttemptStart["thread"], { mode: "fork" }>,
): Promise<JsonValue[]> {
  const source =
    (await host.nativeState.load({ thread: thread.source.id })) ?? [];
  const through = Number(thread.throughTurnRef?.id.split(":").at(-1));
  const kept = Number.isFinite(through) ? source.slice(0, through) : source;
  if (kept.length > 0) await host.nativeState.append({ entries: kept });
  return kept;
}

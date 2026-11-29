import type { TurnEnding, TurnError } from "@catamorphic/agent-protocol";

/*
 * Why a turn ended without completing (ADR 0357), in the words each
 * reader gets: the agent whose turn it was, the chat's people, and whoever
 * reads the chat through the session tools. Only `stopped` is someone's
 * stop; nothing here ever tells an agent that a person stopped it when
 * nobody did.
 */

/** An end nobody asked for (ADR 0357). */
export type UnaskedEnding = Exclude<TurnEnding, { cause: "stopped" }>;

/** How a process ended, in a few words, when it is known. */
function exitWords(ending: UnaskedEnding): string {
  if (ending.cause !== "process_ended") return "";
  if (ending.signal) return ` (signal ${ending.signal})`;
  return ending.exitCode === undefined ? "" : ` (exit code ${ending.exitCode})`;
}

/** What cut a turn short, as its agent is told. */
function cutShortBecause(ending: UnaskedEnding): string {
  switch (ending.cause) {
    case "host_stopped":
      return "Work itself stopped (it quit, restarted or was ended) while you were working";
    case "process_ended":
      return `your own process ended unexpectedly${exitWords(ending)}`;
    case "machine_lost":
      return "the machine running it stopped";
  }
}

const CHECK_FIRST =
  "First check what was already done (files, commands, messages) so you do not repeat anything that had side effects.";

/**
 * The text a continuation turn gives the agent (ADRs 0198, 0357): what cut
 * the turn before short, and that nobody asked it to stop.
 */
export function continuationPrompt(ending: TurnEnding | null): string {
  const because =
    ending && ending.cause !== "stopped"
      ? cutShortBecause(ending)
      : cutShortBecause({ cause: "machine_lost" });
  return `Your previous turn was cut short because ${because}. Nobody asked you to stop. Continue where you left off. ${CHECK_FIRST}`;
}

/**
 * What the next turn's input begins with when the turn before it was cut
 * short by nobody's stop and was not continued (ADR 0357).
 */
export function cutShortNote(ending: UnaskedEnding): string {
  return `A note from Work, not from the person: your previous turn in this chat did not finish. It was cut short because ${cutShortBecause(ending)}. Nobody asked you to stop, and nothing here means the person wanted the work paused. ${CHECK_FIRST} Then answer what follows, and carry the earlier work on if it is still wanted.`;
}

/** What a turn cut short by nobody's stop says to the chat's people. */
export function cutShortMessage(ending: UnaskedEnding): string {
  switch (ending.cause) {
    case "host_stopped":
      return "Work stopped (it quit, restarted or was ended) while this turn was running, so the turn was cut short. Quitting Work does not stop a turn: nobody stopped this one.";
    case "process_ended":
      return `The agent's process ended before this turn finished${exitWords(ending)}. Nobody stopped it.`;
    case "machine_lost":
      return "The machine running this turn stopped before it finished.";
  }
}

/** What the chat's notice says when a cut-short turn continues by itself. */
export function continuedNotice(ending: UnaskedEnding): string {
  switch (ending.cause) {
    case "host_stopped":
      return "Work stopped (it quit, restarted or was ended) while the last turn was running. The agent continues where it left off. To end its work, stop the turn.";
    case "process_ended":
      return "The agent's process ended before the last turn finished. The agent continues where it left off.";
    case "machine_lost":
      return "The machine running the last turn stopped. The agent continues where it left off.";
  }
}

/**
 * Why a turn whose attempt ended this way ends, when no one's stop
 * explains it (ADR 0357). Its harness's process ended, with a failure its
 * harness could not name; or it was told to
 * stop while Work itself was stopping; or its harness ended the turn as
 * interrupted with Work having asked nothing, which is something outside
 * Work ending it (a signal its CLI takes as an interrupt), recorded as its
 * process ending.
 */
export function unaskedEnding(
  completion: {
    status: "completed" | "failed" | "interrupted";
    error?: TurnError | null;
    process?: { exitCode?: number; signal?: string };
  },
  input: { hostStopping: boolean },
): UnaskedEnding | undefined {
  if (completion.status === "interrupted")
    return input.hostStopping
      ? { cause: "host_stopped" }
      : { cause: "process_ended" };
  // A failure its harness named (a lost sign-in, a provider's limit) is
  // why the turn ended, whatever its process did after: it keeps its kind
  // and the actions that come with it.
  if (
    completion.status === "failed" &&
    completion.process &&
    completion.error?.kind === undefined
  )
    return { cause: "process_ended", ...completion.process };
  return undefined;
}

/** How someone's stop was asked, when it was not the chat's own stop. */
function stoppedThrough(ending: Extract<TurnEnding, { cause: "stopped" }>) {
  switch (ending.through) {
    case "agent":
      return " (their agent in another chat stopped it)";
    case "message":
      return " (a message sent to run at once took its place)";
    case "closing":
      return " (the chat was closed or archived)";
    default:
      return "";
  }
}

/**
 * A turn's ending as one line of its chat's transcript, for whoever reads
 * the chat through the session tools.
 */
export function endingLine(input: {
  ending: TurnEnding;
  /** A continuation of the turn was queued. */
  continued: boolean;
}): string {
  const { ending } = input;
  if (ending.cause === "stopped")
    return `This turn was stopped by ${ending.by}${stoppedThrough(ending)} before it finished.`;
  return `${cutShortMessage(ending)} ${input.continued ? "It continued by itself." : "It did not continue by itself: it waits for a message."}`;
}

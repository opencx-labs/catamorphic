import {
  type RoutineCommand,
  RoutineCommandSchema,
  RoutineRecordSchema,
  type RoutineSnapshot,
} from "./contract.js";

type Routine = RoutineSnapshot["routines"][number];

interface RoutineMessage {
  /** The host supplies verified original DM text, excluding edits and forwards. */
  text: string;
  eventId: string;
  threadId: string;
  /** The host binds these to the sender and deduplicates commands by event ID. */
  controls: {
    snapshot(): Promise<RoutineSnapshot>;
    command(input: RoutineCommand, requestId: string): Promise<RoutineSnapshot>;
  };
  now?: Date;
}

const scheduleHelp =
  "Choose 5, 10, 15, 30 or 60 minutes. Try “watch <check> every 5m for 2h”.";
const choose = "Give the routine ID from “list routines”.";

function minutes(value: string) {
  const match =
    /^([1-9]\d{0,5}) *(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.exec(
      value,
    );
  return match ? Number(match[1]) * (/h/i.test(match[2] ?? "") ? 60 : 1) : 0;
}

export function plain(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function title(routine: Routine) {
  return `${plain(routine.name)} (${routine.id.slice(0, 8)}) · ${routine.status} · every ${routine.everyMinutes}m`;
}

export function status(routine: Routine) {
  return [
    title(routine),
    routine.nextRunAt && `Next run ${routine.nextRunAt}`,
    routine.expiresAt && `Expires ${routine.expiresAt}`,
    routine.instructions && `Instructions · ${plain(routine.instructions)}`,
    routine.memory && `Memory · ${plain(routine.memory)}`,
    routine.proposedSkill && "Skill change awaiting review.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function history(routine: Routine) {
  const runs = [...routine.runs].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  return [
    title(routine),
    ...runs
      .slice(0, 5)
      .map(
        (run) =>
          `${run.createdAt} · ${run.status}${run.summary ? ` · ${plain(run.summary.slice(0, 320))}` : ""}`,
      ),
    !runs.length && "No runs recorded.",
  ]
    .filter(Boolean)
    .join("\n");
}

function review(routine: Routine) {
  const target = `skill ${routine.id.slice(0, 8)} v${routine.revision}`;
  return [
    title(routine),
    `Current skill · ${plain(routine.skill) || "None"}`,
    routine.proposedSkill
      ? `Proposed skill · ${plain(routine.proposedSkill)}`
      : "No proposed change.",
    routine.canReview &&
      routine.proposedSkill &&
      `Reply “approve ${target}” or “reject ${target}”.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function resolve({
  text,
  snapshot,
  threadId,
  now,
}: {
  text: string;
  snapshot: RoutineSnapshot;
  threadId: string;
  now: Date;
}): RoutineCommand | string | undefined {
  const { checks, routines } = snapshot;
  if (/^(?:list |show )?routines$/i.test(text)) {
    return [
      routines.length ? routines.map(title).join("\n") : "No routines yet.",
      `Available checks · ${checks.map((c) => plain(c.label)).join(", ") || "None"}`,
      scheduleHelp,
    ].join("\n");
  }

  const colon = text.indexOf(":");
  const head = (colon < 0 ? text : text.slice(0, colon)).trim().toLowerCase();
  const body = colon < 0 ? undefined : text.slice(colon + 1).trim();
  const schedule =
    /^(watch|monitor|edit)(?: (.+?))? every (.+?)(?: for (.+))?$/.exec(head);
  const note = /^(note|edit memory|propose skill|edit skill)(?: (.+))?$/.exec(
    head,
  );
  const decision = /^(approve|reject) skill(?: (.+?))? v(\d+)$/.exec(head);
  const control =
    /^(status|history|pause|resume|stop|run|review skill)(?: (.+))?$/.exec(
      head.replace(/^run( .+)? now$/, "run$1"),
    );
  const match = schedule ?? note ?? decision ?? control;
  if (!match || (body !== undefined && !schedule && !note)) return undefined;
  const [, action, target] = match;
  const cadence =
    schedule &&
    RoutineRecordSchema.shape.everyMinutes.safeParse(
      minutes(schedule[3] ?? ""),
    );
  const lifetime = minutes(schedule?.[4] ?? "");
  if (schedule && ((schedule[4] && !lifetime) || body === ""))
    return scheduleHelp;
  const expiry = lifetime
    ? new Date(now.getTime() + lifetime * 60_000).toISOString()
    : undefined;
  if (action === "watch" || action === "monitor") {
    if (!cadence?.success) return scheduleHelp;
    const found = checks.filter(
      (c) => c.id === target || c.label.toLowerCase() === target,
    );
    const check = found[0];
    if (!check || found.length !== 1)
      return "Choose an available check from “list routines”.";
    return {
      action: "create",
      name: check.label,
      check: check.id,
      instructions: body ?? "",
      everyMinutes: cadence.data,
      expiresAt: expiry ?? null,
      threadId,
    };
  }

  // Require the word "routine" before a name. Otherwise "run the tests"
  // could start a routine whose name happens to be "the tests".
  const here = !target || target === "this routine";
  const name = target?.startsWith("routine ") ? target.slice(8) : undefined;
  if (
    target &&
    !here &&
    !name &&
    !/^[\da-f]{8}(?:-[\da-f-]{27})?$/.test(target)
  )
    return undefined;
  const matches = routines.filter((r) => {
    if (here) return r.threadId === threadId;
    if (name) return r.name.toLowerCase() === name;
    return r.id === target || r.id.slice(0, 8) === target;
  });
  const routine = matches[0];
  if (!routine && !target) return undefined;
  if (!routine || matches.length !== 1) return choose;
  const { id, revision } = routine;
  switch (action) {
    case "status":
      return status(routine);
    case "history":
      return history(routine);
    case "review skill":
      return review(routine);
    case "approve":
    case "reject":
      if (!routine.proposedSkill || !routine.canReview)
        return "No skill change available for you to review.";
      if (Number(decision?.[3]) !== revision)
        return `This routine changed. Use “review skill ${id.slice(0, 8)}” again.`;
      return { action, id, revision };
    case "note":
    case "edit memory":
    case "propose skill":
    case "edit skill":
      if (!body) return `Use “${action} ${id.slice(0, 8)}: your text”.`;
      return action === "note" || action === "edit memory"
        ? {
            action: "memory",
            id,
            revision,
            text:
              action === "note" && routine.memory
                ? `${routine.memory}\n${body}`
                : body,
          }
        : { action: "propose", id, revision, text: body };
    case "edit":
      if (!cadence?.success) return scheduleHelp;
      return {
        action,
        id,
        revision,
        name: routine.name,
        instructions: body ?? routine.instructions,
        everyMinutes: cadence.data,
        expiresAt: expiry ?? routine.expiresAt,
      };
    case "pause":
    case "resume":
    case "stop":
    case "run":
      if (action === "run" && routine.status !== "active")
        return "Only active routines can run.";
      return { action, id, revision };
  }
}

/** Resolve a direct Slack request, leaving unrelated chat to the host. */
export async function handleRoutineMessage({
  text,
  eventId,
  threadId,
  controls,
  now = new Date(),
}: RoutineMessage): Promise<string | undefined> {
  // Never extract a command from a quote, code block or multiline message.
  if (
    !eventId.trim() ||
    !threadId.trim() ||
    /[\r\n\u0085\u2028\u2029<>`]|&(?:lt|gt);/i.test(text)
  )
    return undefined;
  const prompt = text.trim();
  if (
    !/^(?:list|show|routines|watch|monitor|edit|note|propose|review|approve|reject|status|history|pause|resume|stop|run)\b/i.test(
      prompt,
    )
  )
    return undefined;
  const snapshot = await controls.snapshot();
  const result = resolve({ text: prompt, snapshot, threadId, now });
  if (!result || typeof result === "string") return result;
  const parsed = RoutineCommandSchema.safeParse(result);
  if (!parsed.success)
    return "Check the length of your instructions or note and try again.";
  const next = await controls.command(parsed.data, eventId);
  const updated = next.routines.filter((r) =>
    result.action === "create"
      ? r.threadId === threadId && r.check === result.check
      : r.id === result.id,
  );
  if (updated.length !== 1 || !updated[0])
    return "Check “list routines” for the current status.";
  const routine = updated[0];
  if (
    result.action === "propose" ||
    result.action === "approve" ||
    result.action === "reject"
  )
    return review(routine);
  if (result.action === "run") return history(routine);
  return status(routine);
}

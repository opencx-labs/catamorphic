import { z } from "zod";
import { type RoutineRecord, RoutineRecordSchema } from "./contract.js";
import type { createSlackChannelClient } from "./slack-channel.js";

type Route = NonNullable<RoutineRecord["route"]>;
type Message = { ts: string; text: string };
const timestamp = z.string().regex(/^\d{10,12}\.\d{6}$/);
const result = z.strictObject({ matches: z.array(timestamp) });

function slackTime(ms: number) {
  return (ms / 1000).toFixed(6);
}

function readMatches(summary: string) {
  if (summary.length > 6000) throw new Error("Oversized Slack result.");
  try {
    return result.parse(JSON.parse(summary)).matches;
  } catch {
    throw new Error("Invalid Slack result.");
  }
}

/** The receipt identifies messages for delivery. A reader only needs the count. */
export function describeSlackMatches(summary: string | null) {
  if (summary === null) return "No verified result.";
  try {
    const count = new Set(readMatches(summary)).size;
    return count === 1 ? "1 match" : `${count} matches`;
  } catch {
    return "No verified result.";
  }
}

function activeRoute(routine: RoutineRecord, signal?: AbortSignal) {
  if (
    routine.status !== "active" ||
    !routine.route ||
    !routine.createdAt ||
    !(Date.parse(routine.createdAt) <= Date.now()) ||
    (routine.expiresAt !== null &&
      !(Date.parse(routine.expiresAt) > Date.now())) ||
    signal?.aborted
  )
    throw new Error("This Slack check is no longer active.");
  return { route: routine.route, since: Date.parse(routine.createdAt) };
}

/**
 * Bind once to a verified Slack member and their own DM. The host supplies
 * an authorized routine, its saved run result and durable delivery receipts.
 */
export function createSlackMonitor({
  client,
  userId,
  dm,
  match,
}: {
  client: ReturnType<typeof createSlackChannelClient>;
  userId: string;
  dm: string;
  match: (
    topic: string,
    messages: Message[],
    signal: AbortSignal,
  ) => Promise<string[]>;
}) {
  if (!/^D[A-Z0-9]{2,31}$/.test(dm)) throw new Error("Invalid member DM.");

  async function verify(route: Route) {
    const parsed = RoutineRecordSchema.shape.route.unwrap().safeParse(route);
    if (
      !parsed.success ||
      (route.destination.startsWith("D") && route.destination !== dm)
    )
      throw new Error("Invalid Slack route.");
    await client.ensureTeam();
    await client.verify(userId, route.source);
    if (route.destination !== dm)
      await client.verify(userId, route.destination, "destination");
  }

  async function check(routine: RoutineRecord, signal: AbortSignal) {
    const { route, since } = activeRoute(routine, signal);
    await verify(route);
    activeRoute(routine, signal);
    // Overlap one interval to cover late arrivals, never the time before enrollment.
    const now = Date.now();
    const oldest = slackTime(
      Math.max(since, now - 2 * routine.everyMinutes * 60_000),
    );
    const latest = slackTime(now);
    const messages = await client.messages(route.source, oldest, latest);
    activeRoute(routine, signal);
    if (!messages.length) return JSON.stringify({ matches: [] });

    const observed = new Set(messages.map(({ ts }) => ts));
    const { instructions, memory, skill } = routine;
    const topic =
      instructions || memory || skill
        ? JSON.stringify({
            topic: route.topic,
            background: { instructions, memory, approvedSkill: skill },
          })
        : route.topic;
    let matched: string[];
    try {
      matched = await match(topic, messages, signal);
    } catch {
      // A provider error might include private message text.
      throw new Error("Slack matching failed.");
    }
    activeRoute(routine, signal);
    const verified = result.safeParse({ matches: matched });
    if (
      !verified.success ||
      verified.data.matches.some((ts) => !observed.has(ts))
    )
      throw new Error("Unverified Slack match.");
    const summary = JSON.stringify({
      matches: [...new Set(verified.data.matches)],
    });
    if (summary.length > 6000)
      throw new Error("Too many matches for one check.");
    return summary;
  }

  async function deliver(
    routine: RoutineRecord,
    summary: string,
    {
      stillActive,
      reserve,
    }: {
      stillActive: () => Promise<boolean>;
      reserve: (key: string) => boolean;
    },
  ) {
    const { route, since } = activeRoute(routine);
    const matches = readMatches(summary);
    if (
      matches.some(
        (ts) => Number(ts) <= since / 1000 || Number(ts) > Date.now() / 1000,
      )
    )
      throw new Error("Invalid Slack result.");
    for (const ts of new Set(matches)) {
      await verify(route);
      if (!(await stillActive())) return;
      activeRoute(routine);
      // Reserve before the network call. Never replay an uncertain send.
      if (reserve(`slack:${routine.id}:${route.source}:${ts}`))
        await client.notify(route.destination, route.source, ts);
    }
  }

  return { verify, check, deliver, person: () => client.person(userId) };
}

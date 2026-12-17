import { z } from "zod";

const destination = z.string().regex(/^[CGD][A-Z0-9]{1,31}$/);
const user = z.string().regex(/^[UW][A-Z0-9]{1,31}$/);
const channel = z.string().regex(/^[CG][A-Z0-9]{1,31}$/);
const team = z.string().regex(/^T[A-Z0-9]{1,31}$/);
const bot = z.string().regex(/^B[A-Z0-9]{1,31}$/);
const timestamp = z.string().regex(/^\d{10,12}\.\d{6}$/);

const auth = z.object({
  ok: z.literal(true),
  team_id: team,
  user_id: user,
  bot_id: bot,
  url: z.string().regex(/^https:\/\/[a-z0-9-]+\.slack\.com\/$/),
});
const member = z.object({
  ok: z.literal(true),
  user: z.object({
    id: user,
    team_id: team,
    deleted: z.literal(false),
    is_bot: z.literal(false),
    is_app_user: z.literal(false),
    is_restricted: z.literal(false),
    is_ultra_restricted: z.literal(false),
    // Local users can omit this flag. The workspace match remains mandatory.
    is_stranger: z.literal(false).optional(),
    is_email_confirmed: z.literal(true),
    profile: z.object({ email: z.email() }),
  }),
});
const info = z.object({
  ok: z.literal(true),
  channel: z.object({
    id: channel,
    context_team_id: team.optional(),
    team_id: team.optional(),
    is_channel: z.boolean().optional(),
    is_group: z.boolean().optional(),
    is_member: z.literal(true),
    is_archived: z.literal(false),
    is_im: z.literal(false).optional(),
    is_mpim: z.literal(false).optional(),
    is_private: z.boolean(),
    is_shared: z.boolean(),
    is_org_shared: z.boolean().optional(),
    is_ext_shared: z.boolean().optional(),
    is_pending_ext_shared: z.boolean().optional(),
    shared_team_ids: z.array(team).optional(),
    pending_shared: z.array(z.string()).optional(),
  }),
});
const page = z.object({
  ok: z.literal(true),
  has_more: z.boolean().optional(),
  response_metadata: z
    .object({ next_cursor: z.string().max(2048).optional() })
    .optional(),
});
const members = page.extend({ members: z.array(user).max(200) });
const history = page.extend({
  is_limited: z.literal(false).optional(),
  messages: z
    .array(
      z.object({
        type: z.literal("message"),
        ts: timestamp,
        text: z.string().max(4000).optional(),
        user: user.optional(),
        bot_id: bot.optional(),
        bot_profile: z.object({ id: bot }).optional(),
        subtype: z.string().optional(),
      }),
    )
    .max(100),
});
const receipt = z.object({
  ok: z.literal(true),
  channel: destination,
  ts: timestamp,
});

interface SlackChannelOptions {
  token: string;
  teamId: string;
  /** Slack bot user ID (auth.test user_id), as returned by conversations.members. */
  botId: string;
  transport?: (url: string, init: RequestInit) => Promise<Response>;
}

function nextCursor(data: z.infer<typeof page>, seen: Set<string>) {
  const cursor = data.response_metadata?.next_cursor ?? "";
  if ((!cursor && data.has_more) || seen.has(cursor))
    throw new Error("Incomplete Slack page.");
  if (cursor) seen.add(cursor);
  return cursor;
}

function micros(ts: string) {
  return BigInt(timestamp.parse(ts).replace(".", ""));
}

/** The host rechecks membership for both channels before a read or delivery.
 * Only the verified requester DM can skip destination membership checks.
 * Message text is untrusted evidence. Only the original message link may leave. */
export function createSlackChannelClient({
  token,
  teamId,
  botId,
  transport = fetch,
}: SlackChannelOptions) {
  user.parse(botId);
  team.parse(teamId);
  if (!token || /\s/.test(token)) throw new Error("A Slack token is required.");

  async function api<T>(
    method: string,
    schema: z.ZodType<T>,
    query?: Record<string, string>,
    body?: Record<string, string | boolean>,
  ): Promise<T> {
    const suffix = query ? `?${new URLSearchParams(query)}` : "";
    try {
      const response = await transport(
        `https://slack.com/api/${method}${suffix}`,
        {
          method: query ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body
              ? { "Content-Type": "application/json; charset=utf-8" }
              : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
        },
      );
      if (response.ok) return schema.parse(await response.json());
    } catch {
      // Transport failures and provider diagnostics can contain credentials or message text.
      throw new Error(`Slack ${method} failed.`);
    }
    throw new Error(`Slack ${method} failed.`);
  }

  let identity: z.infer<typeof auth> | undefined;
  async function ensureTeam(expected?: {
    teamId: string;
    botId: string;
  }): Promise<void> {
    if (expected && (expected.teamId !== teamId || expected.botId !== botId))
      throw new Error("Slack installation mismatch.");
    identity = undefined;
    const result = await api("auth.test", auth);
    if (result.team_id !== teamId || result.user_id !== botId)
      throw new Error("Slack installation mismatch.");
    identity = result;
  }

  async function installation() {
    if (!identity) await ensureTeam();
    if (!identity) throw new Error("Slack installation unavailable.");
    return identity;
  }

  async function person(userId: string) {
    if (!user.safeParse(userId).success || userId === botId)
      throw new Error("A Slack member is required.");
    await installation();
    const { user: account } = await api("users.info", member, { user: userId });
    if (account.team_id !== teamId || account.id !== userId)
      throw new Error("Slack member mismatch.");
    return { team: teamId, user: userId, email: account.profile.email };
  }

  async function verify(
    userId: string,
    channelId: string,
    purpose: "source" | "destination" = "source",
  ): Promise<void> {
    channel.parse(channelId);
    user.parse(userId);
    if (userId === botId) throw new Error("A Slack member is required.");
    await installation();
    const { channel: room } = await api("conversations.info", info, {
      channel: channelId,
    });
    const teams = [
      room.team_id,
      room.context_team_id,
      ...(room.shared_team_ids ?? []),
    ].filter((id) => id !== undefined);
    if (
      room.id !== channelId ||
      (!room.is_channel &&
        !(room.is_group && room.is_private && room.is_mpim === false)) ||
      (room.context_team_id && room.context_team_id !== teamId)
    )
      throw new Error("Slack channel mismatch.");
    // A shared destination receives only the static link. Never read a shared source.
    if (
      purpose !== "destination" &&
      (!teams.length ||
        teams.some((id) => id !== teamId) ||
        room.is_shared ||
        room.is_ext_shared ||
        room.is_org_shared ||
        room.is_pending_ext_shared ||
        room.pending_shared?.length)
    )
      throw new Error("Slack source must be internal to this workspace.");
    const missing = new Set([userId, botId]);
    const seen = new Set<string>();
    let cursor = "";
    for (let i = 0; i < 10; i++) {
      const result = await api("conversations.members", members, {
        channel: channelId,
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      for (const id of result.members) missing.delete(id);
      if (!missing.size) return;
      cursor = nextCursor(result, seen);
      if (!cursor) break;
    }
    throw new Error("Slack channel membership unconfirmed.");
  }

  async function messages(
    channelId: string,
    oldest: string,
    latest: string,
  ): Promise<{ ts: string; text: string }[]> {
    channel.parse(channelId);
    const start = micros(oldest);
    const end = micros(latest);
    if (start > end) throw new Error("Invalid Slack time range.");
    const self = await installation();
    const seen = new Set<string>();
    const found = new Map<string, string>();
    let cursor = "";
    let size = 0;
    for (let i = 0; i < 4; i++) {
      const result = await api("conversations.history", history, {
        channel: channelId,
        oldest,
        latest,
        inclusive: "true",
        limit: "100",
        ...(cursor ? { cursor } : {}),
      });
      for (const item of result.messages) {
        const at = micros(item.ts);
        if (
          at <= start ||
          at > end ||
          item.user === botId ||
          item.bot_id === self.bot_id ||
          item.bot_profile?.id === self.bot_id
        )
          continue;
        if (
          item.subtype &&
          item.subtype !== "bot_message" &&
          item.subtype !== "thread_broadcast"
        )
          continue;
        const text = item.text?.trim();
        if (!text) continue;
        if (!item.user && !item.bot_id && !item.bot_profile)
          throw new Error("Unverified Slack sender.");
        if (found.has(item.ts)) {
          if (found.get(item.ts) !== text)
            throw new Error("Slack message changed during the read.");
          continue;
        }
        size += text.length;
        if (size > 64_000) throw new Error("Slack message limit exceeded.");
        found.set(item.ts, text);
      }
      cursor = nextCursor(result, seen);
      if (
        !cursor &&
        result.has_more === undefined &&
        result.messages.length === 100
      )
        throw new Error("Incomplete Slack history.");
      if (!cursor)
        return [...found]
          .map(([ts, text]) => ({ ts, text }))
          .sort((a, b) => Number(micros(a.ts) - micros(b.ts)));
    }
    throw new Error("Slack history exceeded the page limit.");
  }

  async function notify(
    channelId: string,
    source: string,
    ts: string,
  ): Promise<void> {
    destination.parse(channelId);
    channel.parse(source);
    timestamp.parse(ts);
    const self = await installation();
    const link = `${self.url}archives/${source}/p${ts.replace(".", "")}`;
    const result = await api("chat.postMessage", receipt, undefined, {
      channel: channelId,
      text: `A message matched your watch. ${link}`,
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (result.channel !== channelId)
      throw new Error("Slack receipt mismatch.");
  }

  /** Require Slack to identify the other participant, even on a resumed DM. */
  async function openDm(userId: string): Promise<string> {
    await person(userId);
    const response = z.object({
      ok: z.literal(true),
      channel: z.object({
        id: z.string().regex(/^D[A-Z0-9]{2,31}$/),
        is_im: z.literal(true),
        is_mpim: z.literal(false).optional(),
        is_user_deleted: z.literal(false).optional(),
        user: z.literal(userId),
        team_id: z.literal(teamId).optional(),
        context_team_id: z.literal(teamId).optional(),
      }),
    });
    const opened = await api("conversations.open", response, undefined, {
      users: userId,
      return_im: true,
    });
    return opened.channel.id;
  }

  /** A private acknowledgement only. A failed delivery has no public fallback. */
  async function ephemeral(input: {
    user: string;
    channel: string;
    root: string;
    text: string;
  }) {
    if (
      !timestamp.safeParse(input.root).success ||
      !input.text.trim() ||
      input.text.length > 3000
    )
      throw new Error("Invalid private Slack reply.");
    await person(input.user);
    await verify(input.user, input.channel);
    await api(
      "chat.postEphemeral",
      z.object({ ok: z.literal(true), message_ts: timestamp }),
      undefined,
      {
        channel: input.channel,
        user: input.user,
        thread_ts: input.root,
        text: input.text,
        parse: "none",
        link_names: false,
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
      },
    );
  }

  return { ensureTeam, person, verify, messages, notify, openDm, ephemeral };
}

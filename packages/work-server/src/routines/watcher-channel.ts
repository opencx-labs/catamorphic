import { z } from "zod";
import type { createSlackChannelClient } from "./slack-channel.js";

const timestamp = z.string().regex(/^\d{10,12}\.\d{6}$/);
const sender = z.string().regex(/^[UW][A-Z0-9]{1,31}$/);
const original = z.never().optional();

/** Only for an authenticated Socket Mode payload or a signature-verified Events API body. */
export function createWatcherChannel({
  client,
  teamId,
  appId,
  botId,
  channelId,
}: {
  client: ReturnType<typeof createSlackChannelClient>;
  teamId: string;
  appId: string;
  botId: string;
  channelId: string;
}) {
  z.string()
    .regex(/^A[A-Z0-9]{1,31}$/)
    .parse(appId);
  z.string()
    .regex(/^[CG][A-Z0-9]{1,31}$/)
    .parse(channelId);
  const delivery = z.object({
    type: z.literal("event_callback"),
    team_id: z.literal(teamId),
    api_app_id: z.literal(appId),
    event_id: z.string().regex(/^Ev[A-Za-z0-9]{1,62}$/),
    is_ext_shared_channel: z.literal(false).optional(),
    event: z.object({
      type: z.enum(["app_mention", "message"]),
      team: z.literal(teamId).optional(),
      user_team: z.literal(teamId).optional(),
      source_team: z.literal(teamId).optional(),
      channel: z.literal(channelId),
      channel_type: z.enum(["channel", "group"]).optional(),
      user: sender,
      ts: timestamp,
      thread_ts: timestamp.optional(),
      parent_user_id: sender.optional(),
      text: z.string().max(6000),
      subtype: original,
      bot_id: original,
      bot_profile: original,
      app_id: original,
      edited: original,
      files: original,
      attachments: original,
      hidden: z.literal(false).optional(),
      blocks: z
        .array(
          z.object({
            type: z.literal("rich_text"),
            elements: z
              .array(z.object({ type: z.literal("rich_text_section") }))
              .min(1),
          }),
        )
        .optional(),
    }),
  });
  const mention = `<@${botId}>`;
  async function message(body: unknown) {
    const parsed = delivery.safeParse(body);
    if (!parsed.success) return null;
    const { event, event_id } = parsed.data;
    const { thread_ts: parent, user, ts } = event;
    if (
      user === botId ||
      (event.type === "message" && !parent) ||
      (parent &&
        (event.parent_user_id !== user || Number(parent) >= Number(ts))) ||
      (!parent && event.parent_user_id)
    )
      return null;
    // Strip Slack framing only. The host interprets the request.
    const direct = event.text.trim();
    if (!direct.startsWith(mention)) return null;
    const text = direct.slice(mention.length).replace(/^[,:]?\s*/u, "");
    if (
      !text ||
      /(?:^|[\r\n\u0085\u2028\u2029])\s*(?:>|&gt;|`|["“])/u.test(text)
    )
      return null;
    await client.ensureTeam({ teamId, botId });
    await client.person(user);
    await client.verify(user, channelId);
    return {
      user,
      channel: channelId,
      root: parent ?? ts,
      ts,
      event: event_id,
      text,
    };
  }

  async function respond({
    user,
    root,
    text,
  }: {
    user: string;
    root: string;
    text: string;
  }): Promise<void> {
    await client.ensureTeam({ teamId, botId });
    await client.ephemeral({ user, root, text, channel: channelId });
  }
  return { message, respond };
}

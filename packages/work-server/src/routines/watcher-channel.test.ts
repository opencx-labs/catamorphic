import { expect, it } from "vitest";
import { createSlackChannelClient } from "./slack-channel.js";
import { createWatcherChannel } from "./watcher-channel.js";

const installation = {
  teamId: "TLOCAL",
  appId: "AWORK",
  botId: "UBOT",
  channelId: "CWATCH",
};
const root = "1797280000.000001";
const ts = "1797280000.000002";
const auth = {
  ok: true,
  team_id: "TLOCAL",
  user_id: "UBOT",
  bot_id: "BBOT",
  url: "https://work-test.slack.com/",
};
const person = {
  ok: true,
  user: {
    id: "UALI",
    team_id: "TLOCAL",
    deleted: false,
    is_bot: false,
    is_app_user: false,
    is_restricted: false,
    is_ultra_restricted: false,
    is_email_confirmed: true,
    profile: { email: "ali@example.test" },
  },
};
const room = {
  ok: true,
  channel: {
    id: "CWATCH",
    context_team_id: "TLOCAL",
    is_channel: true,
    is_member: true,
    is_archived: false,
    is_private: false,
    is_shared: false,
  },
};
const joined = { ok: true, members: ["UALI", "UBOT"] };
const verified = [auth, person, room, joined];
const event = {
  type: "app_mention",
  user: "UALI",
  channel: "CWATCH",
  ts: root,
  text: "<@UBOT> Check <#CSOURCE> for payment errors",
};
const body = {
  type: "event_callback",
  team_id: "TLOCAL",
  api_app_id: "AWORK",
  event_id: "Ev123",
  event,
};

function fixture(...responses: unknown[]) {
  const calls: { path: string; body: unknown }[] = [];
  const client = createSlackChannelClient({
    ...installation,
    token: "fixture-token",
    transport: async (url, init) => {
      calls.push({
        path: new URL(url).pathname,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return Response.json(response);
    },
  });
  return {
    calls,
    client,
    watcher: createWatcherChannel({ ...installation, client }),
  };
}

it("accepts an authenticated direct mention and a mentioned reply by the same human in the configured channel", async () => {
  const { watcher } = fixture(...verified, ...verified);
  const message = {
    channel: "CWATCH",
    user: "UALI",
    root,
    ts: root,
    event: "Ev123",
    text: "Check <#CSOURCE> for payment errors",
  };
  expect(await watcher.message(body)).toEqual(message);
  const reply = {
    ...event,
    type: "message",
    ts,
    thread_ts: root,
    parent_user_id: "UALI",
  };
  expect(await watcher.message({ ...body, event: reply })).toEqual({
    ...message,
    ts,
  });
  for (const patch of [
    { user: "UOTHER" },
    { parent_user_id: "UOTHER" },
    { parent_user_id: undefined },
    { text: "Send it here" },
  ])
    expect(
      await watcher.message({ ...body, event: { ...reply, ...patch } }),
    ).toBeNull();
});

it("discards bot, forwarded, edited, quoted and unrelated deliveries before any lookup", async () => {
  const { calls, watcher } = fixture();
  for (const patch of [
    { team_id: "TOTHER" },
    { api_app_id: "AOTHER" },
    { is_ext_shared_channel: true },
  ])
    expect(await watcher.message({ ...body, ...patch })).toBeNull();
  for (const patch of [
    { channel: "COTHER" },
    { type: "message" },
    { subtype: "message_changed" },
    { user: "UBOT" },
    { team: "TOTHER" },
    { bot_id: "BOTHER" },
    { bot_profile: {} },
    { edited: {} },
    { files: [{}] },
    { attachments: [{ is_msg_unfurl: true }] },
    { text: "<@UOTHER> status" },
    { text: "<@UBOT> &gt; start" },
    {
      blocks: [{ type: "rich_text", elements: [{ type: "rich_text_quote" }] }],
    },
  ])
    expect(
      await watcher.message({ ...body, event: { ...event, ...patch } }),
    ).toBeNull();
  expect(calls).toEqual([]);
});

it("requires a verified installation, sender and both memberships before an ephemeral reply", async () => {
  const input = { user: "UALI", root, text: "Check your DM." };
  const { calls, watcher } = fixture(...verified, { ok: true, message_ts: ts });
  await watcher.respond(input);
  expect(calls.at(-1)).toMatchObject({
    path: "/api/chat.postEphemeral",
    body: {
      channel: "CWATCH",
      thread_ts: root,
      user: "UALI",
      text: input.text,
      parse: "none",
    },
  });
  for (const rejected of [
    [{ ...auth, team_id: "TOTHER" }],
    [auth, { ...person, user: { ...person.user, id: "UOTHER" } }],
    [auth, person, room, { ok: true, members: ["UALI"] }],
    [auth, person, room, { ok: true, members: ["UBOT"] }],
    [auth, person, { ok: true, channel: { ...room.channel, is_shared: true } }],
  ]) {
    const denied = fixture(...rejected);
    await expect(denied.watcher.respond(input)).rejects.toThrow();
    expect(denied.calls.some(({ path }) => path.includes("chat.post"))).toBe(
      false,
    );
  }
  const failed = fixture(...verified, new Error("fixture-token secret"));
  await expect(failed.watcher.respond(input)).rejects.toThrow(
    /^Slack chat\.postEphemeral failed\.$/,
  );
  expect(
    failed.calls
      .filter((call) => call.path.includes("chat.post"))
      .map((c) => c.path),
  ).toEqual(["/api/chat.postEphemeral"]);
});

it("opens a one-person DM only with a matching Slack recipient receipt", async () => {
  const channel = { id: "DALI", user: "UALI", is_im: true };
  const { client, calls } = fixture(auth, person, { ok: true, channel });
  expect(await client.openDm("UALI")).toBe("DALI");
  expect(calls.at(-1)).toEqual({
    path: "/api/conversations.open",
    body: { users: "UALI", return_im: true },
  });
  for (const patch of [
    { id: "CGROUP" },
    { user: "UOTHER" },
    { user: undefined },
    { is_im: false },
    { is_mpim: true },
  ]) {
    const other = fixture(auth, person, {
      ok: true,
      channel: { ...channel, ...patch },
    });
    await expect(other.client.openDm("UALI")).rejects.toThrow();
  }
  await expect(client.openDm("UALI,UOTHER")).rejects.toThrow();
  expect(calls).toHaveLength(3);
});

import { expect, it } from "vitest";
import { createSlackChannelClient } from "./slack-channel.js";

const auth = {
  ok: true,
  team_id: "TLOCAL",
  user_id: "UBOT",
  bot_id: "BBOT",
  url: "https://work-test.slack.com/",
};
const room = {
  id: "CSOURCE",
  context_team_id: "TLOCAL",
  is_channel: true,
  is_member: true,
  is_archived: false,
  is_private: false,
  is_shared: false,
};
const at = "1797280000.000001";
const next = "1797280000.000002";
const end = "1797280000.000003";

function fixture(...responses: unknown[]) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const client = createSlackChannelClient({
    teamId: "TLOCAL",
    botId: "UBOT",
    token: "fixture-token",
    transport: async (raw, init) => {
      calls.push({ url: new URL(raw), init });
      const reply = responses.shift();
      if (reply instanceof Error) throw reply;
      return Response.json(reply);
    },
  });
  return { calls, client };
}

it("resolves only a confirmed local human on the authenticated installation", async () => {
  const account = {
    id: "UALI",
    team_id: "TLOCAL",
    deleted: false,
    is_bot: false,
    is_app_user: false,
    is_restricted: false,
    is_ultra_restricted: false,
    is_email_confirmed: true,
    profile: { email: "member@example.org", display_name: "Member" },
  };
  const reply = { ok: true, user: account };
  const { client, calls } = fixture(auth, reply, {
    ...reply,
    user: { ...account, is_stranger: false },
  });
  const expected = {
    team: "TLOCAL",
    user: "UALI",
    email: "member@example.org",
  };
  expect(await client.person("UALI")).toEqual(expected);
  expect(await client.person("UALI")).toEqual(expected);
  expect(calls[1]?.url.href).toBe("https://slack.com/api/users.info?user=UALI");
  for (const patch of [
    { id: "UOTHER" },
    { team_id: "TOTHER" },
    { deleted: true },
    { is_bot: true },
    { is_app_user: true },
    { is_restricted: true },
    { is_ultra_restricted: true },
    { is_stranger: true },
    { is_email_confirmed: false },
    { profile: {} },
    { profile: { email: "invalid" } },
    ...Object.keys(account).map((key) => ({ [key]: undefined })),
  ]) {
    const wrong = fixture(auth, { ok: true, user: { ...account, ...patch } });
    await expect(wrong.client.person("UALI")).rejects.toThrow(
      /^Slack (users\.info failed|member mismatch)\.$/,
    );
  }
});

it("rejects a foreign installation before lookup and suppresses member diagnostics", async () => {
  const wrong = fixture({ ...auth, team_id: "TOTHER" });
  await expect(wrong.client.person("UALI")).rejects.toThrow(
    "Slack installation mismatch.",
  );
  expect(wrong.calls).toHaveLength(1);
  const { client, calls } = fixture(
    auth,
    { ok: false, error: "missing_scope" },
    new Error("fixture-token member@example.org"),
  );
  await expect(client.person("UALI")).rejects.toThrow(
    /^Slack users\.info failed\.$/,
  );
  await expect(client.person("UALI")).rejects.toThrow(
    /^Slack users\.info failed\.$/,
  );
  await expect(client.person("UALI&user=UOTHER")).rejects.toThrow();
  await expect(client.person("UBOT")).rejects.toThrow();
  expect(calls).toHaveLength(3);
});

it("checks both memberships across pages and binds the bot to its workspace", async () => {
  const { client, calls } = fixture(
    auth,
    { ok: true, channel: room },
    {
      ok: true,
      members: ["UALI"],
      response_metadata: { next_cursor: "after+" },
    },
    { ok: true, members: ["UBOT"] },
  );
  await client.ensureTeam();
  await client.verify("UALI", "CSOURCE");
  expect(calls.map((c) => c.url.pathname)).toEqual([
    "/api/auth.test",
    "/api/conversations.info",
    "/api/conversations.members",
    "/api/conversations.members",
  ]);
  expect(calls.at(-1)?.url.searchParams.get("cursor")).toBe("after+");
  for (const patch of [
    { user_id: "UOTHER" },
    { team_id: "TOTHER" },
    { url: "https://work-test.slack.com.invalid/" },
  ]) {
    const wrong = fixture({ ...auth, ...patch });
    await expect(wrong.client.ensureTeam()).rejects.toThrow();
  }
});

it("permits joined private channels and limits shared channels to delivery", async () => {
  const privateRoom = { ...room, id: "GPRIVATE", is_private: true };
  const joined = { ok: true, members: ["UALI", "UBOT"] };
  const shared = {
    ...privateRoom,
    is_shared: true,
    is_ext_shared: true,
    shared_team_ids: ["TLOCAL", "TPARTNER"],
  };
  const { client } = fixture(
    auth,
    { ok: true, channel: privateRoom },
    joined,
    { ok: true, channel: shared },
    { ok: true, channel: shared },
    joined,
  );
  await client.verify("UALI", "GPRIVATE");
  await expect(client.verify("UALI", "GPRIVATE")).rejects.toThrow("internal");
  await client.verify("UALI", "GPRIVATE", "destination");
});

it("fails closed on mismatched, archived, unjoined or non-channel targets", async () => {
  for (const patch of [
    { id: "COTHER" },
    { context_team_id: "TOTHER" },
    { is_archived: true },
    { is_member: false },
    { is_im: true },
    { is_mpim: true },
  ]) {
    const { client, calls } = fixture(
      auth,
      { ok: true, channel: { ...room, ...patch } },
      { ok: true, members: ["UALI", "UBOT"] },
    );
    await expect(
      client.verify("UALI", "CSOURCE", "destination"),
    ).rejects.toThrow();
    expect(calls).toHaveLength(2);
  }
  for (const members of [["UBOT"], ["UALI"]]) {
    const { client } = fixture(
      auth,
      { ok: true, channel: room },
      { ok: true, members },
    );
    await expect(
      client.verify("UALI", "CSOURCE", "destination"),
    ).rejects.toThrow("membership");
  }
});

it("walks the time window once, preserving other bots and dropping own messages", async () => {
  const message = {
    type: "message",
    text: "Deployment alert",
    ts: next,
    user: "UALI",
  };
  const alert = {
    ...message,
    ts: end,
    user: "UOTHER",
    bot_id: "BOTHER",
    subtype: "bot_message",
  };
  const { client, calls } = fixture(
    auth,
    {
      ok: true,
      has_more: true,
      response_metadata: { next_cursor: "later" },
      messages: [
        alert,
        { ...message, user: "UBOT" },
        { ...message, bot_id: "BBOT" },
      ],
    },
    {
      ok: true,
      has_more: false,
      messages: [alert, message, { ...message, ts: at }],
    },
  );
  expect(await client.messages("CSOURCE", at, end)).toEqual([
    { ts: next, text: message.text },
    { ts: end, text: alert.text },
  ]);
  const query = calls.at(-1)?.url.searchParams;
  expect(query?.get("cursor")).toBe("later");
  expect(query?.get("oldest")).toBe(at);
  expect(query?.get("latest")).toBe(end);
  expect(query?.get("inclusive")).toBe("true");
});

it("rejects incomplete pages, repeated cursors and oversized message text", async () => {
  const page = { ok: true, has_more: true, messages: [] };
  const repeat = { ...page, response_metadata: { next_cursor: "same" } };
  for (const pages of [
    [page],
    [repeat, repeat],
    [
      {
        ok: true,
        messages: [
          { type: "message", user: "UALI", ts: end, text: "x".repeat(4001) },
        ],
      },
    ],
  ]) {
    const { client } = fixture(auth, ...pages);
    await expect(client.messages("CSOURCE", at, end)).rejects.toThrow();
  }
});

it("posts only a static workspace link and never retries or discloses Slack errors", async () => {
  const { client, calls } = fixture(
    auth,
    { ok: true, channel: "CDEST", ts: end },
    { ok: false, error: "fixture-token" },
    { ok: true, channel: "COTHER", ts: end },
    new Error("fixture-token"),
  );
  await client.notify("CDEST", "CSOURCE", at);
  expect(calls[1]?.url.href).toBe("https://slack.com/api/chat.postMessage");
  expect(calls[1]?.init.redirect).toBe("error");
  expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
    channel: "CDEST",
    text: "A message matched your watch. https://work-test.slack.com/archives/CSOURCE/p1797280000000001",
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
  });
  for (const reason of [
    "Slack chat.postMessage failed.",
    "Slack receipt mismatch.",
    "Slack chat.postMessage failed.",
  ]) {
    await expect(client.notify("CDEST", "CSOURCE", at)).rejects.toThrow(reason);
  }
  expect(calls).toHaveLength(5);
  await expect(
    client.notify("CDEST", "CSOURCE", "1/redirect"),
  ).rejects.toThrow();
  await expect(
    client.messages("CSOURCE?channel=COTHER", at, end),
  ).rejects.toThrow();
  expect(calls).toHaveLength(5);
});

it("accepts a DM receipt for delivery only and never reads a DM as a source", async () => {
  const { client, calls } = fixture(auth, {
    ok: true,
    channel: "DOWNER",
    ts: end,
  });
  await client.notify("DOWNER", "CSOURCE", at);
  await expect(client.messages("DOWNER", at, end)).rejects.toThrow();
  await expect(client.notify("CDEST", "DOWNER", at)).rejects.toThrow();
  expect(calls).toHaveLength(2);
});

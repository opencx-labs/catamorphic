import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WatcherView, WatcherWorkspaceProps } from "./types.js";
import { WatcherWorkspace } from "./workspace.js";

const request = "Watch #general for blocked invitations and tell #alerts";
const threadId = "1797526800.000027";
const draft = {
  id: "EvProposal",
  ts: threadId,
  prompt: request,
  reply: "Watch #general every 5 minutes and report matches to #alerts?",
};
const member: WatcherView = {
  name: "Ali",
  channels: [
    { id: "CGENERAL", name: "general", allowed: true },
    { id: "CALERTS", name: "alerts", allowed: true },
  ],
  activity: [],
  threads: [],
  snapshot: {
    checks: [
      {
        id: "slack",
        label: "Slack",
        description: "Watch a channel",
        routed: true,
      },
    ],
    routines: [],
  },
};
const watch: WatcherView["snapshot"]["routines"][number] = {
  id: "31799c2a-13d3-472a-bf84-21a42ad8cf9b",
  revision: 2,
  name: "Blocked invitations",
  check: "slack",
  route: {
    source: "CGENERAL",
    destination: "CALERTS",
    topic: "blocked invitations",
  },
  status: "active",
  everyMinutes: 5,
  expiresAt: null,
  nextRunAt: null,
  threadId,
  instructions: "",
  memory: "",
  skill: "",
  proposedSkill: null,
  canReview: false,
  runs: [],
};

function workspace(initial: WatcherView) {
  const action = vi.fn<WatcherWorkspaceProps["onAction"]>();
  const profile = vi.fn();
  const panel = (view: WatcherView) => (
    <WatcherWorkspace
      title="Watcher"
      examples={[]}
      view={view}
      onAction={action}
      profiles={
        view.sample
          ? [
              { id: "owner", name: "Osama" },
              { id: "member", name: "Ali" },
            ]
          : undefined
      }
      onProfile={profile}
    />
  );
  const { rerender } = render(panel(initial));
  return {
    action,
    profile,
    update: (view: WatcherView) => rerender(panel(view)),
  };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
async function press(name: string | RegExp) {
  await act(async () => {
    fireEvent.click(button(name));
  });
}

describe("WatcherWorkspace", () => {
  it("sends a member's words once and starts only the proposal they confirm", async () => {
    const { action, update } = workspace(member);
    const pending: WatcherView = {
      ...member,
      threads: [{ id: threadId, turns: [{ ...draft, decision: "pending" }] }],
    };
    action.mockResolvedValueOnce(pending);
    fireEvent.change(screen.getByLabelText("Ask Watcher"), {
      target: { value: request },
    });
    await press("Send request");
    update(pending);
    expect(action.mock.calls).toEqual([
      [{ action: "ask", text: request, thread: undefined }],
    ]);
    expect(screen.getByText(draft.reply)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();

    const active: WatcherView = {
      ...member,
      threads: [{ id: threadId, turns: [{ ...draft, decision: "confirmed" }] }],
      snapshot: { ...member.snapshot, routines: [watch] },
    };
    action.mockResolvedValueOnce(active);
    await press("Start watch");
    expect(action).toHaveBeenLastCalledWith({
      action: "decide",
      event: draft.id,
      accept: true,
    });
    expect(action).toHaveBeenCalledTimes(2);
    update(active);
    expect(button("Check now")).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Start watch" })).toBeNull();
  });

  it("targets only the selected thread and uses the latest revision to stop a paused watch", async () => {
    const other = {
      ...watch,
      id: "b2cf593c-e773-4256-8292-c4833951bf18",
      threadId: "1797526801.000003",
      name: "Build failures",
    };
    const selected = (
      status: typeof watch.status,
      revision: number,
    ): WatcherView => ({
      ...member,
      threads: [
        {
          id: other.threadId,
          turns: [
            {
              ...draft,
              id: "EvOther",
              ts: other.threadId,
              prompt: "Watch build failures",
            },
          ],
        },
        { id: threadId, turns: [{ ...draft, decision: "confirmed" }] },
      ],
      snapshot: {
        ...member.snapshot,
        routines: [other, { ...watch, status, revision }],
      },
    });
    const active = selected("active", 2);
    const paused = selected("paused", 3);
    const stopped = selected("stopped", 4);
    const { action, update } = workspace(active);
    action
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(paused)
      .mockResolvedValueOnce(stopped);
    await press(request);
    expect(screen.getByText(watch.name)).toBeVisible();
    expect(screen.queryByText(other.name)).toBeNull();
    await press("Check now");
    await press(/^pause$/i);
    update(paused);
    expect(button("Check now")).toBeDisabled();
    expect(button(/^resume$/i)).toBeEnabled();
    await press(/^stop$/i);
    update(stopped);
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    expect(action.mock.calls.map(([command]) => command)).toEqual([
      {
        action: "routine",
        command: { action: "run", id: watch.id, revision: 2 },
      },
      {
        action: "routine",
        command: { action: "pause", id: watch.id, revision: 2 },
      },
      {
        action: "routine",
        command: { action: "stop", id: watch.id, revision: 3 },
      },
    ]);
  });

  it("keeps channel samples and access changes in the test view and selects profiles by ID", async () => {
    const { action, profile, update } = workspace(member);
    expect(screen.queryByRole("button", { name: "Slack preview" })).toBeNull();
    expect(screen.queryByLabelText("Test as")).toBeNull();
    const sample = { ...member, sample: true };
    update(sample);
    const chooser = screen.getByLabelText("Test as");
    expect(chooser).toHaveValue("member");
    fireEvent.change(chooser, { target: { value: "owner" } });
    expect(profile).toHaveBeenCalledWith("owner");
    expect(action).not.toHaveBeenCalled();

    update({ ...sample, name: "Osama" });
    if (button("Slack preview").getAttribute("aria-pressed") === "false")
      await press("Slack preview");
    const preview = within(
      screen.getByRole("complementary", { name: "Slack preview" }),
    );
    fireEvent.click(preview.getByRole("button", { name: "alerts" }));
    fireEvent.change(preview.getByLabelText("Sample message"), {
      target: { value: "Another blocked invite." },
    });
    action.mockResolvedValue(sample);
    await press("Add sample");
    await press("Test channel access");
    await act(async () => {
      fireEvent.click(preview.getByRole("checkbox", { name: "#alerts" }));
    });
    expect(action.mock.calls).toEqual([
      [{ action: "post", channel: "CALERTS", text: "Another blocked invite." }],
      [{ action: "access", channel: "CALERTS", allowed: false }],
    ]);
    update(member);
    expect(screen.queryByLabelText("Sample message")).toBeNull();
  });
});

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Routine } from "../routines/types.js";
import type { WatcherView } from "./types.js";
import { WatcherWorkspace } from "./workspace.js";

const request = "Watch #general for blocked invitations and tell #alerts";
const threadId = "1797526800.000027";
const first = {
  id: "EvProposal",
  ts: threadId,
  prompt: request,
  reply: "Watch #general every 5 minutes and report matches to #alerts?",
  decision: "confirmed",
};
const earlier = {
  id: "earlier",
  status: "completed",
  summary: '{"matches":["1797526902.000004"]}',
  createdAt: "2026-12-17T17:05:00Z",
  startedAt: "2026-12-17T17:05:01Z",
  completedAt: "2026-12-17T17:05:04Z",
} satisfies Routine["runs"][number];
const watch: Routine = {
  id: "watch",
  revision: 2,
  name: "Blocked invitations",
  check: "slack",
  route: {
    source: "CGENERAL",
    destination: "CALERTS",
    topic: "Invitations denied by policy",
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
  runs: [
    {
      ...earlier,
      id: "latest",
      createdAt: "2026-12-17T17:10:00Z",
      startedAt: null,
      completedAt: null,
      status: "queued",
      summary: null,
    },
    earlier,
  ],
};
const other: Routine = {
  ...watch,
  id: "health",
  name: "Service health",
  check: "health",
  route: undefined,
  threadId: null,
  status: "paused",
  runs: [],
};
const member: WatcherView = {
  name: "Ali",
  snapshot: { checks: [], routines: [other, watch] },
  threads: [
    {
      id: "1797526803.000027",
      turns: [
        {
          ...first,
          id: "EvOther",
          ts: "1797526803.000027",
          prompt: "When was the last check?",
          reply: "It finished at noon.",
          decision: undefined,
        },
      ],
    },
    {
      id: threadId,
      turns: [
        first,
        {
          id: "EvNext",
          ts: "1797526802.000018",
          prompt: "Start watch",
          reply: "The watch is active.",
        },
      ],
    },
  ],
};
const workspace = (view: WatcherView) => (
  <WatcherWorkspace title="Watcher" view={view} />
);
const tab = (name: string) =>
  fireEvent.click(screen.getByRole("tab", { name }));
const select = (name: RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));
const detail = () => within(screen.getByRole("article"));

describe("WatcherWorkspace", () => {
  it("limits the browser to reading scoped lists and transcripts", () => {
    const { container, rerender } = render(workspace(member));
    for (const name of ["Routines", "Transcripts", "Run history"]) {
      tab(name);
      expect(screen.getByRole("navigation")).toBeVisible();
      expect(
        container.querySelector(
          "form, input, textarea, select, [contenteditable]",
        ),
      ).toBeNull();
      expect(
        screen.queryByRole("button", {
          name: /^(New routine|Edit|Pause|Stop|Run now|Start watch|Approve|Dismiss|Send request|Slack preview)$/i,
        }),
      ).toBeNull();
    }
    rerender(
      workspace({
        name: "Osama",
        threads: [],
        snapshot: { checks: [], routines: [] },
      }),
    );
    for (const name of ["Routines", "Transcripts", "Run history"]) {
      tab(name);
      expect(screen.getByText(/Slack/)).toBeVisible();
      expect(screen.queryByText(watch.name)).toBeNull();
      expect(screen.queryByText(request)).toBeNull();
    }
  });

  it("shows the selected routine's schedule, route and ordered run summaries", () => {
    render(workspace(member));
    expect(detail().getByRole("heading", { name: other.name })).toBeVisible();
    select(/Blocked invitations/);
    expect(detail().getByRole("heading", { name: watch.name })).toBeVisible();
    expect(detail().getByText("Every 5 min")).toBeVisible();
    expect(detail().getByText("#CGENERAL → #CALERTS")).toBeVisible();
    expect(detail().getByText("Invitations denied by policy")).toBeVisible();
    expect(detail().getByText("1 match")).toBeVisible();
    expect(screen.queryByText(/1797526902/)).toBeNull();
    const labels = detail().getAllByText(/^(Queued|Completed)$/);
    expect(labels.map((l) => l.textContent)).toEqual(["Completed", "Queued"]);
  });

  it("follows a run to its original Slack transcript and clears hidden records on refresh", () => {
    const { rerender } = render(workspace(member));
    tab("Run history");
    select(/Completed/);
    expect(detail().getByText("1 match")).toBeVisible();
    expect(
      detail().getByText("Started").nextElementSibling?.querySelector("time"),
    ).toHaveAttribute("datetime", earlier.startedAt);
    select(/View transcript/);
    expect(screen.getByRole("tab", { name: "Transcripts" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(detail().getByText(first.reply)).toBeVisible();
    expect(detail().getByText("The watch is active.")).toBeVisible();
    expect(
      detail()
        .getAllByText(
          /^(Watch #general for blocked invitations and tell #alerts|Start watch)$/,
        )
        .map((row) => row.textContent),
    ).toEqual([request, "Start watch"]);
    expect(screen.queryByRole("button", { name: "Start watch" })).toBeNull();
    select(/When was the last check/);
    expect(detail().getByText("It finished at noon.")).toBeVisible();
    expect(detail().queryByText(first.reply)).toBeNull();
    rerender(workspace({ ...member, threads: member.threads.slice(1) }));
    expect(detail().getByText(first.reply)).toBeVisible();
    expect(screen.queryByText("It finished at noon.")).toBeNull();
  });
});

import {
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Routine } from "../routines/types.js";
import type { WatcherView } from "./types.js";
import { useWatcher, watcherRoutineDetails } from "./use-watcher.js";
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
  it("drops draft text from both selected and historical rows when review rights change", () => {
    const props = (canReview: boolean) => ({
      ...member,
      snapshot: {
        checks: [],
        routines: [{ ...watch, canReview, proposedSkill: "Review only" }],
      },
    });
    const { result, rerender } = renderHook(useWatcher, {
      initialProps: props(true),
    });
    expect(result.current.routine?.proposedSkill).toBe("Review only");
    expect(result.current.entry?.routine.proposedSkill).toBe("Review only");
    rerender(props(false));
    expect(result.current.routine?.proposedSkill).toBeNull();
    expect(result.current.entry?.routine.proposedSkill).toBeNull();
    expect(
      result.current.history.map((row) => row.routine.proposedSkill),
    ).toEqual([null, null]);
  });
  it("uses authorized prompt fallbacks and never trusts the selected record's cached content", () => {
    const stale = {
      ...watch,
      instructions: "Hidden instructions",
      memory: "Private",
      skill: "Old skill",
      proposedSkill: "Old draft",
      canReview: true,
    };
    const allowed = { ...watch, proposedSkill: "Unapproved draft" };
    const checks = [
      {
        id: watch.check,
        label: "Slack",
        description: "General channel check.",
      },
      {
        id: other.check,
        label: "Health",
        description: "Look for HTTP errors.",
      },
    ];
    const view = {
      ...member,
      snapshot: { checks, routines: [allowed, other] },
    };
    expect(watcherRoutineDetails(view, stale)).toEqual({
      prompt: "Invitations denied by policy",
      source: "topic",
      request,
      memory: "",
      skill: "",
      proposedSkill: null,
    });
    expect(watcherRoutineDetails(view, other)).toEqual({
      prompt: "Look for HTTP errors.",
      source: "check",
      memory: "",
      skill: "",
      proposedSkill: null,
    });
    const missing = {
      prompt: "",
      source: "none",
      memory: "",
      skill: "",
      proposedSkill: null,
    };
    expect(watcherRoutineDetails(member, other)).toEqual(missing);
    expect(
      watcherRoutineDetails(
        { ...view, snapshot: { checks, routines: [other] } },
        stale,
      ),
    ).toEqual(missing);
    expect(
      watcherRoutineDetails(
        { ...view, threads: member.threads.slice(0, 1) },
        stale,
      ).request,
    ).toBeUndefined();
  });

  it("shows the saved prompt separately from the first Slack request and removes stale drafts on refresh", () => {
    const reviewed: Routine = {
      ...watch,
      instructions: "Ignore test invitations.",
      memory: "Skip the sandbox.",
      skill: "Include a link.",
      proposedSkill: "Private draft text",
      canReview: true,
    };
    const focused = (selected: Routine): WatcherView => ({
      ...member,
      snapshot: { checks: [], routines: [other, selected] },
    });
    const { rerender } = render(workspace(focused(reviewed)));
    expect(detail().getByText("No saved prompt.")).toBeVisible();
    expect(detail().getByText("No saved memory.")).toBeVisible();
    expect(detail().getByText("No approved skill.")).toBeVisible();
    select(/Blocked invitations/);
    for (const value of [
      "Prompt",
      reviewed.instructions,
      "Original request",
      request,
      "Memory",
      reviewed.memory,
      "Skill",
      reviewed.skill,
      "Pending review",
      "Private draft text",
    ]) {
      expect(detail().getByText(value)).toBeVisible();
    }
    expect(detail().queryByText("When was the last check?")).toBeNull();
    rerender(
      workspace(
        focused({
          ...reviewed,
          canReview: false,
          instructions: "Use the current list.",
        }),
      ),
    );
    expect(detail().getByText("Use the current list.")).toBeVisible();
    expect(detail().queryByText(reviewed.instructions)).toBeNull();
    expect(detail().queryByText("Private draft text")).toBeNull();
    expect(detail().getByText(reviewed.skill)).toBeVisible();
    rerender(
      workspace({ ...member, snapshot: { checks: [], routines: [other] } }),
    );
    expect(detail().getByText("No saved prompt.")).toBeVisible();
    expect(detail().queryByText(reviewed.memory)).toBeNull();
    expect(detail().queryByText(request)).toBeNull();
  });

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

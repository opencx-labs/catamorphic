import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RoutinesPanel } from "./routines-panel.js";
import type { Routine, RoutinesPanelProps } from "./types.js";

const checks = [
  { id: "latency", label: "Latency", description: "Inspect response times." },
  { id: "queue", label: "Queue depth", description: "Count waiting jobs." },
];
const routine: Routine = {
  id: "c4f71d16-1862-413e-8c1f-203615d9b14c",
  revision: 3,
  name: "Queue watch",
  check: "queue",
  everyMinutes: 10,
  instructions: "Report a growing queue.",
  expiresAt: "2031-12-18T21:15:42.318Z",
  nextRunAt: "2031-12-18T17:05:00Z",
  status: "active",
  memory: "Ignore archived jobs.",
  skill: "Check the last five minutes.",
  proposedSkill: null,
  canReview: false,
  runs: [
    {
      id: "earlier-run",
      status: "completed",
      createdAt: "2031-12-18T16:55:00Z",
      startedAt: "2031-12-18T16:55:03Z",
      completedAt: "2031-12-18T16:55:08Z",
      summary: "Queue cleared.",
    },
  ],
};

function panel(routines = [routine]) {
  const send = vi
    .fn<RoutinesPanelProps["onCommand"]>()
    .mockResolvedValue(undefined);
  const view = (items: Routine[]) => (
    <RoutinesPanel snapshot={{ routines: items, checks }} onCommand={send} />
  );
  const { rerender } = render(view(routines));
  return { send, update: (...items: Routine[]) => rerender(view(items)) };
}

const button = (name: string) => screen.getByRole("button", { name });

async function press(name: string) {
  await act(async () => {
    fireEvent.click(button(name));
  });
}

describe("RoutinesPanel", () => {
  it("creates the requested temporary check from the empty list, without changing its end while editing", async () => {
    const { send, update } = panel([]);
    fireEvent.click(screen.getByRole("button", { name: /Queue depth/ }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), {
      target: { value: "  Queue watch " },
    });
    fireEvent.change(
      within(dialog).getByRole("combobox", { name: "Run every" }),
      { target: { value: "5" } },
    );
    const now = Date.now();
    await press("Create routine");
    const command = send.mock.calls[0]?.[0];
    if (command?.action !== "create" || !command.expiresAt)
      throw new Error("Missing expiry");
    expect(command).toMatchObject({
      name: "Queue watch",
      check: "queue",
      everyMinutes: 5,
    });
    const start = Date.parse(command.expiresAt) - 6 * 3_600_000;
    expect(start).toBeGreaterThanOrEqual(now);
    expect(start).toBeLessThanOrEqual(Date.now());
    fireEvent.animationEnd(dialog);
    update(routine);
    await press("Edit");
    fireEvent.change(screen.getByLabelText("Instructions"), {
      target: { value: "Report delays." },
    });
    await press("Save changes");
    expect(send).toHaveBeenLastCalledWith({
      action: "edit",
      id: routine.id,
      revision: 3,
      name: "Queue watch",
      instructions: "Report delays.",
      everyMinutes: 10,
      expiresAt: routine.expiresAt,
    });
  });

  it("targets the selected revision and requires confirmation before stopping", async () => {
    const other: Routine = {
      ...routine,
      id: "other",
      name: "Other check",
      status: "paused",
    };
    const { send, update } = panel([routine, other]);
    await press("Run now");
    await press("Pause");
    expect(send.mock.calls.map(([command]) => command.action)).toEqual([
      "run",
      "pause",
    ]);
    fireEvent.click(screen.getByRole("button", { name: /Other check/ }));
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
    await press("Resume");
    expect(send).toHaveBeenLastCalledWith({
      action: "resume",
      id: "other",
      revision: 3,
    });
    update({ ...other, revision: 4, status: "active" }, routine);
    await press("Stop");
    expect(send).toHaveBeenCalledTimes(3);
    await press("Stop routine");
    expect(send).toHaveBeenLastCalledWith({
      action: "stop",
      id: "other",
      revision: 4,
    });
  });

  it.each(["stopped", "expired"] as const)(
    "keeps %s run evidence inspectable without allowing new runs",
    (status) => {
      const { update } = panel();
      expect(button("Run now")).toBeEnabled();
      update({ ...routine, status });
      expect(
        screen.queryByRole("button", { name: /^(Run now|Resume|Edit|Stop)$/ }),
      ).toBeNull();
      expect(screen.getByText("earlier-run")).not.toBeVisible();
      fireEvent.click(screen.getByText("Completed"));
      expect(screen.getByText("earlier-run")).toBeVisible();
    },
  );

  it("keeps a memory draft on failure and blocks overwriting a newer revision", async () => {
    const { send, update } = panel();
    send.mockRejectedValueOnce(new Error("Could not reach Work."));
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    await press("Edit memory");
    const notes = screen.getByRole("textbox");
    fireEvent.change(notes, { target: { value: "Check retries first." } });
    await press("Save memory");
    expect(send).toHaveBeenCalledWith({
      action: "memory",
      id: routine.id,
      revision: 3,
      text: "Check retries first.",
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not reach Work.",
    );
    expect(notes).toHaveValue("Check retries first.");
    update({ ...routine, revision: 4, memory: "Updated elsewhere." });
    expect(button("Save memory")).toBeDisabled();
    expect(notes).toHaveValue("Check retries first.");
  });

  it("separates a proposed skill from an authorized decision and prevents duplicate review", async () => {
    const { send, update } = panel();
    fireEvent.click(screen.getByRole("tab", { name: "Skill" }));
    await press("Propose change");
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Use a ten-minute window." },
    });
    await press("Submit for review");
    expect(send).toHaveBeenCalledWith({
      action: "propose",
      id: routine.id,
      revision: 3,
      text: "Use a ten-minute window.",
    });
    fireEvent.animationEnd(screen.getByRole("dialog"));
    const next = {
      ...routine,
      proposedSkill: "Use a ten-minute window.",
      revision: 4,
    };
    update(next);
    expect(screen.getByText(routine.skill)).toBeVisible();
    expect(screen.getByText(next.proposedSkill)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    update({ ...next, canReview: true });
    const decision = Promise.withResolvers<void>();
    send.mockReturnValueOnce(decision.promise);
    const approve = button("Approve");
    fireEvent.click(approve);
    expect(send).toHaveBeenLastCalledWith({
      action: "approve",
      id: routine.id,
      revision: 4,
    });
    expect(approve).toBeDisabled();
    expect(button("Reject")).toBeDisabled();
    await act(async () => decision.resolve());
    update({
      ...next,
      revision: 5,
      proposedSkill: "Check yesterday.",
      canReview: true,
    });
    await press("Reject");
    expect(send).toHaveBeenLastCalledWith({
      action: "reject",
      id: routine.id,
      revision: 5,
    });
  });
});

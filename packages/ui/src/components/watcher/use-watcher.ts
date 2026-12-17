"use client";

import { useState } from "react";
import type { Routine } from "../routines/types.js";
import type { WatcherView } from "./types.js";

/** Keep selection by ID only. The host can remove records on each refresh. */
export function useWatcher(view: WatcherView) {
  const [tab, select] = useState("routines");
  const [routineId, pickRoutine] = useState<string>();
  const [threadId, pickThread] = useState<string>();
  const [runId, pickRun] = useState<string>();
  const { threads } = view;
  const routines = view.snapshot.routines.map((routine) =>
    !routine.canReview && routine.proposedSkill !== null
      ? { ...routine, proposedSkill: null }
      : routine,
  );
  const history = routines
    .flatMap((routine) => routine.runs.map((run) => ({ routine, run })))
    .sort((a, b) => Date.parse(b.run.createdAt) - Date.parse(a.run.createdAt));
  return {
    tab,
    select,
    routine: routines.find((r) => r.id === routineId) ?? routines[0],
    thread: threads.find((t) => t.id === threadId) ?? threads[0],
    entry: history.find((item) => item.run.id === runId) ?? history[0],
    history,
    pickRoutine,
    pickThread,
    pickRun,
  };
}

interface RoutineDetails {
  prompt: string;
  source: "instructions" | "topic" | "check" | "none";
  request?: string;
  memory: string;
  skill: string;
  proposedSkill: string | null;
}

/** Read only saved member-facing fields. A thread's first request may predate later edits. */
export function watcherRoutineDetails(
  view: WatcherView,
  routine: Routine,
): RoutineDetails {
  const current = view.snapshot.routines.find((item) => item.id === routine.id);
  if (!current)
    return {
      prompt: "",
      source: "none",
      memory: "",
      skill: "",
      proposedSkill: null,
    };
  const description = view.snapshot.checks.find(
    (check) => check.id === current.check,
  )?.description;
  const request = current.threadId
    ? view.threads.find((thread) => thread.id === current.threadId)?.turns[0]
        ?.prompt
    : undefined;
  const details = {
    ...(request === undefined ? {} : { request }),
    memory: current.memory,
    skill: current.skill,
    proposedSkill: current.canReview ? current.proposedSkill : null,
  };
  if (current.instructions.trim())
    return { ...details, prompt: current.instructions, source: "instructions" };
  if (current.route?.topic.trim())
    return { ...details, prompt: current.route.topic, source: "topic" };
  if (description?.trim())
    return { ...details, prompt: description, source: "check" };
  return { ...details, prompt: "", source: "none" };
}

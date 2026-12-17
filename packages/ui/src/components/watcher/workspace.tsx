"use client";

import {
  Badge,
  EmptyState,
  Tab,
  TabList,
  TabPanel,
  Tabs,
} from "@catamorphic/app/ui";
import {
  ArrowUpRight,
  ChevronRight,
  Clock3,
  History,
  Radio,
  ScrollText,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { matchCount } from "../routines/routine-tabs.js";
import type { Routine } from "../routines/types.js";
import type { WatcherWorkspaceProps } from "./types.js";

type Run = Routine["runs"][number];

function Time({ value }: { value: string }) {
  const time = new Date(value.includes("T") ? value : Number(value) * 1000);
  if (!Number.isFinite(time.getTime())) return null;
  return (
    <time
      dateTime={value.includes("T") ? value : time.toISOString()}
      title={time.toLocaleString()}
    >
      {time.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      })}
    </time>
  );
}

function Status({ value }: { value: string }) {
  return (
    <Badge data-state={value}>
      {value.charAt(0).toUpperCase() + value.slice(1)}
    </Badge>
  );
}

const cadence = (r: Routine) =>
  r.everyMinutes === 60 ? "Hourly" : `Every ${r.everyMinutes} min`;
const result = (routine: Routine, run: Run) =>
  routine.route
    ? run.status === "completed"
      ? matchCount(run.summary)
      : null
    : run.summary;

function Split({
  label,
  rows,
  empty,
  selected,
  choose,
  children,
}: {
  label: string;
  rows: { id: string; name: string; meta: ReactNode }[];
  empty: string;
  selected?: string;
  choose: (id: string) => void;
  children: ReactNode;
}) {
  if (!rows.length) return <EmptyState message={empty} />;
  return (
    <div className="ww-split">
      <nav aria-label={label}>
        <h2>
          {label}
          <span>{rows.length}</span>
        </h2>
        {rows.map((row) => (
          <button
            type="button"
            key={row.id}
            aria-current={selected === row.id ? "true" : undefined}
            onClick={() => choose(row.id)}
          >
            <strong>{row.name}</strong>
            <span>{row.meta}</span>
          </button>
        ))}
      </nav>
      <article key={selected}>{children}</article>
    </div>
  );
}

/** Read-only projections of the current member's Slack activity. */
export function WatcherWorkspace({ title, view }: WatcherWorkspaceProps) {
  const [tab, select] = useState("routines");
  const [routineId, pickRoutine] = useState<string>();
  const [threadId, pickThread] = useState<string>();
  const [runId, pickRun] = useState<string>();
  const {
    threads,
    snapshot: { routines },
  } = view;
  const history = routines
    .flatMap((routine) => routine.runs.map((run) => ({ routine, run })))
    .sort((a, b) => Date.parse(b.run.createdAt) - Date.parse(a.run.createdAt));
  const routine = routines.find((r) => r.id === routineId) ?? routines[0];
  const thread = threads.find((t) => t.id === threadId) ?? threads[0];
  const entry = history.find((item) => item.run.id === runId) ?? history[0];
  function transcript(id?: string | null) {
    if (!id || !threads.some((t) => t.id === id)) return null;
    return (
      <button
        type="button"
        className="ww-link"
        onClick={() => {
          pickThread(id);
          select("transcripts");
        }}
      >
        View transcript <ArrowUpRight size={15} />
      </button>
    );
  }
  return (
    <section className="wk-watcher" aria-label={title}>
      <header className="ww-top">
        <span className="ww-mark">
          <Radio size={21} />
        </span>
        <h1>{title}</h1>
        <span className="ww-member">{view.name}</span>
        <Badge>Read only</Badge>
      </header>
      <Tabs value={tab} onValueChange={select} className="ww-tabs">
        <TabList aria-label="Watcher views">
          <Tab value="routines">
            <Clock3 size={16} />
            Routines
          </Tab>
          <Tab value="transcripts">
            <ScrollText size={16} />
            Transcripts
          </Tab>
          <Tab value="history">
            <History size={16} />
            Run history
          </Tab>
        </TabList>
        <TabPanel value="routines">
          <Split
            label="Routines"
            rows={routines.map((r) => ({
              id: r.id,
              name: r.name,
              meta: (
                <>
                  <Status value={r.status} />
                  {cadence(r)}
                </>
              ),
            }))}
            empty="Ask Watcher in Slack to start your first routine."
            selected={routine?.id}
            choose={pickRoutine}
          >
            {routine && (
              <>
                <div className="ww-meta">
                  <Status value={routine.status} />
                  {transcript(routine.threadId)}
                </div>
                <h2>{routine.name}</h2>
                {routine.instructions && <p>{routine.instructions}</p>}
                <dl>
                  {routine.route && (
                    <>
                      <dt>Topic</dt>
                      <dd>{routine.route.topic}</dd>
                      <dt>Delivery</dt>
                      <dd>
                        #{routine.route.source} →{" "}
                        {routine.route.destination.startsWith("D")
                          ? "Your DM"
                          : `#${routine.route.destination}`}
                      </dd>
                    </>
                  )}
                  <dt>Schedule</dt>
                  <dd>{cadence(routine)}</dd>
                  {routine.nextRunAt && (
                    <>
                      <dt>Next run</dt>
                      <dd>
                        <Time value={routine.nextRunAt} />
                      </dd>
                    </>
                  )}
                  {routine.expiresAt && (
                    <>
                      <dt>End time</dt>
                      <dd>
                        <Time value={routine.expiresAt} />
                      </dd>
                    </>
                  )}
                </dl>
                <h3>Run history</h3>
                {!routine.runs.length && (
                  <p className="ww-muted">No runs yet.</p>
                )}
                {[...routine.runs]
                  .sort(
                    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
                  )
                  .map((run) => (
                    <button
                      key={run.id}
                      type="button"
                      className="ww-run"
                      onClick={() => {
                        pickRun(run.id);
                        select("history");
                      }}
                    >
                      <Status value={run.status} />
                      <Time value={run.createdAt} />
                      <span>{result(routine, run)}</span>
                      <ChevronRight size={15} />
                    </button>
                  ))}
              </>
            )}
          </Split>
        </TabPanel>
        <TabPanel value="transcripts">
          <Split
            label="Transcripts"
            rows={threads.map((t) => ({
              id: t.id,
              name: t.turns[0]?.prompt || "Slack thread",
              meta: <Time value={t.turns.at(-1)?.ts ?? t.id} />,
            }))}
            empty="Your requests and replies in Slack will appear here."
            selected={thread?.id}
            choose={pickThread}
          >
            {thread && (
              <>
                <h2>Slack transcript</h2>
                {[...thread.turns]
                  .sort((a, b) => Number(a.ts) - Number(b.ts))
                  .map((turn) => (
                    <section key={turn.id} className="ww-turn">
                      <div className="ww-meta">
                        <strong>{view.name}</strong>
                        <Time value={turn.ts} />
                      </div>
                      <p>{turn.prompt}</p>
                      <div className="ww-meta">
                        <strong>Watcher</strong>
                        {turn.decision && <Status value={turn.decision} />}
                      </div>
                      <p>{turn.reply}</p>
                    </section>
                  ))}
              </>
            )}
          </Split>
        </TabPanel>
        <TabPanel value="history">
          <Split
            label="Run history"
            rows={history.map(({ routine, run }) => ({
              id: run.id,
              name: routine.name,
              meta: (
                <>
                  <Status value={run.status} />
                  <Time value={run.createdAt} />
                </>
              ),
            }))}
            empty="When a routine from Slack runs, its results will appear here."
            selected={entry?.run.id}
            choose={pickRun}
          >
            {entry && (
              <>
                <div className="ww-meta">
                  <Status value={entry.run.status} />
                  {transcript(entry.routine.threadId)}
                </div>
                <h2>{entry.routine.name}</h2>
                <dl>
                  <dt>Queued</dt>
                  <dd>
                    <Time value={entry.run.createdAt} />
                  </dd>
                  {entry.run.startedAt && (
                    <>
                      <dt>Started</dt>
                      <dd>
                        <Time value={entry.run.startedAt} />
                      </dd>
                    </>
                  )}
                  {entry.run.completedAt && (
                    <>
                      <dt>Finished</dt>
                      <dd>
                        <Time value={entry.run.completedAt} />
                      </dd>
                    </>
                  )}
                </dl>
                <h3>Result</h3>
                <p>
                  {result(entry.routine, entry.run) || "No result available."}
                </p>
              </>
            )}
          </Split>
        </TabPanel>
      </Tabs>
    </section>
  );
}

import { Tab, TabList, TabPanel, Tabs } from "@catamorphic/app/ui";
import { ChevronRight, Pencil } from "lucide-react";
import { useState } from "react";
import { PendingButton } from "../access/pending-button.js";
import type { Routine, RoutineCommand } from "./types.js";

const runNames = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

export function matchCount(summary: string | null) {
  if (!summary || summary.length > 6000) return "No verified result.";
  try {
    const data: unknown = JSON.parse(summary);
    if (
      data &&
      typeof data === "object" &&
      Object.keys(data).length === 1 &&
      "matches" in data &&
      Array.isArray(data.matches) &&
      data.matches.every(
        (value: unknown) =>
          typeof value === "string" && /^\d{10,12}\.\d{6}$/.test(value),
      )
    ) {
      const count = new Set(data.matches).size;
      return count === 1 ? "1 match" : `${count} matches`;
    }
  } catch {
    return "No verified result.";
  }
  return "No verified result.";
}

function History({ runs, route }: Pick<Routine, "runs" | "route">) {
  if (!runs.length) return <p className="rt-muted">No runs yet.</p>;
  return (
    <div className="rt-history">
      {runs.map((run) => {
        const date = new Date(run.createdAt);
        const summary = route
          ? run.status === "completed"
            ? matchCount(run.summary)
            : null
          : run.summary;
        return (
          <details key={run.id}>
            <summary>
              <ChevronRight size={14} />
              <span className="rt-status" data-status={run.status}>
                {runNames[run.status]}
              </span>
              <time dateTime={run.createdAt}>
                {date.toLocaleString(undefined, {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </time>
              <span className="rt-preview">{summary}</span>
            </summary>
            <div className="rt-run">
              {summary && <p className="rt-text">{summary}</p>}
              <dl>
                <dt>Run ID</dt>
                <dd>
                  <code>{run.id}</code>
                </dd>
                <dt>Queued</dt>
                <dd>{date.toLocaleString()}</dd>
                {run.startedAt && (
                  <>
                    <dt>Started</dt>
                    <dd>{new Date(run.startedAt).toLocaleString()}</dd>
                  </>
                )}
                {run.completedAt && (
                  <>
                    <dt>Finished</dt>
                    <dd>{new Date(run.completedAt).toLocaleString()}</dd>
                  </>
                )}
              </dl>
            </div>
          </details>
        );
      })}
    </div>
  );
}

export function RoutineTabs({
  routine,
  editable,
  pending,
  act,
  edit,
}: {
  routine: Routine;
  editable: boolean;
  pending?: RoutineCommand["action"];
  act: (action: "approve" | "reject") => void;
  edit: (action: "memory" | "propose") => void;
}) {
  const [tab, setTab] = useState("runs");
  const proposal = routine.proposedSkill;
  return (
    <Tabs value={tab} onValueChange={setTab}>
      <TabList aria-label="Routine details">
        <Tab value="runs">Runs</Tab>
        <Tab value="memory">Memory</Tab>
        <Tab value="skill">
          Skill
          {proposal && (
            <span className="rt-flag" role="img" aria-label="Pending review" />
          )}
        </Tab>
      </TabList>
      <TabPanel value="runs">
        <History runs={routine.runs} route={routine.route} />
      </TabPanel>
      <TabPanel value="memory">
        <div className="rt-row">
          <h4>Routine memory</h4>
          {editable && (
            <button
              type="button"
              className="button-secondary"
              disabled={!!pending}
              onClick={() => edit("memory")}
            >
              <Pencil size={13} /> Edit memory
            </button>
          )}
        </div>
        {routine.memory ? (
          <p className="rt-text">{routine.memory}</p>
        ) : (
          <p className="rt-muted">No saved notes.</p>
        )}
      </TabPanel>
      <TabPanel value="skill">
        <div className="rt-row">
          <h4>Current skill</h4>
          {editable && !proposal && (
            <button
              type="button"
              className="button-secondary"
              disabled={!!pending}
              onClick={() => edit("propose")}
            >
              <Pencil size={13} /> Propose change
            </button>
          )}
        </div>
        {routine.skill ? (
          <p className="rt-text">{routine.skill}</p>
        ) : (
          <p className="rt-muted">No skill yet.</p>
        )}
        {proposal && (
          <div className="rt-review">
            <h4>Proposed skill</h4>
            <p className="rt-text">{proposal}</p>
            {editable &&
              (routine.canReview ? (
                <div className="rt-actions">
                  <PendingButton
                    type="button"
                    className="button-primary"
                    pending={pending === "approve"}
                    disabled={!!pending}
                    onClick={() => act("approve")}
                  >
                    Approve
                  </PendingButton>
                  <PendingButton
                    type="button"
                    className="button-secondary"
                    pending={pending === "reject"}
                    disabled={!!pending}
                    onClick={() => act("reject")}
                  >
                    Reject
                  </PendingButton>
                </div>
              ) : (
                <p className="rt-muted">Waiting for review.</p>
              ))}
          </div>
        )}
      </TabPanel>
    </Tabs>
  );
}

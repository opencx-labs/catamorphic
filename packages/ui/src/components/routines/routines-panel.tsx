"use client";

import { Pause, Pencil, Play, Plus, Square } from "lucide-react";
import { useState } from "react";
import { PendingButton } from "../access/pending-button.js";
import { type Editor, RoutineEditor } from "./routine-editor.js";
import { RoutineTabs } from "./routine-tabs.js";
import type { Routine, RoutineCommand, RoutinesPanelProps } from "./types.js";

const statusNames = {
  active: "Active",
  paused: "Paused",
  stopped: "Stopped",
  expired: "Expired",
};

function cadence(minutes: number) {
  return minutes === 60 ? "Hourly" : `Every ${minutes} min`;
}

function Status({ status }: Pick<Routine, "status">) {
  return (
    <span className="rt-status" data-status={status}>
      {statusNames[status]}
    </span>
  );
}

function Time({ value }: { value: string }) {
  const date = new Date(value);
  return (
    <time dateTime={value} title={date.toLocaleString()}>
      {date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })}
    </time>
  );
}

/**
 * Controlled by the host. Import @catamorphic/ui/routines.css once.
 * Pass the newest routine first and refresh the snapshot after each command.
 */
export function RoutinesPanel({
  snapshot,
  onCommand,
  channelName,
}: RoutinesPanelProps) {
  const { routines } = snapshot;
  const checks = snapshot.checks.filter((check) => !check.routed);
  const slackOnly = !checks.length && snapshot.checks.length > 0;
  const guidance = "Ask your assistant to start a Slack watch.";
  const [selected, select] = useState(routines[0]?.id);
  const [editor, setEditor] = useState<Editor>();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<RoutineCommand["action"]>();
  const [error, setError] = useState<string>();
  const routine = routines.find((item) => item.id === selected) ?? routines[0];
  const check = snapshot.checks.find((item) => item.id === routine?.check);
  const active = routine?.status === "active";
  const editable = active || routine?.status === "paused";
  const busy = !!pending;

  function edit(action: Editor["action"], checkId?: string) {
    if (action === "create")
      setEditor({ action, check: checkId ?? checks[0]?.id ?? "" });
    else if (routine) setEditor({ action, routine });
    else return;
    setError(undefined);
    setOpen(true);
  }

  async function send(command: RoutineCommand) {
    if (pending) return;
    setPending(command.action);
    setError(undefined);
    try {
      await onCommand(command);
      if (command.action === "create") select(undefined);
      setOpen(false);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not update the routine. Try again.",
      );
    } finally {
      setPending(undefined);
    }
  }

  function act(action: "pause" | "resume" | "run" | "approve" | "reject") {
    if (routine)
      void send({ action, id: routine.id, revision: routine.revision });
  }

  return (
    <section className="catamorphic-routines" aria-label="Routines">
      <header className="rt-head">
        <h2>Routines</h2>
        {slackOnly && routine && <p className="rt-muted">{guidance}</p>}
        {checks.length > 0 && (
          <button
            type="button"
            className="button-primary"
            disabled={busy}
            onClick={() => edit("create")}
          >
            <Plus size={15} /> New routine
          </button>
        )}
      </header>
      {routine ? (
        <div className="rt-layout">
          <nav className="rt-list" aria-label="Choose a routine">
            {routines.map((item) => (
              <button
                type="button"
                key={item.id}
                aria-current={routine.id === item.id ? "true" : undefined}
                disabled={busy}
                onClick={() => {
                  select(item.id);
                  setError(undefined);
                }}
              >
                <strong>{item.name}</strong>
                <span className="rt-meta">
                  <Status status={item.status} />
                  {cadence(item.everyMinutes)}
                </span>
              </button>
            ))}
          </nav>
          <article key={routine.id} className="rt-detail">
            <div className="rt-meta">
              <Status status={routine.status} />
              {check?.label ?? routine.check}
            </div>
            <div className="rt-row">
              <h3>{routine.name}</h3>
              {editable && (
                <div className="rt-actions">
                  {active && (
                    <PendingButton
                      type="button"
                      className="button-secondary"
                      pending={pending === "run"}
                      disabled={busy}
                      onClick={() => act("run")}
                    >
                      <Play size={13} /> Run now
                    </PendingButton>
                  )}
                  <PendingButton
                    type="button"
                    className="button-secondary"
                    pending={pending === "pause" || pending === "resume"}
                    disabled={busy}
                    onClick={() => act(active ? "pause" : "resume")}
                  >
                    {active ? <Pause size={13} /> : <Play size={13} />}
                    {active ? "Pause" : "Resume"}
                  </PendingButton>
                  <button
                    type="button"
                    className="button-ghost"
                    disabled={busy}
                    onClick={() => edit("edit")}
                  >
                    <Pencil size={13} /> Edit
                  </button>
                  <button
                    type="button"
                    className="button-ghost"
                    disabled={busy}
                    onClick={() => edit("stop")}
                  >
                    <Square size={12} /> Stop
                  </button>
                </div>
              )}
            </div>
            {routine.instructions && (
              <p className="rt-text">{routine.instructions}</p>
            )}
            <dl className="rt-facts">
              {routine.route && (
                <>
                  <div>
                    <dt>Slack delivery</dt>
                    <dd>
                      {channelName?.(routine.route.source) ??
                        `#${routine.route.source}`}{" "}
                      →{" "}
                      {routine.route.destination.startsWith("D")
                        ? "Your DM"
                        : (channelName?.(routine.route.destination) ??
                          `#${routine.route.destination}`)}
                    </dd>
                  </div>
                  <div>
                    <dt>Topic</dt>
                    <dd>{routine.route.topic}</dd>
                  </div>
                </>
              )}
              <div>
                <dt>Schedule</dt>
                <dd>{cadence(routine.everyMinutes)}</dd>
              </div>
              {active && (
                <div>
                  <dt>Next run</dt>
                  <dd>
                    {routine.nextRunAt ? (
                      <Time value={routine.nextRunAt} />
                    ) : (
                      "Unscheduled"
                    )}
                  </dd>
                </div>
              )}
              {routine.status !== "stopped" && (
                <div>
                  <dt>{routine.status === "expired" ? "Expired" : "Ends"}</dt>
                  <dd>
                    {routine.expiresAt ? (
                      <Time value={routine.expiresAt} />
                    ) : (
                      "No end date"
                    )}
                  </dd>
                </div>
              )}
            </dl>
            {!open && error && <p role="alert">{error}</p>}
            <RoutineTabs
              routine={routine}
              editable={editable}
              pending={pending}
              edit={edit}
              act={act}
            />
          </article>
        </div>
      ) : (
        <div className="rt-empty">
          {checks.length === 0 ? (
            <p>{slackOnly ? guidance : "No checks available."}</p>
          ) : (
            <>
              <h3>Choose a check to start your first routine</h3>
              {checks.map((item) => (
                <button
                  className="rt-choice"
                  type="button"
                  key={item.id}
                  disabled={busy}
                  onClick={() => edit("create", item.id)}
                >
                  <span>
                    <strong>{item.label}</strong>
                    <span>{item.description}</span>
                  </span>
                  <Plus size={16} />
                </button>
              ))}
            </>
          )}
        </div>
      )}
      {editor && (
        <RoutineEditor
          editor={editor}
          open={open}
          snapshot={{ ...snapshot, checks }}
          pending={pending}
          error={error}
          submit={send}
          close={() => {
            if (!busy) {
              setOpen(false);
              setError(undefined);
            }
          }}
        />
      )}
    </section>
  );
}

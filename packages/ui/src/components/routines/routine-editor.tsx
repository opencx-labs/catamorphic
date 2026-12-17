import { Dialog } from "@catamorphic/app/ui";
import { type FormEvent, useState } from "react";
import { PendingButton } from "../access/pending-button.js";
import {
  intervals,
  type Routine,
  type RoutineCommand,
  type RoutineSnapshot,
} from "./types.js";

export type Editor =
  | { action: "create"; check: string }
  | { action: "edit" | "memory" | "propose" | "stop"; routine: Routine };

const labels = {
  create: ["New routine", "Create routine"],
  edit: ["Edit routine", "Save changes"],
  memory: ["Edit memory", "Save memory"],
  propose: ["Propose a skill change", "Submit for review"],
  stop: ["Stop routine?", "Stop routine"],
};

function CheckPicker({
  checks,
  initial,
}: {
  checks: RoutineSnapshot["checks"];
  initial: string;
}) {
  const [id, setId] = useState(initial);
  return (
    <label>
      Check
      <select
        name="check"
        required
        value={id}
        onChange={(event) => setId(event.target.value)}
      >
        {checks.map((check) => (
          <option key={check.id} value={check.id}>
            {check.label}
          </option>
        ))}
      </select>
      <span className="rt-muted">
        {checks.find((check) => check.id === id)?.description}
      </span>
    </label>
  );
}

function Schedule({
  editor,
  checks,
}: {
  editor: Editor;
  checks: RoutineSnapshot["checks"];
}) {
  const routine = editor.action === "create" ? undefined : editor.routine;
  return (
    <>
      <label>
        Name
        <input
          name="name"
          required
          pattern=".*\S.*"
          maxLength={80}
          defaultValue={routine?.name}
        />
      </label>
      {editor.action === "create" && (
        <CheckPicker checks={checks} initial={editor.check} />
      )}
      <label>
        Instructions
        <textarea
          rows={4}
          name="instructions"
          maxLength={2000}
          defaultValue={routine?.instructions}
        />
      </label>
      <div className="rt-schedule">
        <label>
          Run every
          <select
            name="everyMinutes"
            defaultValue={routine?.everyMinutes ?? 15}
          >
            {intervals.map((minutes) => (
              <option value={minutes} key={minutes}>
                {minutes} minutes
              </option>
            ))}
          </select>
        </label>
        <label>
          Ends
          <select
            name="lifetime"
            defaultValue={routine ? (routine.expiresAt ? "keep" : "none") : "6"}
          >
            {routine?.expiresAt && (
              <option value="keep">
                {new Date(routine.expiresAt).toLocaleString()}
              </option>
            )}
            <option value="1">In 1 hour</option>
            <option value="6">In 6 hours</option>
            <option value="24">In 24 hours</option>
            <option value="168">In 7 days</option>
            <option value="none">No end date</option>
          </select>
        </label>
      </div>
    </>
  );
}

function commandFor(editor: Editor, data: FormData): RoutineCommand {
  const text = (field: string) => String(data.get(field) ?? "").trim();
  if (editor.action !== "create") {
    const { id, revision } = editor.routine;
    if (editor.action === "stop") return { action: "stop", id, revision };
    if (editor.action === "memory" || editor.action === "propose")
      return { action: editor.action, id, revision, text: text("text") };
  }
  const hours = text("lifetime");
  const everyMinutes = intervals.find(
    (minutes) => minutes === Number(text("everyMinutes")),
  );
  if (!everyMinutes) throw new Error("Choose a valid interval.");
  const settings = {
    name: text("name"),
    instructions: text("instructions"),
    everyMinutes,
    expiresAt:
      hours === "keep" && editor.action === "edit"
        ? editor.routine.expiresAt
        : hours === "none"
          ? null
          : new Date(Date.now() + Number(hours) * 3_600_000).toISOString(),
  };
  if (editor.action === "create")
    return { action: "create", check: text("check"), ...settings };
  const { id, revision } = editor.routine;
  return { action: "edit", id, revision, ...settings };
}

export function RoutineEditor({
  editor,
  snapshot,
  pending,
  error,
  open,
  submit,
  close,
}: {
  editor: Editor;
  snapshot: RoutineSnapshot;
  pending?: RoutineCommand["action"];
  error?: string;
  open: boolean;
  submit: (command: RoutineCommand) => Promise<void>;
  close: () => void;
}) {
  const [title, submitLabel] = labels[editor.action];
  const current =
    editor.action === "create"
      ? undefined
      : snapshot.routines.find((item) => item.id === editor.routine.id);
  const stale =
    open &&
    editor.action !== "create" &&
    current?.revision !== editor.routine.revision;
  const disabled = !open || !!pending || stale;
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    void submit(commandFor(editor, new FormData(event.currentTarget)));
  }

  return (
    <Dialog
      open={open}
      className="catamorphic-routine-dialog"
      title={title}
      onClose={close}
      closeOnOverlayClick={false}
    >
      <form onSubmit={save}>
        <fieldset disabled={!open || !!pending}>
          {(editor.action === "edit" || editor.action === "create") && (
            <Schedule editor={editor} checks={snapshot.checks} />
          )}
          {editor.action === "stop" && (
            <p>
              Stop <strong>{editor.routine.name}</strong> and cancel its
              remaining runs? You can still read its history. You cannot restart
              it.
            </p>
          )}
          {editor.action === "memory" && (
            <label>
              Notes for {editor.routine.name}
              <textarea
                name="text"
                rows={8}
                maxLength={4000}
                defaultValue={editor.routine.memory}
              />
              <span className="rt-muted">
                Only this routine uses these notes. Clear them to forget them.
              </span>
            </label>
          )}
          {editor.action === "propose" && (
            <label>
              Proposed skill for {editor.routine.name}
              <textarea
                name="text"
                rows={10}
                maxLength={4000}
                required
                defaultValue={editor.routine.skill}
              />
              <span className="rt-muted">
                The current skill stays in use until approval.
              </span>
            </label>
          )}
        </fieldset>
        <p role="alert">
          {stale
            ? "This routine changed. Reopen it to use the latest revision."
            : error}
        </p>
        <div className="rt-actions">
          <button
            type="button"
            className="button-ghost"
            disabled={!!pending}
            onClick={close}
          >
            Cancel
          </button>
          <PendingButton
            type="submit"
            className={
              editor.action === "stop" ? "button-danger" : "button-primary"
            }
            pending={pending === editor.action}
            disabled={disabled}
          >
            {submitLabel}
          </PendingButton>
        </div>
      </form>
    </Dialog>
  );
}

-- A project's workflows check a typed result before Work records it
-- (ADR 0359). One row per check: the waited event `session.result-check`
-- recorded for a submission that passed its schema, while project
-- automations listen for it.
--
-- event_id: the Project Event the check is. Its runs carry it
-- (workflow_runs.event_id), which is what lets them refuse the result.
-- submission: a digest of the result's name, its value and the input the
-- chat had taken in, so a call sent again joins the check under way, or
-- answers with what it recorded, instead of checking or recording twice.
-- status: `waiting` while the submitting call waits for the event's runs,
-- then `recorded`, `refused`, or `unchecked` (a run failed, was canceled or
-- never started, or the wait ended first). Only a `waiting` check takes a
-- refusal. refusals: [{ runId, workflowName, reason, at }]. reason: why an
-- unchecked one did not finish. result_item_id: the item a recorded one
-- became.
CREATE TABLE result_checks (
    event_id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    session_id uuid NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    turn_id uuid NOT NULL REFERENCES agent_turns(id) ON DELETE CASCADE,
    attempt_id uuid NOT NULL,
    name text NOT NULL,
    submission text NOT NULL,
    status text NOT NULL DEFAULT 'waiting',
    refusals jsonb NOT NULL DEFAULT '[]'::jsonb,
    reason text,
    result_item_id uuid,
    deadline_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    settled_at timestamp with time zone,
    CONSTRAINT chk_result_check_status CHECK (status IN ('waiting', 'recorded', 'refused', 'unchecked')),
    CONSTRAINT chk_result_check_refusals CHECK (jsonb_typeof(refusals) = 'array')
);
-- One check at a time of the same submission of a turn.
CREATE UNIQUE INDEX result_checks_waiting ON result_checks (turn_id, submission) WHERE status = 'waiting';
-- A call sent again finds what its submission came to.
CREATE INDEX result_checks_submission ON result_checks (turn_id, submission, created_at DESC);
CREATE INDEX result_checks_session ON result_checks (session_id, created_at DESC);

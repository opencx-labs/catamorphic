-- A machine stops with its quiet workspaces (ADR 0361).
--
-- An Allocation is `stopped` while its machine is stopped, or was and has
-- not served it since: its sandbox is stopped, never destroyed, saved to
-- its session branch first, and it keeps its capacity reservation. It is
-- still the chat's one workspace, so no second Allocation is admitted for
-- the chat beside it. The next turn, terminal, preview or workflow command
-- makes it `active` again once its machine serves.
ALTER TABLE execution_allocations
    DROP CONSTRAINT execution_allocations_status_check,
    DROP CONSTRAINT chk_execution_allocation_release;
ALTER TABLE execution_allocations
    ADD CONSTRAINT execution_allocations_status_check
        CHECK (status IN ('active', 'stopped', 'released')),
    ADD CONSTRAINT chk_execution_allocation_release CHECK (
        (status IN ('active', 'stopped') AND released_at IS NULL)
        OR (status = 'released' AND released_at IS NOT NULL)
    ),
    ADD CONSTRAINT chk_execution_allocation_stopped_node
        CHECK (status <> 'stopped' OR worker_node_id IS NOT NULL);

DROP INDEX uq_execution_allocations_active_workload;
CREATE UNIQUE INDEX uq_execution_allocations_active_workload
    ON execution_allocations (workload_kind, root_workload_id)
    WHERE status IN ('active', 'stopped');

-- Work waiting for one machine in particular: the worker node whose
-- stopped workspace it needs. Null for work any machine open to it takes.
-- Such a wait is demand while it is tried, whether a turn, a terminal, a
-- preview or a workflow's command waits.
ALTER TABLE placement_waits
    ADD COLUMN worker_node_id text;

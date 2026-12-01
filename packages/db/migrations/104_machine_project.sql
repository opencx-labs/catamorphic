-- The project that accounts for a machine (ADR 0364): the plan names it, and
-- the machine's events are recorded for it as well as the projects the
-- machine is for. It grants nobody access, so a change needs no reset. No
-- foreign key: the plan is host code, and a project it names that does not
-- exist only means its events reach nobody there.
ALTER TABLE work_machines
    ADD COLUMN project_id uuid;

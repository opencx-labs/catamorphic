-- An uncertain sandbox create is resolved by asking its machine (ADR 0373).

-- Each create of an Allocation's sandbox is one attempt, numbered by the
-- claim that marks creation started, and labelled on the sandbox as
-- `allocationCreate=<id>/<attempt>`. An active Allocation whose create was
-- lost asks its machine about that attempt alone: an answer of none closes
-- it there, and the next attempt is a label nothing closed.
ALTER TABLE execution_allocations
  ADD COLUMN sandbox_creation_attempt integer NOT NULL DEFAULT 0;

-- The creator's hold on a create in progress, renewed while it waits and
-- cleared once its create returns or throws. Its machine is asked about an
-- active Allocation's create only once this has lapsed or been cleared, so
-- a create still waiting in the queue for a live creator is never closed.
ALTER TABLE execution_allocations
  ADD COLUMN sandbox_creation_until timestamptz;

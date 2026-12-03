-- A cache copy is made while a machine is prepared for the work that needs
-- it (ADR 0372). A fill is no longer work of its own: no queue, no
-- placement, no retry. Each row is one attempt, made under the Allocation of
-- the chat, run or machine preparation that needed the copy.

-- Fill requests by workflow are gone; `prepareMachine` makes a named
-- machine ready instead.
DROP TABLE environment_cache_requests;

-- What the old queue still held never runs: the next work that needs a copy
-- makes it. The Allocations its fills held are given back first, so each
-- machine's cleanup destroys their sandboxes and frees their reservations;
-- nothing reads them after this change. Every replica is upgraded with this
-- migration: an older one reads the columns dropped below.
UPDATE execution_allocations
  SET status = 'released',
      released_at = now(),
      release_reason = 'retired'
  WHERE status IN ('active', 'stopped')
    AND root_workload_id IN (
      SELECT id FROM environment_cache_fills
        WHERE status IN ('queued', 'running')
    );
DELETE FROM environment_cache_fills
  WHERE status = 'queued' OR worker_node_id IS NULL;
UPDATE environment_cache_fills
  SET status = 'failed',
      error = coalesce(error, 'Stopped when Work changed how caches are filled'),
      finished_at = coalesce(finished_at, now())
  WHERE status = 'running';

DROP INDEX uq_environment_cache_fills_queued;
DROP INDEX idx_environment_cache_fills_due;

ALTER TABLE environment_cache_fills
  DROP COLUMN abandoned_generations,
  DROP COLUMN attempts,
  DROP COLUMN retry_at,
  DROP COLUMN claimed_until,
  DROP COLUMN queued_at,
  ALTER COLUMN worker_node_id SET NOT NULL,
  ALTER COLUMN status SET DEFAULT 'running',
  DROP CONSTRAINT environment_cache_fills_status_check,
  ADD CONSTRAINT environment_cache_fills_status_check
    CHECK (status IN ('running', 'succeeded', 'failed', 'evicted')),
  DROP CONSTRAINT environment_cache_fills_reason_check,
  -- The fill's own sandbox, from before its create is asked until it is
  -- destroyed, so a replica that stopped meanwhile leaves it for the next
  -- pass to remove. `sandbox_creation_started` is set before the create,
  -- so a create whose answer was lost is known to have been asked.
  ADD COLUMN sandbox_id text,
  ADD COLUMN sandbox_creation_started boolean NOT NULL DEFAULT false,
  -- A digest of what decides the bytes a fill writes (the cache's
  -- declaration, the image and the checkout at the revision it filled
  -- from): a copy whose digest differs from the live one is refreshed.
  ADD COLUMN declaration_digest text,
  -- When the bytes of the copy were filled: its fill's end, or for a copy
  -- restored from the store the end of the fill that saved the archive. A
  -- copy's age counts from here, never from a restore.
  ADD COLUMN filled_at timestamptz,
  -- When a sweep last tried to remove the sandboxes this row records, so
  -- rows whose machine cannot be reached do not hold the sweep back.
  ADD COLUMN swept_at timestamptz,
  -- The disk the fill holds on its machine while it runs (the cache's
  -- size): admission counts it beside the Allocations' own reservations
  -- while the row runs and the work it fills for holds its capacity.
  ADD COLUMN reserved_mb integer NOT NULL DEFAULT 0 CHECK (reserved_mb >= 0);

UPDATE environment_cache_fills SET filled_at = finished_at
  WHERE status = 'succeeded' AND restored_from IS NULL;

-- Why the copy was made: for a chat, a workflow run, or a machine being
-- prepared. Rows of the old queue keep the nearest meaning: a first use was
-- a chat's or a run's, a request prepared machines.
UPDATE environment_cache_fills SET reason = 'chat' WHERE reason = 'first-use';
UPDATE environment_cache_fills SET reason = 'prepare' WHERE reason = 'requested';
ALTER TABLE environment_cache_fills
  ADD CONSTRAINT environment_cache_fills_reason_check
    CHECK (reason IN ('chat', 'run', 'prepare'));

COMMENT ON COLUMN environment_cache_fills.allocation_id IS
  'The Allocation the fill ran under: the chat''s, the run''s or the machine preparation''s whose sandbox needed the copy';

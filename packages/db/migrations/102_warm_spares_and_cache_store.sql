-- Warm spares and a shared cache store (ADR 0360).

-- A spare: a machine for one project's own chats that the first chat key
-- placed on it takes. The transaction that places that chat narrows `serves`
-- to the key and clears this, under the worker node's row lock.
ALTER TABLE work_machines
    ADD COLUMN spare boolean DEFAULT false NOT NULL;

-- A machine prepared for an Environment: a sandbox of the Environment's
-- image was made there (so the image is built or pulled), and each cache the
-- Environment declares has a copy there. One row per project, Environment
-- and machine; asking again joins it or starts it again.
CREATE TABLE machine_preparations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_name text NOT NULL,
  worker_node_id text NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  -- The published revision it prepares from; null takes the published main
  -- when it starts, and is then set to it.
  commit_sha char(40),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  -- The caches that revision declares: it succeeds once each has a copy on
  -- the machine.
  caches jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- When a sandbox of the Environment's image was last made on the machine:
  -- its image is there since, and is kept in use by being made again.
  image_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz,
  -- The replica running its image step holds it until then.
  claimed_until timestamptz,
  allocation_id uuid,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  queued_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  CONSTRAINT uq_machine_preparations
    UNIQUE (project_id, environment_name, worker_node_id),
  CONSTRAINT chk_machine_preparations_caches
    CHECK (jsonb_typeof(caches) = 'array')
);

CREATE INDEX idx_machine_preparations_due
  ON machine_preparations(queued_at)
  WHERE status IN ('queued', 'running');
CREATE INDEX idx_machine_preparations_node
  ON machine_preparations(worker_node_id);

-- What a trusted fill saved in the host's cache store: one archive per
-- cache and published revision. Work keeps the digest of the bytes it
-- streamed into the store itself, so a restore is checked against Work's
-- own record, never the store's word.
CREATE TABLE environment_cache_archives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_name text NOT NULL,
  cache_name text NOT NULL,
  commit_sha char(40) NOT NULL,
  -- The fill whose generation it holds.
  fill_id uuid,
  status text NOT NULL DEFAULT 'saving'
    CHECK (status IN ('saving', 'saved')),
  -- sha256 of the archive's bytes, in hex, and their count.
  digest text,
  size_bytes bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  saved_at timestamptz,
  CONSTRAINT uq_environment_cache_archives
    UNIQUE (project_id, environment_name, cache_name, commit_sha)
);

-- One stream of an archive between a machine and the control plane: the
-- machine holds a token for it, any replica serves it, and the replica that
-- did records what passed through, for the fill's replica to read.
CREATE TABLE environment_cache_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  archive_id uuid NOT NULL
    REFERENCES environment_cache_archives(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('save', 'restore')),
  -- sha256 of the token the machine sends, in hex.
  token_hash text NOT NULL,
  -- When a stream began under the token: it opens one stream, once.
  claimed_at timestamptz,
  -- The most the stream may carry: a save's cache limit with an allowance
  -- for the archive's format, a restore's recorded size.
  max_bytes bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  -- What the control plane saw pass, once the stream ended.
  digest text,
  size_bytes bigint,
  completed_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A copy restored from the store names the archive it came from.
ALTER TABLE environment_cache_fills
    ADD COLUMN restored_from uuid;

-- A fill queued to prepare a machine for its Environment says so.
ALTER TABLE environment_cache_fills
    DROP CONSTRAINT environment_cache_fills_reason_check,
    ADD CONSTRAINT environment_cache_fills_reason_check
        CHECK (reason IN ('requested', 'first-use', 'prepare'));

-- A machine's worker connected and the host's `onConnected` has not heard
-- yet: the sequencer calls it, and again until it resolves.
ALTER TABLE work_machines
    ADD COLUMN connect_pending boolean DEFAULT false NOT NULL;

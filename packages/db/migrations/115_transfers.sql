-- Bulk bytes never travel the operations queue (ADR 0375). A save's pack, a
-- session's seed pack, an upload's files, a downloaded file and a cache's
-- archive each move on a one-time transfer URL, streamed through the request
-- itself. One table holds every transfer: cache archives' (ADR 0360, which
-- had a table of their own) and those of the operations queue.
CREATE TABLE IF NOT EXISTS transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- From the machine's side: an upload is its PUT, a download its GET.
  direction text NOT NULL CHECK (direction IN ('upload', 'download')),
  -- sha256 of the token the machine sends, in hex.
  token_hash text NOT NULL,
  -- The most the stream may carry.
  max_bytes bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  -- A cache archive's transfer: any process serves it, through the host's
  -- store.
  archive_id uuid REFERENCES environment_cache_archives(id) ON DELETE CASCADE,
  -- Otherwise the process whose operation waits on it: only it serves it,
  -- and another replica a machine reaches relays the request to it, at
  -- the address it gave.
  holder text,
  holder_url text,
  -- The one operation it serves, bound as that operation is queued, and the
  -- machine and lease it was sent to. It is claimed only while that
  -- operation runs under them.
  operation_id uuid,
  executor text,
  lease_token uuid,
  -- When a stream began under the token: it opens one stream, once.
  claimed_at timestamptz,
  -- What the control plane saw pass, once the stream ended.
  digest text,
  size_bytes bigint,
  completed_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((archive_id IS NULL) <> (holder IS NULL))
);

-- A database that took this migration before transfers were relayed.
ALTER TABLE transfers ADD COLUMN IF NOT EXISTS holder_url text;

CREATE INDEX IF NOT EXISTS transfers_expires_at ON transfers (expires_at);

-- Transfers in flight while the control plane upgraded belong to workers of
-- the release before: they could not finish anyway.
DROP TABLE IF EXISTS environment_cache_transfers;

-- Rows of the queue are control messages now, a few kilobytes each: what
-- was dead weight from large payloads goes at the next vacuum.

-- Members' runners connected before this release cannot take a transfer,
-- and a lease that survived the upgrade would hand them operations they
-- cannot read. Every runner registers again, and one of an earlier release
-- is refused there, told to update Work on that computer.
UPDATE client_runners SET lease_expires_at = now() WHERE lease_expires_at > now();

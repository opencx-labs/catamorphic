-- A sign-in is made by the image that uses it (ADR 0363).

-- A member began a sign-in on a machine of their own that was stopped: the
-- machine's plan reads this as waiting work for exactly that machine, so it
-- starts it. One per member and machine; the app begins the sign-in again
-- once the machine serves, which removes it. It is no reason for a machine
-- after `expires_at`.
CREATE TABLE sign_in_waits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- The managed machine's name (work_machines.name).
  machine text NOT NULL,
  member text NOT NULL,
  harness text NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_name text NOT NULL,
  waiting_since timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  CONSTRAINT uq_sign_in_waits UNIQUE (tenant_id, machine, member)
);

CREATE INDEX idx_sign_in_waits_expiry ON sign_in_waits(tenant_id, expires_at);

-- Which Environment and image each sign-in on a machine was begun with, for
-- display: one row per attempt, `signed_in_at` set once it completed and
-- the machine placed it. Turns in any Environment on that machine use the
-- same home; this only says how it was made.
CREATE TABLE machine_sign_ins (
  attempt uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- The machine's node id.
  node_id text NOT NULL,
  member text NOT NULL,
  harness text NOT NULL,
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  environment_name text NOT NULL,
  -- The image reference or Dockerfile path; null: the machine's own.
  image text,
  begun_at timestamp with time zone DEFAULT now() NOT NULL,
  signed_in_at timestamp with time zone
);

CREATE INDEX idx_machine_sign_ins_member
  ON machine_sign_ins(tenant_id, node_id, member, harness);

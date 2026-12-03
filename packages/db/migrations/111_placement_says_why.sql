-- Placement says why, and a machine that never connects is noticed
-- (ADR 0369).

-- Work waiting for a machine while the machines online and open to it
-- cannot run it: which machine was judged and what it lacks, in words, so
-- the wait's failure says why. Null for work no online machine was judged
-- against.
ALTER TABLE placement_waits
    ADD COLUMN unfit text;

ALTER TABLE work_machines
    -- When the machine's install first called the server with its
    -- enrollment code, before it installed anything: the machine has a
    -- route to the server. Null while nothing from it arrived.
    ADD COLUMN hello_at timestamp with time zone,
    -- When Work said, once, that the machine was created and its worker has
    -- not connected. Said again after a hello arrives later than this.
    ADD COLUMN unconnected_noted_at timestamp with time zone,
    -- Machines of this name, in a row before this one, that were destroyed
    -- after their worker never connected in time: read from what the last
    -- of them left behind (below), so a plan stops replacing.
    ADD COLUMN replaced_unconnected integer DEFAULT 0 NOT NULL;

-- What a machine leaves behind when it is destroyed after its worker never
-- connected in time: its name, and how many of that name in a row that
-- makes. A machine's row goes when its platform confirmed it gone, and the
-- plan names it again only in a later pass, so the count waits here. The
-- machine made next under the name takes it; one nobody made within a day
-- is forgotten.
CREATE TABLE work_machine_unconnected (
    tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name text NOT NULL,
    count integer NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (tenant_id, name)
);

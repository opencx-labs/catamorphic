-- A cache fill's base arrives by Git (ADR 0366). A checkout may name the
-- project itself at a commit of its published `main`, served from the
-- project's origin, as well as one commit of a session's copy (ADR 0353):
-- a fill belongs to no session.
ALTER TABLE workspace_checkouts ALTER COLUMN session_id DROP NOT NULL;

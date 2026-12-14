-- The base a chat's workspace stood on when a turn began (ADR 0374), beside
-- the checkpoint it began on: a rollback to the turn puts both back, so the
-- chat's ref and the base it stands on never disagree.
ALTER TABLE agent_turns
  ADD COLUMN workspace_before jsonb;

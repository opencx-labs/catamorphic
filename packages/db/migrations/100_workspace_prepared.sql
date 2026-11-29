-- Chats that share a workspace start together (ADR 0358).
--
-- workspace_prepared: what the Allocation's workspace was last prepared
-- with: its sandbox, the base it stands on, the setup that ran and what was
-- delivered into it (secrets, personal files), as fingerprints. A turn
-- whose own answer is the same starts without waiting behind others; one
-- that changes any of it clears this first, under the workspace's claim,
-- and writes it again once the change is whole. Null while the workspace is
-- being changed or its setup did not settle.
ALTER TABLE execution_allocations
  ADD COLUMN workspace_prepared jsonb;

-- workspace_joined_at: when this attempt's preparation found its workspace
-- prepared, or finished preparing it. From then on its turn counts as
-- working there, though it is still `preparing`: no setup that takes the
-- workspace's grants out starts beside it.
ALTER TABLE agent_turn_attempts
  ADD COLUMN workspace_joined_at timestamp with time zone;

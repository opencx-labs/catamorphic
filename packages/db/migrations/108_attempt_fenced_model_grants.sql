-- A restart is invisible to a running turn (ADR 0367).

-- Model authority is fenced by the attempt, never by who holds the turn: a
-- grant outlives a hand-back, a stop and a boot, and ends with its attempt.
-- The lease token it was issued under is no longer part of the fence, so a
-- grant no longer has to carry one. The column stays for this release: a
-- process of the previous release that is still running during a rolling
-- deploy reads and writes it, and would fail every model call without it.
-- A later release drops it.
ALTER TABLE connection_capability_grants
  DROP CONSTRAINT connection_grant_model_fence,
  ADD CONSTRAINT connection_grant_model_fence CHECK (
    (model_turn_id IS NULL AND model_attempt_id IS NULL
      AND model_lease_token IS NULL)
    OR (model_turn_id IS NOT NULL AND model_attempt_id IS NOT NULL
      AND agent_session_id IS NOT NULL)
  );

-- The committed agent files an attempt was prepared with: its definition's
-- text and persona, or null text where the project commits none for it.
-- Whoever holds the turn answers the attempt's tool calls from this, never
-- from the project's stored files. Null for an attempt of an agent that is
-- not a project's, and for one prepared before this column existed.
ALTER TABLE agent_turn_attempts
  ADD COLUMN agent_source jsonb;

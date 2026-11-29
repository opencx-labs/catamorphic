-- Why a turn or an attempt ended without completing (ADR 0357).
--
-- ending: { cause: "stopped", by, through?, sessionId? } for someone's
-- stop, written when it is asked and kept as the turn settles;
-- { cause: "host_stopped" }, { cause: "process_ended", exitCode?, signal? }
-- or { cause: "machine_lost" } for an end nobody asked for. Null for a turn
-- or attempt that completed, failed with its error alone, or never ran.
ALTER TABLE agent_turns
  ADD COLUMN ending jsonb,
  ADD CONSTRAINT agent_turns_ending_check
    CHECK (ending IS NULL OR jsonb_typeof(ending) = 'object');

ALTER TABLE agent_turn_attempts
  ADD COLUMN ending jsonb,
  ADD CONSTRAINT agent_turn_attempts_ending_check
    CHECK (ending IS NULL OR jsonb_typeof(ending) = 'object');

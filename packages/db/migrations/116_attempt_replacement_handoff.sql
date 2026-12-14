-- What a new thread in place of a lost one was handed (ADR 0379): written
-- once, when its harness first asks for the new thread's input, so an ask
-- answered again after a takeover, and the record made once the thread is
-- open, carry exactly what was sent. Null on every attempt that never lost
-- its thread.
ALTER TABLE agent_turn_attempts
  ADD COLUMN replacement_handoff jsonb;

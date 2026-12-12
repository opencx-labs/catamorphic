-- A waited event's wait ends (ADR 0381): its emitter stopped waiting, the
-- setup it ran for ended however it ended. Its runs never outlive it.
--
-- wait_ended_at: when the wait ended. The dispatcher starts no run for a
-- delivery of an event whose wait has ended, and cancels any run of one
-- that is still going: a delivery that kept failing and succeeded later,
-- or a run whose cancel failed.
-- wait_end_reason: why, in words a run's cancellation and a delivery's
-- record repeat.
ALTER TABLE project_events
  ADD COLUMN wait_ended_at timestamp with time zone,
  ADD COLUMN wait_end_reason text;

-- The runs of ended waits still to be stopped, found without scanning
-- every event.
CREATE INDEX idx_project_events_wait_ended
  ON project_events (wait_ended_at) WHERE wait_ended_at IS NOT NULL;

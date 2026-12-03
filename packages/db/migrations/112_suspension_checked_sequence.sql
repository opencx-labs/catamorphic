-- A suspension is a typed answer, checked again (ADR 0368).

-- An event that arrives for a suspended automation checks it again, once.
-- This is the sequence of the newest project event whose arrival already
-- had that check: the dispatcher asks again only for an undelivered event
-- with a higher one. Null: no arrival has checked it yet.
ALTER TABLE workflow_enablements
  ADD COLUMN suspension_checked_sequence bigint;

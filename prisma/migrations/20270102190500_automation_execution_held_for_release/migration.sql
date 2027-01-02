-- MOTIR-13914 — an automation rule whose `transition` action meets a card held for its
-- release records a HOLD, not a failure: the card waits to be run again, and no rule takes
-- it up. Like `held_by_mark`, it leaves the failure streak untouched and emails nobody.
ALTER TYPE "automation_execution_status" ADD VALUE IF NOT EXISTS 'held_for_release';

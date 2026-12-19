-- MOTIR-13020: a person's Discard of a failed planning session ends it as `discarded`, so the
-- overlay's end marker can say Discarded instead of Declined or Closed.
ALTER TYPE "plan_session_end_reason" ADD VALUE IF NOT EXISTS 'discarded';

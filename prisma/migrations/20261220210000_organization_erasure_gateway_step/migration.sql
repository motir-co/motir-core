-- MOTIR-13062: the erasure sweep gains a `gateway` step, after `ai` and before the tombstone, so
-- motir-gateway forgets a deleted organization's keys and per-call log identity. AFTER 'ai' keeps
-- the enum's sort order equal to the order the sweep runs the steps in.
ALTER TYPE "organization_erasure_step" ADD VALUE IF NOT EXISTS 'gateway' AFTER 'ai';

-- MOTIR-13487: a release Motir makes to put a commit of a directly built app online.
-- It is no merge, configuration change, typed ref, rollback or idle-policy change, and
-- recorded as one of those the Production panel would say the wrong thing.
--
-- ADDITIVE: one enum value, which nothing in this migration uses.

-- AlterEnum
ALTER TYPE "hosted_release_cause" ADD VALUE 'direct_build';

-- An idle tenant account's network is removed (MOTIR-13738): since when nothing has used
-- the account's network, and the short lease the sweep holds while it asks AWS to delete it.
-- Expand-only: two nullable columns, no default and no backfill. An account that is idle
-- when this ships starts its idle period at the first sweep.

-- AlterTable
ALTER TABLE "hosting_tenant_account" ADD COLUMN     "network_idle_since" TIMESTAMP(3),
ADD COLUMN     "network_removal_until" TIMESTAMP(3);

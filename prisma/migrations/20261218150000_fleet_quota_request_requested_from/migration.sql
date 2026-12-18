-- MOTIR-12967 — the granted quota an account held when a raise was filed for it.
--
-- A full fleet pool now raises its existing accounts' quota in steps. A step is
-- measured from what AWS actually granted, and a raise AWS closes without moving
-- the quota is told apart from a partial grant by comparing the applied quota with
-- `applied_value`, the quota read live when the raise closed: no increase means
-- no repeated request and one alert. Both NULL on a raise from before them.

ALTER TABLE "fleet_quota_request" ADD COLUMN "requested_from" INTEGER;
ALTER TABLE "fleet_quota_request" ADD COLUMN "applied_value" INTEGER;

ALTER TABLE "fleet_quota_request" ADD CONSTRAINT "fleet_quota_request_requested_from_positive_check"
  CHECK ("requested_from" IS NULL OR "requested_from" > 0);

-- MOTIR-12896 — an account's granted EC2 Spot vCPU quota (`L-34B43A08`).
--
-- CI runners ask for Spot first; two pool accounts sat at the default 32 vCPU
-- Spot quota and about a third of their launches fell back to On-Demand. Motir
-- read only the On-Demand quota (`vcpu_quota`). This stores the Spot one beside
-- it, read live by the growth pass; NULL until read. It is not an admission
-- limit (a refused Spot request launches On-Demand), so it is not in
-- `fleet_shard_limits_positive_check`'s company beyond its own positivity.

ALTER TABLE "fleet_shard" ADD COLUMN "vcpu_spot_quota" INTEGER;

ALTER TABLE "fleet_shard" ADD CONSTRAINT "fleet_shard_spot_quota_positive_check"
  CHECK ("vcpu_spot_quota" IS NULL OR "vcpu_spot_quota" > 0);

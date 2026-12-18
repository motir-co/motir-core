-- MOTIR-12967: the in-place raises a growth decision filed, for the admin growth history.
ALTER TABLE "fleet_growth_event" ADD COLUMN "raises" JSONB;

-- MOTIR-12589 — a webhook delivery's identity is its GUID AND the App installation
-- it was sent for.
--
-- Two GitHub Apps are installed on `motir-co` and both subscribe to `push`
-- (`motir-integration`, and `motir-studio` since MOTIR-12527). GitHub sends each App
-- its own copy of one push under the SAME `X-GitHub-Delivery` GUID, and the inbox
-- kept one row per GUID, so only the first copy to arrive was stored. When that was
-- `motir-studio`'s — whose installation on `motir-co` is not stored — the push was
-- answered `unknown_installation`, `motir-integration`'s copy was discarded as a
-- duplicate, and the merge to main never reached the code graph.
--
-- Additive for the build still serving while this applies: the new column has a
-- default, so its inserts land `''`, and the GUID still deduplicates its copies
-- among themselves under the new pair index (its `ON CONFLICT DO NOTHING` names no
-- target). Its by-GUID reads are plain WHERE clauses and need no unique index.
--
-- No backfill: a run enqueued by that build carries no installation and finds its
-- row by `''`, which is exactly what every existing row holds.
ALTER TABLE "github_webhook_delivery" ADD COLUMN "installation_id" TEXT NOT NULL DEFAULT '';

CREATE UNIQUE INDEX "github_webhook_delivery_delivery_id_installation_id_key"
  ON "github_webhook_delivery"("delivery_id", "installation_id");

DROP INDEX "github_webhook_delivery_delivery_id_key";

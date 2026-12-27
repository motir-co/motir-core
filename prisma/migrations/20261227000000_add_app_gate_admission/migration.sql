-- THE APP GATE'S CONSUMED ADMISSIONS (Story MOTIR-9817 · Subtask MOTIR-13611).
-- ADDITIVE and in ONE step: table + index + RLS.
--
-- app-access mints a signed admission that works ONCE, for one app host, for 60
-- seconds. The signature proves who minted it; only a record of the ids already
-- consumed makes it single-use, so the admission's id is inserted here when the
-- app's host sets the gate cookie, and a second insert of the same id is the
-- replay it refuses. A row is worthless once its admission has expired, so the
-- consume path deletes expired rows as it goes. The preview gate keeps its own
-- table (preview_gate_admission); the two never share an id.
--
-- RLS: system only. Nothing tenant-facing reads or writes it — the consume runs
-- under withSystemContext, because the request carries no Motir session (the
-- gate cookie is the only credential on the app's host).

-- CreateTable
CREATE TABLE "app_gate_admission" (
    "jti" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_gate_admission_pkey" PRIMARY KEY ("jti")
);

-- CreateIndex
CREATE INDEX "app_gate_admission_expires_at_idx" ON "app_gate_admission"("expires_at");

ALTER TABLE "app_gate_admission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app_gate_admission" FORCE ROW LEVEL SECURITY;

CREATE POLICY "app_gate_admission_system" ON "app_gate_admission"
  FOR ALL
  USING (current_setting('app.system_admin', true) = 'true')
  WITH CHECK (current_setting('app.system_admin', true) = 'true');

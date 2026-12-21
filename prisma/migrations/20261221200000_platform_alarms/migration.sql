-- Production alarms received and recorded by motir-core (MOTIR-13115): one row per
-- alarm EPISODE (a CloudWatch alarm that went to ALARM, or a provider-capacity
-- alert that was raised, from start to end) and one notification row per
-- (alarm, platform staff member). ADDITIVE: two new tables, nothing seeded.
-- Neither carries a `workspace_id`: an alarm belongs to the platform, and its
-- notification must show whichever workspace a staff member has open.

-- CreateTable
CREATE TABLE "platform_alarm" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "alarm_key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "last_reminded_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_alarm_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_alarm_notification" (
    "id" TEXT NOT NULL,
    "alarm_id" TEXT NOT NULL,
    "recipient_user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "notified_at" TIMESTAMP(3) NOT NULL,
    "read_at" TIMESTAMP(3),

    CONSTRAINT "platform_alarm_notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "platform_alarm_alarm_key_started_at_idx" ON "platform_alarm"("alarm_key", "started_at");

-- CreateIndex
CREATE INDEX "platform_alarm_started_at_idx" ON "platform_alarm"("started_at");

-- CreateIndex
CREATE UNIQUE INDEX "platform_alarm_notification_alarm_id_recipient_user_id_key" ON "platform_alarm_notification"("alarm_id", "recipient_user_id");

-- CreateIndex
CREATE INDEX "platform_alarm_notification_recipient_user_id_notified_at_idx" ON "platform_alarm_notification"("recipient_user_id", "notified_at");

-- AddForeignKey
ALTER TABLE "platform_alarm_notification" ADD CONSTRAINT "platform_alarm_notification_alarm_id_fkey" FOREIGN KEY ("alarm_id") REFERENCES "platform_alarm"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_alarm_notification" ADD CONSTRAINT "platform_alarm_notification_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ===========================================================================
-- THE INVARIANTS, held by the database. `platformAlarmService` applies the same
-- rules first.

-- At most ONE open episode per alarm: two deliveries of the same "started"
-- message race to this index, and exactly one inserts. A WHERE-filtered index,
-- which Prisma's schema DSL cannot express, so it lives only here (the
-- `notification_unread_idx` precedent).
CREATE UNIQUE INDEX "platform_alarm_one_open_per_key" ON "platform_alarm"("alarm_key")
  WHERE "ended_at" IS NULL;

ALTER TABLE "platform_alarm" ADD CONSTRAINT "platform_alarm_source_check"
  CHECK ("source" IN ('cloudwatch', 'capacity'));
ALTER TABLE "platform_alarm" ADD CONSTRAINT "platform_alarm_span_check"
  CHECK (length(btrim("alarm_key")) > 0 AND ("ended_at" IS NULL OR "ended_at" >= "started_at"));
ALTER TABLE "platform_alarm_notification" ADD CONSTRAINT "platform_alarm_notification_kind_check"
  CHECK ("kind" IN ('started', 'still_on', 'ended'));

-- ===========================================================================
-- Row-level security. Platform-only: both tables are written and read under
-- `app.system_admin` (`withSystemContext`) — the receiving door and the reminder
-- job write, and the staff read runs there after `requirePlatformStaff` has read
-- the caller's standing FRESH, so a person removed from staff loses the read on
-- their next request. Grants: the add_workspace_rls migration's ALTER DEFAULT
-- PRIVILEGES covers every new table.
ALTER TABLE "platform_alarm" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "platform_alarm" FORCE ROW LEVEL SECURITY;
CREATE POLICY "platform_alarm_system_admin" ON "platform_alarm"
  FOR ALL
  USING (coalesce(current_setting('app.system_admin', true), '') = 'true')
  WITH CHECK (coalesce(current_setting('app.system_admin', true), '') = 'true');

ALTER TABLE "platform_alarm_notification" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "platform_alarm_notification" FORCE ROW LEVEL SECURITY;
CREATE POLICY "platform_alarm_notification_system_admin" ON "platform_alarm_notification"
  FOR ALL
  USING (coalesce(current_setting('app.system_admin', true), '') = 'true')
  WITH CHECK (coalesce(current_setting('app.system_admin', true), '') = 'true');

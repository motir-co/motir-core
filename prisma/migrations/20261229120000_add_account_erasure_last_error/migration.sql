-- MOTIR-13739: an account erasure whose workspaces could not all be deleted
-- records why on its request, as an organization's does. A `completed` request
-- that carries one is retried until the workspaces are gone, however old it is.
--
-- Additive and nullable: existing requests have nothing outstanding recorded.
ALTER TABLE "account_deletion_request" ADD COLUMN "last_error" TEXT;

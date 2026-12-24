-- The two kinds of author registration the plan did not keep (MOTIR-13367): a change a
-- card the author waits on already owns (`already_owned`, naming its `owner`), and one
-- that card must add (`needs_from_blocker`, naming the `blocker`). Both columns are
-- nullable, like every other field only one kind carries.
ALTER TABLE "plan_author_registration" ADD COLUMN "owner" TEXT;
ALTER TABLE "plan_author_registration" ADD COLUMN "blocker" TEXT;

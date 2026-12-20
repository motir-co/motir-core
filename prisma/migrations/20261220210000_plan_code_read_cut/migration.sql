-- MOTIR-13063: a `read_file` read that the 24,000-character cap cut records THAT it was cut.
-- `lines` for such a read is now the lines the model was shown, counted after the cap, so the row
-- must say so: without the flag, 244 lines of a 506-line file read as "the session saw 244 lines
-- of the range it asked for" and cannot be told from a short file.
--
-- Nullable and without a default: every row written before this column, every uncut read and every
-- tool other than `read_file` reads `NULL` — "not said", never a guessed `false`. Additive and
-- metadata-only on Postgres (no rewrite, no backfill), so it is safe ahead of the code that writes it.
ALTER TABLE "plan_code_read" ADD COLUMN "cut" BOOLEAN;

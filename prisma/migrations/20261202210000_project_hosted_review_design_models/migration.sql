-- MOTIR-12498 — a project's review-agent and design-run model overrides, the layer
-- above the organisation's. NULL means "inherit the organisation's choice, else the
-- platform's".
ALTER TABLE "project" ADD COLUMN     "hosted_design_model" TEXT,
ADD COLUMN     "hosted_review_model" TEXT;

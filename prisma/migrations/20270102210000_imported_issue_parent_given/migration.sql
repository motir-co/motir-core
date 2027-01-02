-- `imported_issue.parent_before_id` becomes the parent the import itself last gave the
-- issue, kept after the parent is wired (MOTIR-13943). Until now it was only right
-- while a parent was owed, so every other row is filled in. Data only.
--
-- The import last wrote the issue no later than the end of its run (`import`) or the
-- moment its parent and links were recorded (`imported_issue`). The first change of
-- parent in the work item's history after that was made by a person, and its `from` is
-- the parent the import had given. With no such change, it is the parent the issue has
-- now. The same is taken when it cannot be told: the run was deleted or is under way.
UPDATE "imported_issue" ii
SET "parent_before_id" = CASE
  WHEN moved."diff" IS NULL THEN w."parentId"
  ELSE moved."diff" -> 'parentId' ->> 'from'
END
FROM "imported_issue" mine
JOIN "work_item" w ON w."id" = mine."work_item_id"
LEFT JOIN "import" run ON run."id" = mine."import_id" AND run."status" <> 'running'
LEFT JOIN LATERAL (
  SELECT r."diff"
  FROM "work_item_revision" r
  WHERE r."workItemId" = w."id"
    AND r."changedAt" > GREATEST(run."updated_at", mine."updated_at")
    AND run."id" IS NOT NULL
    AND r."diff" ? 'parentId'
  ORDER BY r."changedAt", r."id"
  LIMIT 1
) moved ON TRUE
WHERE mine."id" = ii."id"
  AND NOT (ii."edges_pending" AND NOT ii."parent_wired");

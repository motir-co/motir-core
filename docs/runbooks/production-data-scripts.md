# Running a data script against production

motir-core has twelve data scripts that change production rows, and one,
`report-run-credits`, that only reads them. Each is an explicit operator action,
idempotent and safe to re-run, and each defaults to a rehearsal where it has one:

| script                      | `pnpm` command (from a checkout)           | what it does                                                                                                                                                                                                                                                                                                                                                                                              | flags                                                                              |
| --------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `backfill-boards`           | `pnpm db:backfill:boards`                  | seeds the default board on every project that has none                                                                                                                                                                                                                                                                                                                                                    | none (no dry run: it only adds)                                                    |
| `backfill-ci-state`         | `pnpm db:backfill:ci-state`                | recomputes `WorkItem.ciState` on every card with pull requests                                                                                                                                                                                                                                                                                                                                            | `--dry-run`, `--workspace=<id>`                                                    |
| `backfill-fix-reason`       | `pnpm db:backfill:fix-reason`              | recomputes `WorkItem.fixReason` on every live card                                                                                                                                                                                                                                                                                                                                                        | `--dry-run`, `--workspace=<id>`                                                    |
| `backfill-author-finished`  | `pnpm db:backfill:author-finished`         | records `authorFinished` on the finished cards of every open plan (MOTIR-10491)                                                                                                                                                                                                                                                                                                                           | `--dry-run`, `--workspace=<id>`                                                    |
| `converge-unlanded-cards`   | `pnpm db:converge:unlanded-cards`          | puts cards the old merge rules stranded where the current rules put them                                                                                                                                                                                                                                                                                                                                  | `--dry-run`                                                                        |
| `backfill-run-discrepancy`  | `pnpm db:backfill:run-discrepancy`         | stores each run discrepancy record written before MOTIR-11361 as data, from its comment; reports the unreadable                                                                                                                                                                                                                                                                                           | `--dry-run`, `--workspace=<id>`                                                    |
| `backfill-aws-costs`        | `pnpm db:backfill:aws-costs`               | loads Motir's AWS cost history from Cost Explorer for the console's Costs page, a month at a time, back to the oldest month Cost Explorer holds (MOTIR-11712); each month is a billed read                                                                                                                                                                                                                | `--dry-run`, `--max-months=<n>`                                                    |
| `first-index-pass`          | `pnpm db:first-index-pass`                 | enqueues `system.code-graph-index` for every connected repository that is not archived, whatever the job ledger says, so each is handed to motir-codegraph (MOTIR-11885); prints each skipped repository with its reason                                                                                                                                                                                  | `--dry-run`, `--workspace=<id>`                                                    |
| `report-open-pull-requests` | `pnpm codegraph:report-open-pull-requests` | reports every connected GitHub repository's open same-repository pull requests to motir-codegraph as open through the code-graph forward, once after the forwarding deploys (MOTIR-12057); re-runnable, keeps no state                                                                                                                                                                                    | `--dry-run`, `--workspace=<id>`, `--repo=<owner/name>`                             |
| `report-run-credits`        | `pnpm credits:report-runs`                 | prints what build-directly runs cost, by hosting use case, run kind, segment and outcome, with a recommended starting cap for a first build and for a change and the rule behind each (MOTIR-13659); reads only and changes no limit                                                                                                                                                                      | `--json` (print the report as JSON)                                                |
| `retire-hosted-mirrors`     | `pnpm db:retire:hosted-mirrors`            | retires every Motir-hosted `github_repo` mirror no project holds from its organisation's connected set — out of Settings › Organisation › Git, the first-index pass and motir-ai's reconcile inventory — keeping the row for its pull requests (MOTIR-12192), and schedules the removal of each retired mirror's code graph after the 30-day window when none is scheduled yet (MOTIR-12962); re-runnable | `--dry-run`                                                                        |
| `repair-context-refs`       | `pnpm db:repair:context-refs`              | rewrites Context refs bullets stored with a second pair of backticks (a recorded code link shown as raw Markdown) to what the renderer writes now; no other part of a description changes (MOTIR-12921)                                                                                                                                                                                                   | `--dry-run`, `--workspace=<id>`                                                    |
| `dispose-dead-letters`      | `pnpm db:dispose:dead-letters`             | exports one job function's unreplayed dead letters and, only with `--delete`, deletes the rows that were exported (MOTIR-13759); see _Disposing of dead letters_ below                                                                                                                                                                                                                                    | `--function=<id>` (required), `--delete` with `--through=<time>` and `--count=<n>` |

Each `pnpm` command runs `scripts/data-script-main.ts <script>`. The same entry
ships in the core image as `/app/data/data-script.mjs` (MOTIR-10465).

## Where production is, and so where the script runs

| production database                           | route                                                    |
| --------------------------------------------- | -------------------------------------------------------- |
| **RDS** (`motir_core` on the `core` instance) | **inside a core worker task, over ECS Exec** — this page |

RDS admits only core's service security group, so no GitHub runner reaches it.
The repository secret `SEED_DATABASE_URL`, which once carried a production database
URL to `workflow_dispatch` data workflows, was deleted at the AWS cutover's go
(motir-infra `docs/core-cutover.md`, step 9; read back as gone on 2026-11-07),
and those workflows were removed (MOTIR-10573). This page is the only route.
**Never recreate that secret or point anything in GitHub at RDS.**

## How it runs inside AWS

The script runs as `node /app/data/data-script.mjs <script> [flags]` in a task of
`motir-core-worker`: the task `fleet-admin` and the operator deploy check already
run in (docs/hosting/aws-deploy-check.md). It serves no traffic, ECS Exec is
enabled on it, and its task definition injects the database login parts
(`MOTIR_DB_*`) and `NODE_EXTRA_CA_CERTS`.

- **It connects as core's application role**, the role the services use, with
  `sslmode=verify-full`. The entry composes `DATABASE_URL` from the parts exactly
  as the services do, before anything loads the database client. Every row it
  writes passes the same RLS policies a request's writes pass.
- **It runs the image the worker runs**, so the script and the schema are the
  release that is live. There is no `prisma migrate deploy` step to run first: the
  deploy that rolled the worker migrated.
- **Nothing it prints carries the URL or the password.** Every line passes through
  the same redactor as `fleet-admin`.
- **The last line is `data-script exit <code>`.** `aws ecs execute-command` does not
  hand the remote exit code back, so read that line. `0` is success; `1` is a
  failed card, an interrupted sweep, an unknown flag or a database it could not
  reach.

## The caller

Run the commands from **AWS CloudShell in the services account** (`944842271421`,
region `us-east-1`), signed in through the console. The caller needs, in that
account, `ecs:ListTasks` on the cluster `motir-core` and `ecs:ExecuteCommand` on
the cluster and its tasks, and the Session Manager plugin, which CloudShell does
not carry. Install it once per session:

```sh
sudo dnf install -y https://s3.amazonaws.com/session-manager-downloads/plugin/latest/linux_64bit/session-manager-plugin.rpm
```

## Run order

1. **Pick a worker task.**

   ```sh
   export TASK="$(aws ecs list-tasks --region us-east-1 --cluster motir-core \
     --service-name motir-core-worker --desired-status RUNNING \
     --query 'taskArns[0]' --output text)"
   data() {
     aws ecs execute-command --region us-east-1 --cluster motir-core --task "$TASK" \
       --container worker --interactive \
       --command "node /app/data/data-script.mjs $*"
   }
   ```

2. **Rehearse.** Every script that changes rows takes `--dry-run`, which reads and
   prints and writes nothing, except `backfill-boards`, which has no rehearsal, and
   `dispose-dead-letters`, which writes nothing until it is given `--delete`:

   ```sh
   data backfill-ci-state --dry-run
   ```

   - **Expected:** a `done — …` summary with the counts, then
     `data-script exit 0` as the last line.
   - **Read the counts before applying.** A hundred `failing → passing` is a repair;
     a hundred `passing → failing` is a reason to stop.

3. **Apply** — the same command without `--dry-run`:

   ```sh
   data backfill-ci-state
   ```

   - **Expected:** the same summary with `changed` in place of `would change`, and
     `data-script exit 0`.

`data` with no script, or an unknown one, prints the list of scripts and
`data-script exit 1`.

## Disposing of dead letters

`dispose-dead-letters` is the export-and-delete half of _Disposing of a standing
dead letter_ in `docs/jobs.md`, which says when a row should be replayed instead.
It takes one job function at a time, named as the filed bug names it.

1. **Export.** Nothing is written:

   ```sh
   data dispose-dead-letters --function=system.daily-health-check | tee dead-letters.txt
   ```

   - **Expected:** one JSON object per row, newest failure first, with its
     `failure`, event, `firstFailedAt` and `lastFailedAt`; then the count, the
     delete command for those rows, and `data-script exit 0`.
   - **`[withheld]` and `[redacted]`** stand where a payload or an error could
     carry a credential or a one-time link.
   - A function with no unreplayed row answers so, and lists the functions that
     have some.
   - Keep `dead-letters.txt` (CloudShell › Actions › Download file). It is the only
     record of the failures once the rows are gone.

2. **Delete** the rows you read, with the `--through` and `--count` the export
   printed:

   ```sh
   data dispose-dead-letters --function=system.daily-health-check --delete --through=2026-12-02T07:00:00.000Z --count=2
   ```

   - **Expected:** `deleted 2 of 2 exported dead letter(s) of …` and
     `data-script exit 0`. Fewer than you exported means the others were replayed
     or deleted since.
   - **`deleted nothing: …` and `data-script exit 1`** means a row you have not read
     stands under that time. Export again and use the new figures.

Once a function has no unreplayed row, `system.dlq-standing-depth-sweep` re-arms it
on its next run, and the bug it filed can be closed.

## What to know before a long sweep

- **A deploy can end the run.** A rolling deploy replaces the worker task, which
  stops the session. The CI-state and fix-reason sweeps stop between cards, and
  the author-finished sweep between plans, on `SIGTERM` and print a partial
  report, and every script resumes cheaply on a re-run, because a card that is
  already right is a no-op. Re-pick the task
  (step 1) and run it again.
- **It shares the worker's CPU and memory.** The sweeps take one card per
  transaction, so they are light, but run a long one outside a busy hour.
- **CloudTrail records the command line.** Flags are not secret (a workspace id at
  most), so this is fine. Never put a credential in one.

## Adding a script

A new production data script exports `main(argv): Promise<number>` and gets an
entry in `DATA_SCRIPTS` (`scripts/data-script-main.ts`). That entry is what ships
it in the image and what its `pnpm` command runs. Read any workspace-scoped table
under the context helper its policy admits (`withSystemContext` for a
cross-workspace sweep, then the workspace's own context): the application role
sees no row of an unbound read.

# AWS deploy check fixture app

The app the operator deploy check (`pnpm hosting:deploy-check --target aws`,
MOTIR-10011) deploys to a staging tenant account. It exists because the Fly
check's `traefik/whoami` image cannot read a database.

- `GET /health` answers `200` with `{ ok, release }`.
- `GET /row` creates a one-row `deploy_check` table in `DATABASE_URL` the first
  time (`CREATE TABLE IF NOT EXISTS`, then one insert that a repeat leaves alone)
  and answers `{ release, row }`. A database that is still waking answers `503`,
  which the check's `page` step retries.

On a **function** release the database URL is not in the environment: the
release names its secrets by ARN (`MOTIR_DATABASE_SECRET_ARN`,
`MOTIR_ENVIRONMENT_SECRET_ARN` at `MOTIR_ENVIRONMENT_SECRET_VERSION`), and the
image's `ENTRYPOINT` (`entrypoint.mjs`, over `environment.mjs`) loads them before
`node server.mjs` starts. A **container** release injects `DATABASE_URL` itself,
so the entrypoint adds nothing. The image ships Amazon's RDS CA bundle and points
`NODE_EXTRA_CA_CERTS` at it, because the URL's `sslmode=require` is verified as
`verify-full` and RDS certificates do not chain to a CA Node trusts
(MOTIR-12561, `tests/hosting/awsFixtureEntrypoint.test.ts`).

`release` is baked in at build time with `--build-arg RELEASE=1|2`, so release 1
and release 2 are different image digests. The image copies in the AWS Lambda
Web Adapter, so the same image runs as a Lambda container image (the `function`
shape) and as an ECS Fargate task (the `container` shape). The adapter image is
pinned by tag in the `LAMBDA_WEB_ADAPTER` build argument; pass a digest there to
pin it harder.

The check's `push` step builds it for `linux/amd64` (both shapes run x86_64) with
`--provenance=false` (Lambda refuses an image index with attestations), tags it
`<registry>/mh/<repository id>/production:release-1` and `:release-2`, and pushes
both under the operator's own AWS profile. Run inside AWS (MOTIR-10301), the same
build and push happen in CloudShell in the tenant account, to the tags the check's
`app` step prints. See `docs/hosting/aws-deploy-check.md`.

`../motir.hosting.aws.json` is its hosting manifest.

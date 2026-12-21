# Extension points

This starter is meant to be extended many times without touching its core: by a
generator on its first run or on any later change run, and by a developer or
coding agent. This file is the one list they all read. It says where domain
code goes, what is off limits, and how a change to the domain models ships.

Paths below are plain, one per line, in fenced blocks, so a rule pack can parse
them.

## Allowed

Domain code goes in these paths and nowhere else.

```text
prisma/schema/domain.prisma
prisma/migrations/**
app/(authed)/(domain)/**
app/api/domain/**
features/**
messages/en.json
messages/zh.json
```

- `prisma/schema/domain.prisma`: domain models and enums. Relate a model to
  `User` with a plain `userId String` column plus `@@index([userId])`, and
  filter every query by the session's user id. Do not declare `@relation` to
  `User`: Prisma needs the opposite field on `User` in `base.prisma`, which is
  off limits, and a schema cannot extend a model from another file.
- `prisma/migrations/**`: NEW migrations only (see _Changing domain models_).
- `app/(authed)/(domain)/**`: domain screens. They sit inside the `(authed)`
  gate. A domain screen renders inside the app shell only when the app has more
  than one destination; an app with one destination has no shell and the screen
  renders directly on the page.
- `app/api/domain/**`: domain API routes, as `app/api/domain/<name>/route.ts`.
- `features/**`: `features/<feature-name>/{actions.ts,queries.ts,components/}`,
  one folder per feature.
- `messages/en.json`, `messages/zh.json`: add keys namespaced `domain.*` only.
  Never change an existing key.

## Off limits

Do not edit these. They are the sign-in system, billing and the design system.

```text
lib/auth/**
app/(auth)/**
proxy.ts
prisma/schema/base.prisma
prisma/schema/billing.prisma
lib/billing/**
app/api/billing/**
app/(authed)/billing/**
components/ui/**
@motir/design-system
```

- Auth: `lib/auth/**`, `app/(auth)/**`, `proxy.ts` and
  `prisma/schema/base.prisma` (the generator, the datasource and the Better-Auth
  models). `base.prisma` also carries a header saying so.
- Billing: `lib/billing/**`, `app/api/billing/**`, `app/(authed)/billing/**` and
  `prisma/schema/billing.prisma` are the Stripe billing integration. It is off
  unless `BILLING_ENABLED=true`.
- Design system: `components/ui/**` and the `@motir/design-system` package.
  Import from them; never copy or patch them.

## Changing domain models

Every change to `prisma/schema/domain.prisma` ships as a **new** migration,
generated with:

```sh
pnpm prisma migrate dev --name <change>
```

- Never run `prisma migrate reset`.
- Never run `prisma db push`.
- Never edit a migration that already exists in `prisma/migrations/`.

A kept internal tool holds real data across change runs, so a change must be
applied on top of the data, not instead of it. A destructive change (a dropped
column or table) says so in the migration's name, for example
`drop_note_legacy_body`.

## Conventions

- Strings go through `next-intl` (`messages/*.json`), never hard-coded.
- UI is built from `@motir/design-system` (re-exported by `@/components/ui`).
- Database access goes through `lib/db.ts`.

> **pack: `domain-schema.md`** · **Routed by:** `always`

This pack addresses the writer of the idea's entities and covers one subject: domain models, enums and the migrations that ship them.

1. Write domain models and enums only in the domain schema file the copy's `EXTENSION_POINTS.md` names for them. Never declare a model in any other schema file.
2. Follow the model conventions the copy's contract states, including how a model relates to the signed-in person and how every query is scoped to that person. Do not restate those conventions from memory; read them.
3. Ship every change to the domain models as a NEW Prisma migration, created in the migrations location the contract allows. A migration is added on top of the existing ones.
4. Never reset the database, never push the schema to the database in place of a migration, and never edit a migration that already exists. Earlier migrations are history.
5. Name a migration for what it does. A destructive change, such as dropping a column or a table, says so in the migration's name.
6. Keep entities plain: one model per thing the person names in their idea, with fields they would recognise, and relations only where the idea needs them.
7. Never touch the copy's base or billing schema files, whatever the entity needs. Keep the domain self-contained in its own file.

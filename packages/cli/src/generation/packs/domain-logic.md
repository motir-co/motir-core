> **pack: `domain-logic.md`** · **Routed by:** `always`

This pack addresses the writer of the idea's domain logic and covers one subject: actions, queries and domain API routes.

1. Write domain logic only in the locations the copy's `EXTENSION_POINTS.md` allows for features and for domain API routes. Keep one folder per feature, holding that feature's actions, queries and components together.
2. Reach the database only through the starter's database module at `lib/db.ts`. Never construct a second database client, never open a connection of your own, and never read connection settings directly.
3. Scope every query and every write to the signed-in person, using the session the starter already provides. Never return or change another person's rows, and never trust an identifier sent from the browser as the owner.
4. Validate every input at the boundary where it enters an action or a route, and answer a refusal in terms the person can act on.
5. Keep the structure plain: small functions with one job, named for what the person's idea calls the thing, no framework of your own and no abstraction layer added for later.
6. Never change authentication, billing or any area the contract lists as off limits. Read the signed-in person through what the starter exports and stop there.
7. Do not add a dependency unless the idea cannot be built without it; the starter's own dependencies cover a domain app.

> **pack: `use-case-internal-tool.md`** · **Routed by:** `hostingUseCase = internal_tool`

This pack addresses the writer of an app whose derived hosting use case is `internal_tool` and covers one subject: what the result is for and how that shapes the code.

1. The result is an app the team keeps and keeps changing. Write it so a person who did not write it can open a file, understand it and change it later.
2. Favour plain, editable structure: one obvious place for each thing, short files, names taken from the team's own words, and straight-line logic over clever reuse.
3. Prefer a simple list, form and detail view for each entity over elaborate interaction. The team needs to see and edit its records, quickly.
4. Keep data in the domain models, never in constants inside screens, so changing a record never means changing code.
5. Leave obvious seams for the next change: each entity's reads and writes live together, and each screen asks for exactly what it shows.
6. Do not optimise for scale, polish or marketing. Internal users forgive plain screens and do not forgive a confusing one.

> **pack: `use-case-mvp.md`** · **Routed by:** `hostingUseCase = mvp`

This pack addresses the writer of an app whose derived hosting use case is `mvp` and covers one subject: what the result is for and how that shapes the code.

1. The result is a first version of a product, built to show or test with real people. It may later move to the plan path, so it must be understandable by the people who will plan on top of it.
2. Take the shortest working path to the demonstrable feature: choose the one journey the idea is about and make it work end to end before anything beside it.
3. Cut every entity, screen and field the demonstrable journey does not need. Add nothing for a later version that the idea did not ask for.
4. Make the first screen a person sees show the product's point at once, using the idea's own words and the design system's components, so the result can be shown without explanation.
5. Keep the structure honest and small so that planning on top of it later starts from code that is readable, not from code that has to be rewritten.
6. Hold the extension-point contract exactly as for any other app: a shorter path never justifies a write outside the allowed paths.

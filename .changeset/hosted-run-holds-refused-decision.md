---
'@motir/cli': patch
---

A hosted story run now holds a card that waits on a cancelled agent decision outside the story, as a local run does (MOTIR-13711). The run's credential may not read a card outside the run, so the CLI could not tell that the blocker was a decision and started the waiting card. Each dependency row now carries the blocker's `type` and `executor` beside its status, and the CLI settles a refused read from the rows of the story it is running.

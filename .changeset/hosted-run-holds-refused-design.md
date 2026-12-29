---
'@motir/cli': patch
---

A hosted story run now holds a card that waits on an unapproved design outside the story (MOTIR-13700). The run's credential may not read a card outside the run, so the CLI printed `Could not read <key> to check whether it is an unapproved decision or design` and started the waiting card anyway. It now settles a refused read from the design verdicts of the run's own card, which it may read: a design with no approved result holds what waits on it, as it does in a local run, and a finished blocker with nothing to approve no longer prints that line.

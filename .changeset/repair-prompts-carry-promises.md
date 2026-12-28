---
'@motir/cli': minor
---

A repair now knows what the card promised (MOTIR-13640). The prompts `motir fix`, a hosted repair and the fixing loop after a run send to the agent (for a failing check, a review sent back, an acceptance re-run and a merge with the base) each show the card's outcome, its acceptance criteria and its Deliverables, and for a story those of every card under it. They say what the repair must keep, that it may leave the card's Approach, and that it stops and reports when a check can only pass by changing something the card promised. A card without a Deliverables section still gets a correct prompt, and a card that could not be read is named in it.

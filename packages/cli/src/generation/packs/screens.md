> **pack: `screens.md`** · **Routed by:** `always`

This pack addresses the writer of the idea's screens and covers one subject: domain screens on the Motir design system.

1. Write domain screens only in the screen location the copy's `EXTENSION_POINTS.md` allows, and build every one from the Motir design system the starter re-exports. Never copy, patch or restyle a design-system component, and never hand-write a look the system already provides.
2. Count the app's destinations before you write the first screen: a destination is a distinct place the person can go to, named by its screens. The count decides the framing and is recorded with the design.
3. When the app has more than one destination, render each domain screen inside the design-system app shell, so the person can move between destinations from its navigation.
4. When the app has exactly one destination, render its screen directly on the page with no shell around it. Do not add a navigation for a single place.
5. Every string a person reads goes through the starter's message catalogues. Add new keys under the domain namespace the copy's contract names, in every catalogue the contract allows, and never change an existing key.
6. Never hard-code visible text, a colour, a spacing value or a font in a screen. Use the design system's tokens and components.
7. Give every screen its loading, empty and error states, written in the person's own vocabulary from the idea.
8. A screen reads and changes data only through the domain logic the same run writes; it never reaches the database or a model itself.

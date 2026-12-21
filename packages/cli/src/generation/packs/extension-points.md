> **pack: `extension-points.md`** · **Routed by:** `always`

This pack addresses the writer of a generation run and covers one subject: the extension-point contract, the only authority on where generated code may go.

1. Read `EXTENSION_POINTS.md` at run time, from the starter copy you are writing into, before you plan or write a single file. The copy owns the contract; no pack, prompt or earlier run restates it, so a path you remember is not a path you may use.
2. Treat the contract's allowed block as the closed list of paths you may write. A path that matches no entry of that block is not writable, however natural it looks for the feature.
3. Treat the contract's off-limits block as never edited. If an entry is both under an allowed tree and in the off-limits block, the off-limits block wins.
4. Read the notes the contract gives beside each block: they say how a given kind of file is written and what each location is for. Follow them as written.
5. Propose every file you intend to create or change up front, and write nothing the path guard has not passed. A write outside the allowed paths is refused by the guard and the run fails; it is never silently dropped, redirected or worked around.
6. Never edit the contract file itself, and never widen what it allows in order to make a change fit. A feature that cannot be built inside the allowed paths is reported as not buildable, not forced.
7. Each run reads its own copy's contract. Do not carry a path list from one copy to another, and do not assume two copies agree.

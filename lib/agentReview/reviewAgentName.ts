// THE AGENT A REVIEW RUNS IN, by the name every surface prints (MOTIR-13771).
//
//   · `instance` — one of a person's My agents: the agent's own name (MOTIR-11948);
//   · `local`    — the agent a person ran the `motir review` skill in: the harness it named
//                  itself by when it opened the run (`Claude Code`);
//   · `hosted`   — Motir's agent, which every surface names in its own words: null.
//
// A leaf with no imports, so a repository and a mapper share the one rule.

export function reviewAgentNameOf(run: {
  origin: 'local' | 'hosted' | 'instance';
  agent: string | null;
  agentInstance: { name: string } | null;
}): string | null {
  if (run.origin === 'local') return run.agent;
  return run.agentInstance?.name ?? null;
}

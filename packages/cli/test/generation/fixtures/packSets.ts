// Small pack sets standing in for what `loadGenerationRules` returns per derived
// use case (MOTIR-13152), so the prompt difference is exercised without the
// real packs.

import type { LoadedRulePack } from '../../../src/generation/rulePackLoader.js';

const shared: LoadedRulePack[] = [
  {
    id: 'extension-points',
    route: { kind: 'shared' },
    text: '> **pack: `extension-points.md`** · **Routed by:** `always`\n\nRead the copy contract first.\n',
  },
  {
    id: 'screens',
    route: { kind: 'shared' },
    text: '> **pack: `screens.md`** · **Routed by:** `always`\n\nOne shell for many destinations.\n',
  },
];

export const internalToolPacks: LoadedRulePack[] = [
  ...shared,
  {
    id: 'use-case-internal-tool',
    route: { kind: 'use_case', hostingUseCase: 'internal_tool' },
    text: '> **pack: `use-case-internal-tool.md`** · **Routed by:** `hostingUseCase = internal_tool`\n\nKeep it plain and editable.\n',
  },
];

export const mvpPacks: LoadedRulePack[] = [
  ...shared,
  {
    id: 'use-case-mvp',
    route: { kind: 'use_case', hostingUseCase: 'mvp' },
    text: '> **pack: `use-case-mvp.md`** · **Routed by:** `hostingUseCase = mvp`\n\nShortest path to the demonstrable feature.\n',
  },
];

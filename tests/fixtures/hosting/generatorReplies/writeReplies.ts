// The model's code reply for the worked idea (MOTIR-13153), built from the plan
// so ids and page paths always agree with what the renderer derives.

import type { DomainPlan } from '../../../../packages/cli/src/generation/domainPlan.js';
import { screenPagePath } from '../../../../packages/cli/src/generation/write/domainPlanFiles.js';

export interface ReplyShape {
  files: { path: string; content: string }[];
  actions: { id: string; files: string[] }[];
  messages: { en: Record<string, string>; zh: Record<string, string> };
}

export function validCodeReply(plan: DomainPlan): ReplyShape {
  const files = plan.screens.map((screen) => ({
    path: screenPagePath(screen),
    content: `export default function Page() { return '${screen.name}'; }\n`,
  }));
  files.push(
    { path: 'features/loans/actions.ts', content: "export const lend = () => 'lend';\n" },
    {
      path: 'features/loans/reminder.ts',
      content:
        "import { CHAT_COMPLETIONS_PATH } from '@/lib/llm/client';\nexport const draft = CHAT_COMPLETIONS_PATH;\n",
    },
  );
  return {
    files,
    actions: plan.actions.map((action) => ({
      id: action.id,
      files: [action.kind === 'ai' ? 'features/loans/reminder.ts' : 'features/loans/actions.ts'],
    })),
    messages: {
      en: { 'domain.loans.title': 'Loans', 'domain.equipment.title': 'Equipment' },
      zh: { 'domain.loans.title': '借出', 'domain.equipment.title': '设备' },
    },
  };
}

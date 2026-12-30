import type { Page, Response } from '@playwright/test';
import { expect } from '@playwright/test';
import { withPlanningOverlay } from '@/lib/planning/launcher';

// HOW A SPEC STARTS PLANNING FROM A CARD (Bug MOTIR-13780).
//
// A card's Plan / Re-plan button opens a box whose Start, with nothing typed, plans at
// once. Text typed there is ASKED: it is answered, or offered to confirm, and plans
// nothing by itself (`regression-plan-offer.spec.ts` walks that). So a spec that only
// needs a run going presses Start, and a spec about a conversation whose own words must
// reach the planner opens the card's conversation without the box.

const isCardPlanSubmit = (r: Response) =>
  /\/api\/work-items\/[^/]+\/ai\/plan$/.test(new URL(r.url()).pathname) &&
  r.request().method() === 'POST';

/** Press the box's bare Start. The plan door's 200 is "the session holds this turn and
 *  its run was submitted"; answers that response. */
export async function startFromCard(page: Page): Promise<Response> {
  const submitted = page.waitForResponse(isCardPlanSubmit);
  await page
    .getByRole('complementary', { name: 'Motir AI' })
    .getByTestId('plan-start-confirm')
    .click();
  const res = await submitted;
  expect(res.status(), await res.text()).toBe(200);
  return res;
}

/** The card's own conversation, opened without the start box: the address an older
 *  `/planning?item=` link forwards to. Typed text goes straight to the planner there. */
export function cardConversation(key: string): string {
  return withPlanningOverlay(`/items/${key}`, { kind: 'work-item', itemKey: key });
}

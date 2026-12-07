// E2E: the Motir logo on sign-in and sign-up is not a link for a person from
// Motir Gateway (Story MOTIR-12632 · Subtask MOTIR-12647).
//
// Pressing the linked logo would take that person to Motir's front page and on
// to a plain sign-in, with the gateway's request gone, so they would end up in
// the tracker. The pages draw an unlinked logo and the frame hides its own with
// a CSS rule, which a component test cannot see applied — hence this spec. It
// only opens pages with a gateway request as their `next`: nothing has to
// listen on the gateway's origin.

import { expect, test, type Page } from '@playwright/test';
import { gatewayAuthorizeNext } from './_helpers/gateway-site-const';

const NEXT = gatewayAuthorizeNext('logo-state');

function withNext(path: string, next: string): string {
  return `${path}?${new URLSearchParams({ next }).toString()}`;
}

/** Every visible control a person can press or Tab to that leads to Motir's
 *  front page. */
async function linksToFrontPage(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const front = `${window.location.origin}/`;
    return Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
      .filter((a) => a.getClientRects().length > 0 && a.tabIndex >= 0)
      .filter((a) => a.href === front)
      .map((a) => a.outerHTML.slice(0, 120));
  });
}

/**
 * A logo's box inside the card. The card is centred on the page, and the
 * gateway's card is a different height, so the page position would differ for
 * reasons that are not the logo's.
 */
async function boxInCard(page: Page, selector: string) {
  const card = await page.locator('#auth-card').boundingBox();
  const logo = await page.locator(`#auth-card ${selector}`).boundingBox();
  expect(card, selector).not.toBeNull();
  expect(logo, selector).not.toBeNull();
  return {
    x: logo!.x - card!.x,
    y: logo!.y - card!.y,
    width: logo!.width,
    height: logo!.height,
  };
}

async function expectUnlinkedLogo(page: Page) {
  const card = page.locator('#auth-card');
  await expect(card.locator('[data-auth-unlinked-logo]')).toBeVisible();
  await expect(card.locator('[data-brand-lockup]')).toBeHidden();
  // Shown once: the linked one is hidden, not drawn twice.
  await expect(card.locator('[data-auth-unlinked-logo], [data-brand-lockup]:visible')).toHaveCount(
    1,
  );
  expect(await linksToFrontPage(page)).toEqual([]);
}

async function expectLinkedLogo(page: Page) {
  const card = page.locator('#auth-card');
  await expect(card.locator('[data-brand-lockup]')).toBeVisible();
  await expect(card.locator('[data-brand-lockup]')).toHaveAttribute('href', '/');
  await expect(card.locator('[data-auth-unlinked-logo]')).toHaveCount(0);
}

test.describe('the logo for a person from the gateway (MOTIR-12647)', () => {
  test.beforeEach(async ({ page }) => {
    await page.context().clearCookies();
  });

  test('sign-in: unlinked on both steps', async ({ page }) => {
    await page.goto(withNext('/sign-in', NEXT));
    await expectUnlinkedLogo(page);

    await page.getByRole('main').getByPlaceholder('Email address').fill('ada@example.com');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('main').getByPlaceholder('Password')).toBeVisible();
    await expectUnlinkedLogo(page);
  });

  test('sign-up: unlinked on both steps', async ({ page }) => {
    await page.goto(withNext('/sign-up', NEXT));
    await expectUnlinkedLogo(page);

    await page.getByRole('main').getByPlaceholder('Email address').fill('ada@example.com');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('main').getByPlaceholder('Create a password')).toBeVisible();
    await expectUnlinkedLogo(page);
  });

  test('the server sends the unlinked logo, so the linked one never shows first', async ({
    request,
  }) => {
    for (const path of ['/sign-in', '/sign-up']) {
      const html = await (await request.get(withNext(path, NEXT))).text();
      expect(html, path).toContain('data-auth-unlinked-logo');
    }
  });

  for (const width of [1280, 375]) {
    test(`same size and place as the linked logo at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      for (const path of ['/sign-in', '/sign-up']) {
        await page.goto(path);
        const linked = await boxInCard(page, '[data-brand-lockup]');
        await page.goto(withNext(path, NEXT));
        const unlinked = await boxInCard(page, '[data-auth-unlinked-logo]');
        for (const side of ['x', 'y', 'width', 'height'] as const) {
          expect(Math.abs(unlinked[side] - linked[side]), `${path} ${side}`).toBeLessThanOrEqual(1);
        }
        // No sideways scrolling at phone width.
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
      }
    });
  }

  test('every other arrival keeps the linked logo', async ({ page }) => {
    const arrivals = [
      '/sign-in',
      '/sign-up',
      '/reset-password',
      // An MCP client's authorize request: "Connecting an app", linked logo.
      withNext('/sign-in', gatewayAuthorizeNext('mcp', { client_id: 'some-mcp-client' })),
      // The gateway's request with a changed redirect: no way back can be built,
      // so today's look.
      withNext(
        '/sign-in',
        gatewayAuthorizeNext('changed', {
          redirect_uri: 'https://elsewhere.example/auth/motir/callback',
        }),
      ),
      withNext(
        '/sign-up',
        gatewayAuthorizeNext('changed', {
          redirect_uri: 'https://elsewhere.example/auth/motir/callback',
        }),
      ),
      // And a password reset started from the gateway: the design leaves those
      // pages as they are.
      withNext('/reset-password', NEXT),
    ];
    for (const arrival of arrivals) {
      await page.goto(arrival);
      await expectLinkedLogo(page);
    }
  });
});

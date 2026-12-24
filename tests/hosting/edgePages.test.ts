import { describe, expect, it } from 'vitest';
import type { EdgeOutcome } from '../../packages/hosting-edge/src/contract';
import {
  addressOf,
  keptFor,
  pageFor as pageForAt,
  pageHeaders,
} from '../../packages/hosting-edge/src/pages';

// THE EDGE PAGES (MOTIR-10127), rendered to `design/edge-pages/design-notes.md`
// (MOTIR-10124): total over the outcomes that answer a page, each with its own
// status and the shared response headers, the names escaped, and none of Motir's
// chrome.

type PageOutcome = Exclude<EdgeOutcome, { kind: 'forward' }>;

const BASE_URL = 'https://app.motir.co';
const pageFor = (outcome: PageOutcome) => pageForAt(outcome, BASE_URL);

/** Every page-answering outcome, one per variant. */
const OUTCOMES: Record<string, PageOutcome> = {
  noApplication: { kind: 'no-application', name: 'Acme' },
  membersWithAddress: { kind: 'members-only', name: 'Acme', opensAt: 'shop--acme.motir.site' },
  membersWithoutAddress: { kind: 'members-only', name: 'Acme', opensAt: null },
  expired: { kind: 'expired-application', name: 'Acme', keptForHours: 720 },
  unavailable: { kind: 'unavailable', name: 'Acme' },
  notFound: { kind: 'not-found' },
};

const count = (body: string, re: RegExp) => (body.match(re) ?? []).length;

describe('outcome → page', () => {
  it.each([
    ['noApplication', 200, 'Nothing is published here yet'],
    ['membersWithAddress', 200, 'This site is for members only'],
    ['membersWithoutAddress', 200, 'This site is for members only'],
    ['expired', 410, 'This app has expired'],
    ['unavailable', 503, 'This site can’t be reached right now'],
    ['notFound', 404, 'There’s no site here'],
  ])('%s answers %i with its heading', (key, status, heading) => {
    const page = pageFor(OUTCOMES[key]!);
    expect(page.status).toBe(status);
    expect(page.body).toContain(`<h1>${heading}</h1>`);
  });

  it('the members-only page has two sentences, chosen by opensAt', () => {
    const withAddress = pageFor(OUTCOMES.membersWithAddress!).body;
    expect(withAddress).toContain(
      'Acme opens this site to its members at <a href="https://shop--acme.motir.site/">shop--acme.motir.site</a>.',
    );
    const without = pageFor(OUTCOMES.membersWithoutAddress!).body;
    expect(without).toContain('Acme has made this site available to its members only.');
    expect(without).not.toContain('<a ');
  });

  it('the Not-found page names no workspace and is one document for every reason', () => {
    const page = pageFor({ kind: 'not-found' });
    expect(page.body).not.toContain('class="eyebrow"');
    expect(pageFor({ kind: 'not-found' }).body).toBe(page.body);
  });
});

describe('the Expired page (MOTIR-13398, drawn by MOTIR-13401)', () => {
  const { body } = pageFor(OUTCOMES.expired!);

  it('names the owner and says how long the app was kept', () => {
    expect(body).toContain('<title>App expired</title>');
    expect(body).toContain('<p class="eyebrow">Acme</p>');
    expect(body).toContain(
      'This app was built on a free account and was kept for 30 days. That time is up, and the app is no longer served at this address.',
    );
  });

  it('offers two ways on, under Motir’s own base URL', () => {
    expect(count(body, /<a /g)).toBe(2);
    expect(body).toContain(
      '<a class="start" href="https://app.motir.co/onboarding">Start again from an idea</a>',
    );
    expect(body).toContain(
      '<a href="https://app.motir.co/settings/organization/billing">Choose a plan</a>',
    );
  });

  it('names no repository, no use case and no prototype', () => {
    expect(body).not.toMatch(/repositor|github|prototype|\bMVP\b|internal tool/i);
  });

  it.each([
    [24, '1 day'],
    [720, '30 days'],
    [1, '1 hour'],
    [36, '36 hours'],
    [719, '719 hours'],
  ])('%i hours reads %s, never rounded up to a day', (hours, words) => {
    expect(keptFor(hours)).toBe(words);
  });
});

describe('the document frame and responses', () => {
  it.each(Object.keys(OUTCOMES))('%s: one main, one h1, noindex, and no chrome', (key) => {
    const { body } = pageFor(OUTCOMES[key]!);
    expect(body.startsWith('<!doctype html>')).toBe(true);
    expect(body).toContain('<html lang="en">');
    expect(body).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(count(body, /<main>/g)).toBe(1);
    expect(count(body, /<h1>/g)).toBe(1);
    expect(count(body, /<style>/g)).toBe(1);
    for (const absent of [
      /<script/i,
      /<img/i,
      /<link/i,
      /<header/i,
      /<nav/i,
      /<footer/i,
      // The Expired page's two links are its one exception (MOTIR-13401).
      ...(key === 'expired' ? [] : [/motir\.co/i, /<a [^>]*class=/i, /class="ways"/i]),
      /@font-face/i,
    ]) {
      expect(body).not.toMatch(absent);
    }
  });

  it('every page is served no-store, noindex, as html', () => {
    const { body } = pageFor({ kind: 'not-found' });
    expect(pageHeaders(body)).toEqual({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      'content-length': String(Buffer.byteLength(body)),
    });
  });
});

describe('interpolation', () => {
  it('escapes the workspace name everywhere it appears', () => {
    const name = 'Ben & Jerry\'s <script>alert(1)</script> "Shop"';
    for (const kind of ['no-application', 'unavailable'] as const) {
      const { body } = pageFor({ kind, name });
      expect(body).not.toContain('<script>');
      expect(body).toContain(
        'Ben &amp; Jerry&#39;s &lt;script&gt;alert(1)&lt;/script&gt; &quot;Shop&quot;',
      );
    }
    const expired = pageFor({ kind: 'expired-application', name, keptForHours: 720 }).body;
    expect(expired).not.toContain('<script>');
    expect(expired).toContain('Ben &amp; Jerry&#39;s');
    const members = pageFor({ kind: 'members-only', name, opensAt: null }).body;
    expect(members).not.toContain('<script>');
  });

  it.each([
    ['javascript:alert(1)'],
    ['http://shop.acme.com'],
    ['https://shop.acme.com/path'],
    ['https://u:p@shop.acme.com'],
    ['shop.acme.com"><script>'],
    ['not a host'],
    [''],
  ])('an opensAt of %j renders the without-address sentence', (opensAt) => {
    expect(addressOf(opensAt)).toBeNull();
    const { body } = pageFor({ kind: 'members-only', name: 'Acme', opensAt });
    expect(body).toContain('has made this site available to its members only.');
    expect(body).not.toContain('<a ');
  });

  it('accepts the production address bare or as an https origin', () => {
    expect(addressOf('Shop--Acme.motir.site')).toBe('shop--acme.motir.site');
    expect(addressOf('https://shop--acme.motir.site/')).toBe('shop--acme.motir.site');
  });
});

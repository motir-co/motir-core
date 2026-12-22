import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { recommendChoice } from '@/lib/onboarding/recommendChoice';

const OWN = 'a booking page for my dog-walking business';
const MANY =
  'a booking platform many dog-walking businesses use to take bookings from their own customers';

describe('recommendChoice — the worked examples', () => {
  it("recommends building directly for an idea for the person's own use", () => {
    expect(recommendChoice(OWN)).toBe('build_directly');
  });

  it('recommends a plan for an idea for many separate customers', () => {
    expect(recommendChoice(MANY)).toBe('plan');
  });

  it('gives the same outcome for the upper-cased forms', () => {
    expect(recommendChoice(OWN.toUpperCase())).toBe('build_directly');
    expect(recommendChoice(MANY.toUpperCase())).toBe('plan');
  });

  it('trims surrounding whitespace', () => {
    expect(recommendChoice(`  \n${OWN}\t `)).toBe('build_directly');
  });
});

describe('recommendChoice — each signal family', () => {
  it.each([
    'an internal tool for approving expenses',
    'a rota for our team',
    'a recipe tracker just for me',
    'a dashboard for myself',
    'a personal project tracker',
    'a stock sheet for my shop',
    'something that fits my own needs',
  ])('own use: %s', (idea) => {
    expect(recommendChoice(idea)).toBe('build_directly');
  });

  it.each([
    'a SaaS for dentists',
    'a multi-tenant invoicing app',
    'a multitenant CRM',
    'a white-label booking widget',
    'a marketplace for tutors',
    'hundreds of businesses should be able to log in',
    'an app where each business gets its own page',
    'a tool for agencies',
    'customers can sign up and pay monthly',
    'a subscription platform for gyms',
  ])('many customers: %s', (idea) => {
    expect(recommendChoice(idea)).toBe('plan');
  });
});

describe('recommendChoice — no signal and bad input', () => {
  it.each(['thing', 'a todo list', '', '   ', '\n\t'])('returns null for %j', (idea) => {
    expect(recommendChoice(idea)).toBeNull();
  });

  it('returns null for null and undefined', () => {
    expect(recommendChoice(null)).toBeNull();
    expect(recommendChoice(undefined)).toBeNull();
  });

  it.each([42, {}, [], true, Symbol('x'), () => 'my business'])(
    'never throws for a non-string runtime input (%s)',
    (value) => {
      expect(() => recommendChoice(value)).not.toThrow();
      expect(recommendChoice(value)).toBeNull();
    },
  );
});

describe('recommendChoice — whole words, not substrings', () => {
  it('does not fire on a longer word that contains a signal', () => {
    expect(recommendChoice('an internalize helper for notes')).toBeNull();
    expect(recommendChoice('a saasy landing page')).toBeNull();
    expect(recommendChoice('a marketplaces list')).toBeNull();
  });

  it('does not match "my" inside another word', () => {
    expect(recommendChoice('an economy tracker')).toBeNull();
  });
});

describe('recommendChoice — both categories', () => {
  it('returns plan when an idea matches own-use and many-customers phrases', () => {
    expect(recommendChoice('a SaaS I will first use for my own business')).toBe('plan');
    expect(recommendChoice('an internal tool that many businesses could buy')).toBe('plan');
  });
});

describe('recommendChoice — module contract', () => {
  const source = readFileSync(join(process.cwd(), 'lib/onboarding/recommendChoice.ts'), 'utf8');

  it('has no import statement and no locale-aware or I/O calls', () => {
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/toLocale|Intl\.|fetch\(|process\.env|Date\.now|Math\.random/);
  });
});

import { describe, expect, it } from 'vitest';
import { InvalidProposalError } from '@/lib/plans/errors';
import { assertProposedHostingChoice } from '@/lib/plans/validateProposedHostingChoice';
import {
  hostingValuesProblem,
  readStoredHosting,
  toStoredHosting,
} from '@/lib/projectRepos/hostingChoice';

// MOTIR-12927 — the one rule a proposal's hosting choice answers to. Pure.

const choice = {
  repository: 'acme-web',
  target: 'serverless',
  useCase: 'internal_tool',
  size: 'small',
};
const check = (fields: Parameters<typeof assertProposedHostingChoice>[0]) => () =>
  assertProposedHostingChoice(fields, '"Create acme-web"');

describe('assertProposedHostingChoice', () => {
  it('accepts no choice, and a well-formed one', () => {
    expect(check({})).not.toThrow();
    expect(check({ hostingChoice: null })).not.toThrow();
    expect(check({ hostingChoice: choice })).not.toThrow();
    expect(check({ hostingChoice: { ...choice, target: 'aws', shape: 'function' } })).not.toThrow();
  });

  it('accepts an init card whose declared repository is the choice’s, in any casing', () => {
    expect(
      check({ subject: 'init', initRepositoryName: 'Acme-Web', hostingChoice: choice }),
    ).not.toThrow();
  });

  it('refuses an init card whose choice is for another repository, naming both', () => {
    expect(
      check({ subject: 'init', initRepositoryName: 'acme-api', hostingChoice: choice }),
    ).toThrow(/acme-api[\s\S]*acme-web/);
  });

  it.each(['', 'a b', 'owner/acme-web'])('refuses the repository name %j', (repository) => {
    expect(check({ hostingChoice: { ...choice, repository } })).toThrow(InvalidProposalError);
  });

  it.each([
    [{ target: 'heroku' }, 'target'],
    [{ useCase: 'toy' }, 'useCase'],
    [{ size: 'huge' }, 'size'],
    [{ shape: 'blob', target: 'aws' }, 'shape'],
    [{ shape: 'function' }, 'shape'],
  ])('refuses %j, naming %s', (patch, field) => {
    expect(check({ hostingChoice: { ...choice, ...patch } })).toThrow(new RegExp(`\`${field}\``));
  });
});

describe('the stored form', () => {
  it('round-trips the values and drops the repository', () => {
    const stored = toStoredHosting({ ...choice, target: 'aws', shape: 'container' });
    expect(stored).toEqual({
      target: 'aws',
      useCase: 'internal_tool',
      size: 'small',
      shape: 'container',
    });
    expect(readStoredHosting(stored)).toEqual(stored);
    expect(toStoredHosting(choice)).not.toHaveProperty('shape');
  });

  it('reads anything malformed as none', () => {
    expect(readStoredHosting(null)).toBeNull();
    expect(readStoredHosting([])).toBeNull();
    expect(readStoredHosting({ target: 'fly' })).toBeNull();
    expect(hostingValuesProblem(null)).toBe('must be an object.');
  });
});

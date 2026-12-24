import { describe, expect, it } from 'vitest';

import { InvalidProposalError } from '@/lib/plans/errors';
import {
  assertBodyRefsResolve,
  bodyLinkWarningLine,
  CANONICAL_ITEM_LINK_FORMS,
  findBodyLinkCandidates,
  findMalformedIntraPlanRefs,
  findUnresolvedIntraPlanRefIds,
  judgeBodyLinks,
  type BodyLinkResolution,
} from '@/lib/plans/validateProposedBodyRefs';
import { rewriteIntraPlanRefs } from '@/lib/mentions/workItemRefs';

// Bugs MOTIR-6494 · MOTIR-10104 — the ONE judgement every plan-proposal door
// applies to the item links in a proposal's bodies: found, judged and WARNED,
// never refused. Pure, so pinned here without a database;
// `tests/integration/plans/proposalLinkWarnings.test.ts` and
// `tests/mcp/plan-body-refs.test.ts` prove each door reaches it.

function refusal(run: () => void): InvalidProposalError | null {
  try {
    run();
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(InvalidProposalError);
    return err as InvalidProposalError;
  }
}

describe('findMalformedIntraPlanRefs', () => {
  it('finds a `motir-ref:` link without the `planItem:` prefix — the form that shipped dead', () => {
    expect(
      findMalformedIntraPlanRefs('See [the model](motir-ref:cmui7qj5m00rnhvoiruwl7tcd).'),
    ).toEqual(['[the model](motir-ref:cmui7qj5m00rnhvoiruwl7tcd)']);
  });

  it('finds every near-miss the canonical token rejects, once each, in first-seen order', () => {
    const body = [
      '[a](motir-ref:abc)',
      '[b](motir-ref:planitem:abc)',
      '[c](motir-ref:planItem:)',
      '[d](motir-ref:planItem:has space)',
      '[a](motir-ref:abc)',
    ].join(' ');
    expect(findMalformedIntraPlanRefs(body)).toEqual([
      '[a](motir-ref:abc)',
      '[b](motir-ref:planitem:abc)',
      '[c](motir-ref:planItem:)',
      '[d](motir-ref:planItem:has space)',
    ]);
  });

  it('passes the canonical token, an existing-item link, a bare key and plain prose', () => {
    const body =
      '[x](motir-ref:planItem:pi_1-A) [y](motir:cmqfb4dfo001l2d0iq3i0jl6j) MOTIR-12 motir-ref is a word.';
    expect(findMalformedIntraPlanRefs(body)).toEqual([]);
  });

  it('agrees with materialize: every link it passes is one `rewriteIntraPlanRefs` rewrites', () => {
    const body = '[x](motir-ref:planItem:abc) and [y](motir-ref:planItem:def)';
    expect(findMalformedIntraPlanRefs(body)).toEqual([]);
    const { body: rewritten } = rewriteIntraPlanRefs(
      body,
      new Map([
        ['abc', 'w1'],
        ['def', 'w2'],
      ]),
    );
    expect(rewritten).not.toContain('motir-ref:');
  });

  it('ignores a link inside inline code or a fenced block, which renders as text, not a link', () => {
    const body = [
      'The bare form `[x](motir-ref:<id>)` is refused; so is ``[y](motir-ref:abc)``.',
      '```md',
      '[z](motir-ref:abc)',
      '```',
      '~~~',
      '[w](motir-ref:def)',
      '~~~',
    ].join('\n');
    expect(findMalformedIntraPlanRefs(body)).toEqual([]);
  });

  it('still reads a link after a closed fence, and treats an unclosed backtick as text', () => {
    const body = [
      '```',
      'code',
      '```',
      'then [a](motir-ref:abc)',
      'a ` stray [b](motir-ref:def)',
    ].join('\n');
    expect(findMalformedIntraPlanRefs(body)).toEqual(['[a](motir-ref:abc)', '[b](motir-ref:def)']);
  });
});

describe('findMalformedIntraPlanRefs — linear on hostile input (CodeQL js/polynomial-redos)', () => {
  it('scans a body repeating an unclosed `[](motir-ref:` opener in linear time and finds no link', () => {
    // The pre-fix regex (`/\[[^\]\[]*\]\(motir-ref:[^)\n]*\)/g`) re-scanned the
    // rest of the line from every opener: 8.7 s on this 508 KB input on a dev
    // box. The linear scan takes ~15 ms there. The bound is generous (a CI
    // runner under coverage is ~10–20× slower than a dev box) and still well
    // under the defect, so it cannot pass by accident (MOTIR-6511: 2.6 MB
    // against the same bound left ~1.07× headroom on CI and flaked).
    const hostile = '[](motir-ref:'.repeat(40_000);
    const started = performance.now();
    expect(findMalformedIntraPlanRefs(hostile)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('reads a link whose destination runs over a later opener as one link, as a regex would', () => {
    expect(findMalformedIntraPlanRefs('[a](motir-ref:x [b](motir-ref:y)')).toEqual([
      '[a](motir-ref:x [b](motir-ref:y)',
    ]);
  });
});

describe('findBodyLinkCandidates', () => {
  it('reads each malformed `motir-ref:` link and each `motir:` link, per field, with its label and id', () => {
    expect(
      findBodyLinkCandidates({
        descriptionMd:
          'After [the schema](motir-ref:pi42), [ok](motir-ref:planItem:pi1), ' +
          '[odd](motir-ref:planitem:pi7), [none](motir-ref:<id>) and [card](motir:cm1).',
        explanationMd: 'Because [the schema](motir-ref:pi42).',
      }),
    ).toEqual([
      {
        field: 'descriptionMd',
        link: '[the schema](motir-ref:pi42)',
        label: 'the schema',
        id: 'pi42',
        scheme: 'motir-ref',
      },
      {
        field: 'descriptionMd',
        link: '[odd](motir-ref:planitem:pi7)',
        label: 'odd',
        id: 'pi7',
        scheme: 'motir-ref',
      },
      {
        field: 'descriptionMd',
        link: '[none](motir-ref:<id>)',
        label: 'none',
        id: null,
        scheme: 'motir-ref',
      },
      {
        field: 'descriptionMd',
        link: '[card](motir:cm1)',
        label: 'card',
        id: 'cm1',
        scheme: 'motir',
      },
      {
        field: 'explanationMd',
        link: '[the schema](motir-ref:pi42)',
        label: 'the schema',
        id: 'pi42',
        scheme: 'motir-ref',
      },
    ]);
  });

  it('skips links inside code, a malformed `motir:` destination, and absent or null bodies', () => {
    expect(findBodyLinkCandidates({})).toEqual([]);
    expect(findBodyLinkCandidates({ descriptionMd: null, explanationMd: null })).toEqual([]);
    expect(
      findBodyLinkCandidates({
        descriptionMd:
          'Syntax `[x](motir-ref:abc)` and `[y](motir:cm2)`; [bad](motir:a b); [dup](motir:c3) [dup](motir:c3)',
      }),
    ).toEqual([
      { field: 'descriptionMd', link: '[dup](motir:c3)', label: 'dup', id: 'c3', scheme: 'motir' },
    ]);
  });
});

describe('findBodyLinkCandidates — `motir:planItem:<id>` (MOTIR-10193)', () => {
  it('reads past the `planItem:` prefix in any case, and marks the link prefixed', () => {
    expect(
      findBodyLinkCandidates({
        descriptionMd:
          'After [a](motir:planItem:pi1), [b](motir:PLANITEM:pi2), [c](motir:planItem:<id>) and [d](motir:pi3).',
      }),
    ).toEqual([
      {
        field: 'descriptionMd',
        link: '[a](motir:planItem:pi1)',
        label: 'a',
        id: 'pi1',
        scheme: 'motir',
        planItemPrefixed: true,
      },
      {
        field: 'descriptionMd',
        link: '[b](motir:PLANITEM:pi2)',
        label: 'b',
        id: 'pi2',
        scheme: 'motir',
        planItemPrefixed: true,
      },
      { field: 'descriptionMd', link: '[d](motir:pi3)', label: 'd', id: 'pi3', scheme: 'motir' },
    ]);
  });

  it('ignores the spelling inside inline code and a fenced block', () => {
    const descriptionMd = [
      'Syntax `[x](motir:planItem:pi1)`.',
      '```',
      '[y](motir:planItem:pi2)',
      '```',
    ].join('\n');
    expect(findBodyLinkCandidates({ descriptionMd })).toEqual([]);
  });
});

describe('judgeBodyLinks', () => {
  const known: BodyLinkResolution = {
    thisPlanAddIds: new Set(['pi_here']),
    becameCard: new Map([['pi_old', 'cm_card']]),
    cardIds: new Set(['cm_card', 'cm_other']),
    knownPrefixes: new Set(['MOTIR', 'ACME']),
    cardByKey: new Map([['MOTIR-12', 'cm_twelve']]),
  };
  const judge = (descriptionMd: string) =>
    judgeBodyLinks(findBodyLinkCandidates({ descriptionMd }), known);

  it('corrects a link to THIS plan’s proposal to the canonical token, in either scheme', () => {
    for (const link of ['[x](motir-ref:pi_here)', '[x](motir:pi_here)']) {
      const [w] = judge(link);
      expect(w).toMatchObject({ link, correctedLink: '[x](motir-ref:planItem:pi_here)' });
      expect(w!.canonicalForms).toBeUndefined();
    }
  });

  // Bug MOTIR-10193 — the card scheme with the token's prefix carried over.
  it('corrects `motir:planItem:<id>` naming THIS plan’s proposal to the canonical token, as for `motir:<id>`', () => {
    const [w] = judge('[x](motir:planItem:pi_here)');
    expect(w).toMatchObject({
      link: '[x](motir:planItem:pi_here)',
      correctedLink: '[x](motir-ref:planItem:pi_here)',
    });
    expect(w!.canonicalForms).toBeUndefined();
    expect(w!.reason).toContain('planItem:');
  });

  it('warns every `motir:planItem:<id>` that names no proposal on this plan', () => {
    expect(judge('[old](motir:planItem:pi_old)')).toEqual([
      expect.objectContaining({ correctedLink: '[old](motir:cm_card)' }),
    ]);
    // A card's id behind the prefix opens nothing either, so it is warned — never passed.
    expect(judge('[c](motir:planItem:cm_other)')).toEqual([
      expect.objectContaining({ correctedLink: '[c](motir:cm_other)' }),
    ]);
    expect(judge('[MOTIR-12](motir:planItem:pi_gone)')).toEqual([
      expect.objectContaining({ correctedLink: '[MOTIR-12](motir:cm_twelve)' }),
    ]);
    expect(judge('[g](motir:planItem:pi_gone)')).toEqual([
      expect.objectContaining({
        correctedLink: null,
        canonicalForms: [...CANONICAL_ITEM_LINK_FORMS],
      }),
    ]);
  });

  it('corrects a link to an earlier plan’s proposal to the card it became, in either scheme', () => {
    for (const link of ['[the host card](motir-ref:pi_old)', '[the host card](motir:pi_old)']) {
      expect(judge(link)).toEqual([
        expect.objectContaining({ link, correctedLink: '[the host card](motir:cm_card)' }),
      ]);
    }
    expect(judge('[x](motir-ref:planItem:pi_old)')).toEqual([]); // canonical: not this check's
  });

  it('corrects a card named in the proposal scheme to the card scheme', () => {
    expect(judge('[c](motir-ref:cm_other)')).toEqual([
      expect.objectContaining({ correctedLink: '[c](motir:cm_other)' }),
    ]);
  });

  it('names the canonical forms when nothing resolves, and leaves an ordinary card link alone', () => {
    const [unknown, noId] = judge('[g](motir-ref:pi_gone) [n](motir-ref:<id>) [c](motir:cm_other)');
    expect(unknown).toMatchObject({
      correctedLink: null,
      canonicalForms: [...CANONICAL_ITEM_LINK_FORMS],
    });
    expect(unknown!.reason).toContain('pi_gone');
    expect(noId).toMatchObject({ link: '[n](motir-ref:<id>)', correctedLink: null });
    expect(noId!.reason).toContain('names no id');
    expect(judge('[c](motir:cm_other)')).toEqual([]);
  });

  // Bug MOTIR-10111 — a `motir:` link whose id names nothing at all.
  it('warns a card link that names no card, corrected from the one key its label names', () => {
    const link = '[MOTIR-12](motir:cmvlr0b0000000000000000000)';
    const [w] = judge(`Scope: ${link}.`);
    expect(w).toMatchObject({ link, correctedLink: '[MOTIR-12](motir:cm_twelve)' });
    expect(w!.canonicalForms).toBeUndefined();
    expect(w!.reason).toContain('cmvlr0b0000000000000000000');
    expect(w!.reason).toContain('MOTIR-12');
    // The key is read in any case, and the label's own wording is kept.
    expect(judge('[see motir-12](motir:nope)')).toEqual([
      expect.objectContaining({ correctedLink: '[see motir-12](motir:cm_twelve)' }),
    ]);
  });

  it('names the canonical forms when the label names no key, several keys, or a key it cannot resolve', () => {
    for (const label of ['the turn-on card', 'MOTIR-12 and MOTIR-13', 'MOTIR-99', 'UTF-8']) {
      expect(judge(`[${label}](motir:nothing)`)).toEqual([
        expect.objectContaining({
          link: `[${label}](motir:nothing)`,
          correctedLink: null,
          canonicalForms: [...CANONICAL_ITEM_LINK_FORMS],
        }),
      ]);
    }
  });

  it('prints a warning as one line, with the correction or the canonical forms', () => {
    const [fixed, open] = judge('[x](motir-ref:pi_here) [g](motir-ref:pi_gone)');
    expect(bodyLinkWarningLine(fixed!)).toContain('write `[x](motir-ref:planItem:pi_here)`');
    expect(bodyLinkWarningLine(open!)).toContain(
      'write one of `[label](motir:<workItemId>)` or `[label](motir-ref:planItem:<planItemId>)`',
    );
    expect(bodyLinkWarningLine(open!)).toContain(
      '`descriptionMd` carries `[g](motir-ref:pi_gone)`',
    );
    expect(bodyLinkWarningLine({ ...open!, canonicalForms: undefined })).toContain(
      '`[label](motir:<workItemId>)`',
    );
  });
});

// Bug MOTIR-9175 — a well-formed link whose id names no proposal on the plan.
describe('findUnresolvedIntraPlanRefIds / assertBodyRefsResolve', () => {
  const plan = new Map([
    ['pi_a', 'A'],
    ['pi_b', 'B'],
  ]);

  it('returns the ids the plan does not hold, first-seen order, deduplicated', () => {
    expect(
      findUnresolvedIntraPlanRefIds(
        '[a](motir-ref:planItem:pi_a) [x](motir-ref:planItem:pi_x) [y](motir-ref:planItem:pi_y) [x2](motir-ref:planItem:pi_x)',
        plan,
      ),
    ).toEqual(['pi_x', 'pi_y']);
  });

  it('does not check a link inside a fenced block or an inline code span', () => {
    const text =
      'Syntax `[x](motir-ref:planItem:pi_x)`.\n\n```\n[y](motir-ref:planItem:pi_y)\n```\n';
    expect(findUnresolvedIntraPlanRefIds(text, plan)).toEqual([]);
  });

  it('refuses with INVALID_PROPOSAL naming the id and the field, on either body', () => {
    for (const field of ['descriptionMd', 'explanationMd'] as const) {
      const err = refusal(() =>
        assertBodyRefsResolve(
          { [field]: 'See [x](motir-ref:planItem:pi_x).' },
          plan,
          'Proposal "X"',
        ),
      );
      expect(err).not.toBeNull();
      expect(err!.code).toBe('INVALID_PROPOSAL');
      expect(err!.message).toContain('Proposal "X"');
      expect(err!.message).toContain(field);
      expect(err!.message).toContain('planItem:pi_x');
    }
  });

  it('passes absent bodies and links that resolve', () => {
    expect(refusal(() => assertBodyRefsResolve({}, plan, 'P'))).toBeNull();
    expect(
      refusal(() =>
        assertBodyRefsResolve({ descriptionMd: '[a](motir-ref:planItem:pi_a)' }, plan, 'P'),
      ),
    ).toBeNull();
  });

  it('passes an id the stored body already linked, and never suggests one', () => {
    const body = { descriptionMd: '[a](motir-ref:planItem:cmy1jyv6b0n3v01ad06c1nfhg)' };
    const inherited = new Set(['cmy1jyv6b0n3v01ad06c1nfhg']);
    expect(refusal(() => assertBodyRefsResolve(body, plan, 'P', inherited))).toBeNull();
    const err = refusal(() =>
      assertBodyRefsResolve(
        { descriptionMd: '[a](motir-ref:planItem:cmy1jyv6b0n3v01ad06c1nfhh)' },
        plan,
        'P',
        inherited,
      ),
    );
    expect(err!.message).not.toContain('did you mean');
  });
});

// Bug MOTIR-13382 — an id a few characters off a proposal is refused naming it.
describe('assertBodyRefsResolve — the proposal a mistyped id was meant to be', () => {
  const ID = 'cmy1jyv6b0n3v01ad06c1nfhg';
  const OTHER = 'cmy1jzhr00n5z01ad41wt3xrv';
  const plan = new Map([
    [OTHER, 'Another card'],
    [ID, 'The expiry sweep'],
  ]);
  const messageFor = (body: string, adds: ReadonlyMap<string, string> = plan) =>
    refusal(() => assertBodyRefsResolve({ descriptionMd: body }, adds, 'Proposal "X"'))!.message;
  const link = (id: string) => `[x](motir-ref:planItem:${id})`;
  const plain = (id: string) =>
    `Proposal "X": \`descriptionMd\` links \`planItem:${id}\`, which names no proposal in this ` +
    'plan — approve would leave the link as dead text and wire no edge. Use an id ' +
    '`add_plan_items` returned for an `add` already on this plan.';

  it.each([
    ['one character replaced', 'cmy1jyv6b0n3v01ad06c1nfhx'],
    ['one character dropped', 'cmy1jyv6b0n3v01ad06c1nfh'],
    ['the reported slip, four characters doubled', 'cmy1jyv6b0n3v01ad01ad06c1nfhg'],
  ])('names the id and title: %s', (_, typo) => {
    expect(messageFor(link(typo))).toContain(
      `links \`planItem:${typo}\` (did you mean \`planItem:${ID}\` («The expiry sweep»)?), which names no proposal`,
    );
  });

  it('names nothing past four edits, or for an id too short to be near one: today’s refusal', () => {
    const far = 'cmy1jyv6b0n3v01ad06cxxxxx';
    expect(messageFor(link(far))).toBe(plain(far));
    expect(messageFor(link('pi_x'), new Map([['pi_a', 'A']]))).toBe(plain('pi_x'));
  });

  it('picks the closest of two near proposals, whichever comes first', () => {
    const typo = 'cmy1jyv6b0n3v01ad06c1nfhx';
    const further: [string, string] = ['cmy1jyv6b0n3v01ad06c1nfab', 'Further'];
    const closest: [string, string] = [ID, 'Closest'];
    for (const adds of [new Map([further, closest]), new Map([closest, further])]) {
      const message = messageFor(link(typo), adds);
      expect(message).toContain('«Closest»');
      expect(message).not.toContain('«Further»');
    }
  });

  it('answers each unresolved id on its own', () => {
    expect(messageFor(`${link(`${ID}x`)} ${link('pi_gone')}`)).toContain(
      `links \`planItem:${ID}x\` (did you mean \`planItem:${ID}\` («The expiry sweep»)?), \`planItem:pi_gone\`, which`,
    );
  });
});

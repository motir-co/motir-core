// MOTIR-13495 — the labels a workspace's name may be claimed under automatically.
import { describe, expect, it } from 'vitest';
import { automaticLabelCandidates } from '@/lib/publicAddresses/automaticLabel';
import { MAX_SUBDOMAIN_LENGTH, refuseLabel } from '@/lib/publicAddresses/reservedNames';

describe('automaticLabelCandidates', () => {
  it('is the name as a label, then the same label numbered', () => {
    expect(automaticLabelCandidates('  Acme & Söns, Ltd. ', 3)).toEqual([
      'acme-s-ns-ltd',
      'acme-s-ns-ltd-2',
      'acme-s-ns-ltd-3',
    ]);
  });

  it('cuts a long name to the limit, numbered or not, leaving no hyphen at the cut', () => {
    const labels = automaticLabelCandidates(`${'a'.repeat(27)} ${'b'.repeat(20)}`, 12);
    expect(labels).toHaveLength(12);
    expect(labels[0]).toBe(`${'a'.repeat(27)}-bb`);
    expect(labels[1]).toBe(`${'a'.repeat(27)}-2`);
    expect(labels[11]).toBe(`${'a'.repeat(27)}-12`);
    for (const label of labels) {
      expect(label.length).toBeLessThanOrEqual(MAX_SUBDOMAIN_LENGTH);
      expect(refuseLabel(label)).toBeNull();
    }
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('drops the prefix that is Motir’s own, which no number could rescue', () => {
    expect(automaticLabelCandidates('Motir Studio', 2)).toEqual(['studio', 'studio-2']);
  });

  it('skips the plain label when the rules refuse it, and keeps the numbered ones', () => {
    // `admin` is reserved, `ab` is too short.
    expect(automaticLabelCandidates('Admin', 3)).toEqual(['admin-2', 'admin-3']);
    expect(automaticLabelCandidates('AB', 3)).toEqual(['ab-2', 'ab-3']);
  });

  it('is empty for a name no label can be made of, and for no attempts', () => {
    for (const name of ['', '   ', '我的团队', '!!!', 'motir-']) {
      expect(automaticLabelCandidates(name, 5)).toEqual([]);
    }
    expect(automaticLabelCandidates('Acme', 0)).toEqual([]);
  });
});

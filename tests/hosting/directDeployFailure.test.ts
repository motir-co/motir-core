// MOTIR-13487 — a deploy's stored failure code to the sentence a person reads.
import { describe, expect, it } from 'vitest';
import { DirectDeployFailureCode } from '@/generated/prisma/client';
import {
  DIRECT_DEPLOY_FAILURE_CODES,
  directDeployFailureLabel,
} from '@/lib/hosting/directDeployFailure';
import en from '@/messages/en.json';

const reasons: Record<string, string> = en.apps.deploy.reason;
const sentence = (code: string) =>
  reasons[directDeployFailureLabel(code).labelKey.replace('reason.', '')];

describe('directDeployFailureLabel', () => {
  it('gives every stored code its own sentence, none naming a repository', () => {
    expect([...DIRECT_DEPLOY_FAILURE_CODES].sort()).toEqual(
      Object.values(DirectDeployFailureCode).sort(),
    );
    const sentences = DIRECT_DEPLOY_FAILURE_CODES.map(sentence);
    expect(new Set(sentences).size).toBe(DIRECT_DEPLOY_FAILURE_CODES.length);
    for (const text of sentences) {
      expect(text).toBeTruthy();
      expect(text).not.toMatch(/repositor|github|pipeline|\{/i);
    }
  });

  it('maps each code to its key', () => {
    expect(DIRECT_DEPLOY_FAILURE_CODES.map((c) => directDeployFailureLabel(c))).toEqual([
      { labelKey: 'reason.imageBuildFailed', values: {} },
      { labelKey: 'reason.releaseFailed', values: {} },
      { labelKey: 'reason.releaseInProgress', values: {} },
      { labelKey: 'reason.unknown', values: {} },
    ]);
  });

  it('reads an unknown code as the plain release failure', () => {
    for (const code of ['quota_exceeded', '', 'toString']) {
      expect(directDeployFailureLabel(code).labelKey).toBe('reason.releaseFailed');
    }
  });
});

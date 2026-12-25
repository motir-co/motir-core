import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { installGithubArchiveMock } from '@/lib/test-github-archive-mock';
import {
  readGithubArchiveJournal,
  resetGithubArchiveJournal,
} from './e2e/_helpers/github-archive-seam';
import { expirySweepSeamEnv } from './e2e/_helpers/job-worker-process';

// THE EXPIRY SWEEP'S SEAMS (Story MOTIR-8365 · MOTIR-13400): the archive answered on an agent
// with net connect DISABLED, so a call the seam does not claim fails here, and the worker's
// half of the wiring.

const original = getGlobalDispatcher();
const dir = mkdtempSync(join(tmpdir(), 'expiry-sweep-seam-'));
const JOURNAL = join(dir, 'archive.jsonl');
const ORG = 'motir-projects-e2e';

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('MOTIR_GITHUB_ARCHIVE_JOURNAL_PATH', JOURNAL);
  vi.stubEnv('GITHUB_FALLBACK_ORG', ORG);
  rmSync(JOURNAL, { force: true });
  const agent = new MockAgent();
  agent.disableNetConnect();
  installGithubArchiveMock(agent);
  setGlobalDispatcher(agent);
});

afterAll(() => {
  setGlobalDispatcher(original);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const patch = (path: string, body: string) =>
  fetch(`https://api.github.com${path}`, { method: 'PATCH', body });
const ARCHIVE = JSON.stringify({ archived: true });

describe('the GitHub repository-archive seam', () => {
  it('answers and journals an archive in the provisioning org', async () => {
    expect(readGithubArchiveJournal()).toEqual([]);
    const res = await patch(`/repos/${ORG}/dog-walks`, ARCHIVE);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ full_name: `${ORG}/dog-walks`, archived: true });
    expect(readGithubArchiveJournal()).toEqual([{ owner: ORG, repo: 'dog-walks' }]);
    resetGithubArchiveJournal();
    expect(readGithubArchiveJournal()).toEqual([]);
  });

  it('answers without a journal when the lane names none', async () => {
    vi.stubEnv('MOTIR_GITHUB_ARCHIVE_JOURNAL_PATH', '');
    expect((await patch(`/repos/${ORG}/dog-walks`, ARCHIVE)).status).toBe(200);
    expect(() => readGithubArchiveJournal()).toThrow(/is not set/);
  });

  it.each([
    ['another org', '/repos/someone-else/dog-walks', ARCHIVE],
    ['another path', `/repos/${ORG}/dog-walks/topics`, ARCHIVE],
    ['another change', `/repos/${ORG}/dog-walks`, JSON.stringify({ private: true })],
    ['a body that is not JSON', `/repos/${ORG}/dog-walks`, 'archived'],
  ])('claims nothing for %s', async (_name, path, body) => {
    await expect(patch(path, body)).rejects.toThrow();
    expect(readGithubArchiveJournal()).toEqual([]);
  });
});

describe('its wiring', () => {
  it('reaches the worker only when the lane opts in, with the files and the bearer', () => {
    vi.stubEnv('E2E_JOB_WORKER_EXPIRY_SWEEP_SEAM', '');
    expect(expirySweepSeamEnv()).toEqual({});
    vi.stubEnv('E2E_JOB_WORKER_EXPIRY_SWEEP_SEAM', '1');
    vi.stubEnv('MOTIR_GATEWAY_URL', 'http://gateway.test');
    vi.stubEnv('MOTIR_APP_KEY_MINT_SECRET', 'bearer');
    vi.stubEnv('MOTIR_APP_KEYS_CONTROL_PATH', '/tmp/control.json');
    vi.stubEnv('MOTIR_APP_KEYS_JOURNAL_PATH', '');
    expect(expirySweepSeamEnv()).toEqual({
      E2E_TEST_APP_KEYS: '1',
      E2E_TEST_GITHUB_ARCHIVE: '1',
      MOTIR_GATEWAY_URL: 'http://gateway.test',
      MOTIR_APP_KEY_MINT_SECRET: 'bearer',
      MOTIR_APP_KEYS_CONTROL_PATH: '/tmp/control.json',
      MOTIR_GITHUB_ARCHIVE_JOURNAL_PATH: JOURNAL,
      GITHUB_FALLBACK_ORG: ORG,
    });
  });

  it('is spread at both worker spawn sites and turned on by the acceptance lane', () => {
    const helper = readFileSync('tests/e2e/_helpers/job-worker-process.ts', 'utf8');
    expect(helper.match(/\.\.\.expirySweepSeamEnv\(\)/g)).toHaveLength(2);
    const config = readFileSync('playwright.acceptance.config.ts', 'utf8');
    expect(config).toMatch(/process\.env\['E2E_JOB_WORKER_EXPIRY_SWEEP_SEAM'\] \?\?= '1'/);
  });
});

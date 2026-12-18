import { afterEach, describe, expect, it, vi } from 'vitest';
import { isJobOver, readJobStatus } from '@/lib/planning/jobStatusClient';

// The job's own record, asked when its stream broke (MOTIR-12980) and before a run is
// adopted (MOTIR-10453).

function answers(res: () => Response) {
  const spy = vi.fn(async () => res());
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => vi.unstubAllGlobals());

describe('readJobStatus and isJobOver', () => {
  it.each([
    ['queued', false],
    ['running', false],
    ['succeeded', true],
    ['failed', true],
    ['canceled', true],
  ])('reads %s', async (status, over) => {
    const spy = answers(() => Response.json({ status }));
    const signal = new AbortController().signal;
    expect(await readJobStatus('job/1', signal)).toBe(status);
    expect(await isJobOver('job/1')).toBe(over);
    expect(spy).toHaveBeenCalledWith(
      '/api/ai/jobs/job%2F1',
      expect.objectContaining({ cache: 'no-store', signal }),
    );
  });

  it.each([401, 403, 404])('a %i is a refusal, and no word on whether the job ended', async (s) => {
    answers(() => Response.json({}, { status: s }));
    expect(await readJobStatus('job-1')).toBe('refused');
    expect(await isJobOver('job-1')).toBeNull();
  });

  it('a 5xx, an unknown status or a failed fetch is unreadable', async () => {
    answers(() => Response.json({}, { status: 502 }));
    expect(await readJobStatus('job-1')).toBeNull();
    answers(() => Response.json({ status: 'paused' }));
    expect(await readJobStatus('job-1')).toBeNull();
    answers(() => {
      throw new TypeError('Failed to fetch');
    });
    expect(await isJobOver('job-1')).toBeNull();
  });
});

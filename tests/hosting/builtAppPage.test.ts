import { describe, expect, it } from 'vitest';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';

describe('builtAppPageHref', () => {
  it('answers the build record’s page on the /apps family', () => {
    expect(builtAppPageHref('cmy0build')).toBe('/apps/cmy0build');
  });

  it('encodes an id, so a slash cannot add a path segment', () => {
    const href = builtAppPageHref('a/b?c');
    expect(href).toBe('/apps/a%2Fb%3Fc');
    expect(href.split('/')).toHaveLength(3);
  });
});

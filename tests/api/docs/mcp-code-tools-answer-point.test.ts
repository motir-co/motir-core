import { describe, expect, it } from 'vitest';
import { locales } from '@/lib/i18n/locales';
import { mcpToolCatalogueDocument } from '@/lib/apiDocs/mcp';

// The tool reference states that a code tool can read a branch or a commit, in every
// language (MOTIR-13263). A stale translation falls back to English, which would pass a
// check on the words alone, so each summary must also be the locale's own.

const TOOLS = ['code_explore', 'code_search', 'code_grep', 'code_callers', 'code_callees'];

const summaries = (doc: { groups: { tools: { name: string; summary: string }[] }[] }) =>
  new Map(doc.groups.flatMap((g) => g.tools.map((t) => [t.name, t.summary] as const)));

const english = summaries(mcpToolCatalogueDocument());

describe('the code tools’ reference names `branch` and `commit`', () => {
  it.each(locales.flatMap((locale) => TOOLS.map((tool) => [locale, tool] as const)))(
    '%s: %s',
    (locale, tool) => {
      const summary =
        locale === 'en'
          ? english.get(tool)!
          : summaries(mcpToolCatalogueDocument(locale) as never).get(tool)!;
      expect(summary).toContain('`branch`');
      expect(summary).toContain('`commit`');
      if (locale !== 'en') expect(summary).not.toBe(english.get(tool));
    },
  );
});

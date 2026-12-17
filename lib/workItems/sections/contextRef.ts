// A CONTEXT REF'S TEXT — the one place that decides how a ref is written and where it ends.
//
// A planner hands a context ref as bare text (a path), as a code span, as a Markdown link
// (`[`name`](https://…)`, what `record_code_name` answers) or as a mix of those. The renderer
// wraps a ref in ONE code span only when it is bare text; a ref that already carries a code
// span or a link is written exactly as sent, since a second pair of backticks closes on the
// first one's label and destroys the link (MOTIR-12921). The parser reads a ref back by the
// same rule, so render -> parse -> render is the identity.
//
// PURE + deterministic.

/** A Markdown link: `[label](target)`. The label may hold a code span. */
export const MARKDOWN_LINK = /\[[^\]]*\]\([^)\s]*\)/;
const SEPARATOR_AT = /^\s[—–-]\s/;

/** True when the ref already carries Markdown of its own: a code span or a link. */
export function isFormattedRef(ref: string): boolean {
  return ref.includes('`') || MARKDOWN_LINK.test(ref);
}

/** A ref as it is stored: bare text becomes one code span, anything formatted stays as sent. */
export function formatContextRef(ref: string): string {
  const value = ref.trim();
  return isFormattedRef(value) ? value : `\`${value}\``;
}

/**
 * The first ` — ` (or en dash, or hyphen) that stands outside a code span and outside a
 * link's parentheses, on the item's first line. `end` is where the text after it begins.
 */
export function topLevelSeparator(item: string): { index: number; end: number } | null {
  const line = item.split('\n', 1)[0] as string;
  let inCode = false;
  let inLink = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '`') inCode = !inCode;
    else if (!inCode && !inLink && ch === ']' && line[i + 1] === '(') inLink = true;
    else if (!inCode && inLink && ch === ')') inLink = false;
    else if (!inCode && !inLink && SEPARATOR_AT.test(line.slice(i, i + 3))) {
      return { index: i, end: i + 3 };
    }
  }
  return null;
}

const CONTEXT_REFS_HEADING = /^#{1,6}\s+context refs\s*:?\s*$/i;
const ANY_HEADING = /^#{1,6}\s/;
const BULLET_OPENING_WITH_TICK = /^(\s*[-*+]\s+)(`.*)$/;

/**
 * The bullet text with a double wrap taken off, or `null` when it was not double-wrapped.
 * The wrap is one backtick before the ref and one after; the ref ends at the first closing
 * backtick that stands before ` — ` or the end of the line. It was wrapped by mistake when
 * what stands inside begins with a link or a code span, which no bare ref does.
 */
function unwrapDouble(text: string): string | null {
  for (let j = 1; j < text.length; j += 1) {
    if (text[j] !== '`') continue;
    const rest = text.slice(j + 1);
    if (rest !== '' && !SEPARATOR_AT.test(rest.slice(0, 3))) continue;
    const inner = text.slice(1, j);
    const wrapped = /^\[[^\]]*\]\([^)\s]*\)/.test(inner) || inner.startsWith('`');
    return wrapped && inner.length > 1 ? inner + rest : null;
  }
  return null;
}

/**
 * A stored body with every double-wrapped bullet of its Context refs section rewritten to what
 * the renderer writes now. Nothing else changes; a body with nothing to repair comes back
 * as the same string, so running it twice changes nothing the second time.
 */
export function repairDoubleWrappedContextRefs(md: string): string {
  let inSection = false;
  return md
    .split('\n')
    .map((line) => {
      if (CONTEXT_REFS_HEADING.test(line)) {
        inSection = true;
        return line;
      }
      if (ANY_HEADING.test(line)) {
        inSection = false;
        return line;
      }
      if (!inSection) return line;
      const m = BULLET_OPENING_WITH_TICK.exec(line);
      if (!m) return line;
      const fixed = unwrapDouble(m[2] as string);
      return fixed === null ? line : `${m[1] as string}${fixed}`;
    })
    .join('\n');
}

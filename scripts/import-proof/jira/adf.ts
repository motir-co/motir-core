// Markdown → Atlassian Document Format (MOTIR-9331). Jira's v3 API accepts a
// description or a comment body only as ADF, and the fixture writes both in
// Markdown. Every Markdown node the fixture could use either has an ADF
// equivalent here or stops the load: nothing is dropped silently.
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

export interface AdfMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: AdfMark[];
  content?: AdfNode[];
}

export interface AdfDoc extends AdfNode {
  type: 'doc';
  version: 1;
  content: AdfNode[];
}

const parser = unified().use(remarkParse).use(remarkGfm);

// The parser's own node types, read off its result.
type Root = ReturnType<typeof parser.parse>;
type BlockNode = Root['children'][number];
type InlineNode = Extract<BlockNode, { type: 'paragraph' }>['children'][number];
type List = Extract<BlockNode, { type: 'list' }>;

const SIMPLE_MARKS = { strong: 'strong', emphasis: 'em', delete: 'strike' } as const;

function untranslatable(node: BlockNode | InlineNode): never {
  throw new Error(`Markdown node '${node.type}' has no ADF translation in this loader`);
}

function text(value: string, marks: AdfMark[]): AdfNode[] {
  if (value === '') return [];
  return [{ type: 'text', text: value, ...(marks.length > 0 ? { marks } : {}) }];
}

/** ADF lets a `code` mark stand beside a link and nothing else. */
function codeMarks(marks: AdfMark[]): AdfMark[] {
  const other = marks.find((mark) => mark.type !== 'link');
  if (other) throw new Error(`Inline code marked '${other.type}' has no ADF translation`);
  return [...marks, { type: 'code' }];
}

function inline(node: InlineNode, marks: AdfMark[]): AdfNode[] {
  switch (node.type) {
    case 'strong':
    case 'emphasis':
    case 'delete':
      return inlines(node, [...marks, { type: SIMPLE_MARKS[node.type] }]);
    case 'text':
      // A newline inside a Markdown paragraph is a space, not a line break.
      return text(node.value.replace(/\n/g, ' '), marks);
    case 'inlineCode':
      return text(node.value, codeMarks(marks));
    case 'break':
      return [{ type: 'hardBreak' }];
    case 'link':
      return inlines(node, [...marks, { type: 'link', attrs: { href: node.url } }]);
    default:
      return untranslatable(node);
  }
}

function inlines(node: { children: InlineNode[] }, marks: AdfMark[] = []): AdfNode[] {
  return node.children.flatMap((child) => inline(child, marks));
}

function list(node: List): AdfNode {
  const content = node.children.map((item) => {
    if (typeof item.checked === 'boolean') {
      throw new Error('A task-list checkbox has no ADF translation in this loader');
    }
    return { type: 'listItem', content: blocks(item) };
  });
  if (!node.ordered) return { type: 'bulletList', content };
  return { type: 'orderedList', attrs: { order: node.start ?? 1 }, content };
}

function block(node: BlockNode): AdfNode {
  switch (node.type) {
    case 'paragraph':
      return { type: 'paragraph', content: inlines(node) };
    case 'heading':
      return { type: 'heading', attrs: { level: node.depth }, content: inlines(node) };
    case 'list':
      return list(node);
    case 'code':
      return {
        type: 'codeBlock',
        ...(node.lang ? { attrs: { language: node.lang } } : {}),
        content: text(node.value, []),
      };
    case 'blockquote':
      return { type: 'blockquote', content: blocks(node) };
    case 'thematicBreak':
      return { type: 'rule' };
    default:
      return untranslatable(node);
  }
}

function blocks(node: { children: BlockNode[] }): AdfNode[] {
  return node.children.map(block);
}

/** The ADF document for a Markdown body, or null for an empty body. */
export function markdownToAdf(markdown: string): AdfDoc | null {
  if (markdown.trim() === '') return null;
  return { type: 'doc', version: 1, content: blocks(parser.parse(markdown)) };
}

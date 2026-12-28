import type { MotirClient, WorkItemDetail } from './client.js';

// WHAT A REPAIR MUST KEEP (Story MOTIR-13628 · MOTIR-13640) — the promises of the card
// under repair, read from its body and written into every repair prompt.
//
// ⚠️ THE PROMISES ARE IN THE PROMPT, NOT A TOOL CALL AWAY. The CLI writes its own repair
// prompts (`ciWatch.ts`); they used to name the card by key and title only, and a hosted
// repair may have no Motir tools at all, so an agent could make a check pass by changing a
// route or an answer the card promised without ever learning it was promised.
//
// ⚠️ A STORY'S PROMISES ARE ITS CHILDREN'S TOO. A story is repaired as one set of pull
// requests, and the contracts its children deliver are written on the children.

/** One card's own promises, each part as the card wrote it. An empty part was not on the card. */
export interface CardPromise {
  key: string;
  title: string | null;
  /** The text before the first section: what the card is for. */
  outcome: string[];
  criteria: string[];
  deliverables: string[];
}

/** The promises a repair works under. */
export interface CardPromises {
  /** The card under repair first, then every child of it that was not cancelled. */
  cards: CardPromise[];
  /** Cards that could not be read, or that did not fit — named, never dropped in silence. */
  unread: string[];
}

/** How much card text one prompt carries. The rest is named with its key. */
export const CARD_PROMISES_MAX_CHARS = 60_000;

const CRITERIA_TITLE = /acceptance\s+criteria/i;
const DELIVERABLES_TITLE = /^deliverables\s*:?$/i;

function trimBlank(lines: readonly string[]): string[] {
  const text = lines.join('\n').replace(/^(?:[ \t]*\n)+|\s+$/g, '');
  return text === '' ? [] : text.split('\n');
}

/**
 * The parts of a card's body a repair is held to. A section runs to the next heading of its
 * own level or above, and a `#` line inside a code fence is not a heading. A card whose body
 * has none of the sections is all outcome, so nothing it says is lost.
 */
export function promiseOf(
  key: string,
  title: string | null,
  md: string | null | undefined,
): CardPromise {
  const parts = {
    outcome: [] as string[],
    criteria: [] as string[],
    deliverables: [] as string[],
  };
  let current: keyof typeof parts | null = 'outcome';
  let level = Number.POSITIVE_INFINITY;
  let fenced = false;
  for (const line of (md ?? '').split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^(#{2,})\s+(.*?)\s*$/.exec(line);
    if (heading && heading[1]!.length <= level) {
      const name = heading[2]!;
      level = heading[1]!.length;
      current = CRITERIA_TITLE.test(name)
        ? 'criteria'
        : DELIVERABLES_TITLE.test(name)
          ? 'deliverables'
          : null;
      // An unnamed section is left by ANY heading, so a promise nested under it is found.
      if (current === null) level = Number.POSITIVE_INFINITY;
      continue;
    }
    if (current !== null) parts[current].push(line.trimEnd());
  }
  const criteria = trimBlank(parts.criteria);
  const deliverables = trimBlank(parts.deliverables);
  const sectioned = criteria.length > 0 || deliverables.length > 0;
  return {
    key,
    title,
    outcome: trimBlank(sectioned ? parts.outcome : (md ?? '').split('\n')),
    criteria,
    deliverables,
  };
}

/**
 * Read the promises of the card under repair and of every child it was built with.
 *
 * ⚠️ NEVER THROWS. The pull requests are open and a repair must not stop on a read: what
 * could not be read is named in the prompt instead. `detail` is a read the caller already
 * has (the CI watch polls the card), so that card is not read twice.
 */
export async function readCardPromises(
  client: Pick<MotirClient, 'getWorkItem'>,
  key: string,
  title: string | null,
  detail?: WorkItemDetail | null,
): Promise<CardPromises> {
  const read = async (of: string): Promise<WorkItemDetail | null> =>
    client.getWorkItem(of).catch(() => null);
  const own = detail ?? (await read(key));
  if (!own) return { cards: [], unread: [key] };

  const cards = [promiseOf(key, title, own.item?.descriptionMd)];
  const unread: string[] = [];
  for (const child of own.children ?? []) {
    if (child.status === 'cancelled') continue;
    const found = await read(child.identifier);
    if (found) cards.push(promiseOf(child.identifier, child.title, found.item?.descriptionMd));
    else unread.push(child.identifier);
  }
  return { cards, unread };
}

function quoted(name: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  return [`**${name}**`, '', ...lines.map((line) => (line === '' ? '>' : `> ${line}`)), ''];
}

function cardBlock(card: CardPromise): string[] {
  const heading = `### ${card.key}${card.title ? ` — ${card.title}` : ''}`;
  const body = [
    ...quoted('What it is for', card.outcome),
    ...quoted('Acceptance criteria', card.criteria),
    ...quoted('Deliverables', card.deliverables),
  ];
  return [heading, '', ...(body.length > 0 ? body : ['(This card has no text.)', ''])];
}

/**
 * The section every repair prompt carries: what the repair must keep, what it may leave,
 * when it stops, and the promises themselves.
 *
 * ⚠️ THE RULE IS THE RUN PROMPT'S (`HOW TO READ THE CARD` in motir-core's
 * `lib/dispatch/promptTemplate.ts`), narrowed to a repair: the outcome, the criteria and
 * the results and contracts in Deliverables bind; the Approach is direction; a file list is
 * a place to look. A repair that changes a promise is not a repair, so it stops.
 */
export function promiseSection(key: string, promises: CardPromises | null | undefined): string[] {
  const lines = [
    '## What the repair must keep',
    '',
    "**Keep the card's outcome, every acceptance criterion, and every result and contract in",
    'its Deliverables** — a route with its fields and answers, a name other work uses, a',
    'format, what a person sees. Other work may already rely on them. This holds for every',
    'card shown below.',
    '',
    '- **You may leave the Approach.** It is direction, not a promise.',
    '- **A file list under Deliverables is a place to look**, not a promise.',
    '- **STOP when only a changed promise would do it** — when a check can pass, or a finding or',
    '  a conflict can be settled, only by changing one of these. Do not change the promise, and',
    '  do not weaken the check. Push nothing for it, and say in your summary which check it is,',
    '  which promise it goes against and why no other fix works. A person decides.',
    '',
  ];
  const unread = [...(promises?.unread ?? (promises ? [] : [key]))];
  let used = 0;
  for (const card of promises?.cards ?? []) {
    const block = cardBlock(card);
    const size = block.join('\n').length;
    // The card under repair is shown whatever its size; it is the one the repair is of.
    if (used > 0 && used + size > CARD_PROMISES_MAX_CHARS) {
      unread.push(card.key);
      continue;
    }
    used += size;
    lines.push(...block);
  }
  if (unread.length > 0) {
    lines.push(
      `Not shown here: ${unread.join(', ')}. Read them with the \`get_work_item\` tool before you`,
      'change what they built. Without that tool, keep every route, name, format and message the',
      'branch ships, and say in your summary that you could not read them.',
      '',
    );
  }
  return lines;
}

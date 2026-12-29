import type { DeadLetterExportRowDTO, JobRunDlqDTO, JobRunFailure } from '@/lib/dto/jobs';
import { scrubSecrets } from '@/lib/fleetShards/scrubSecrets';

// What a dead letter looks like when it leaves the database as an EXPORT
// (MOTIR-13759): the record an operator reads, and keeps, before the row is
// deleted.
//
// ⚠️ A DEAD LETTER'S PAYLOAD CAN HOLD A LIVE CREDENTIAL. An `email.send` row
// carries the reset, confirm or invite link, or the sign-in code, in `data`, and
// the single-use token itself as `idempotencyKey`; `hosted-run/admit` carries the
// environment a container is given. The export goes to a terminal and usually to a
// file, so the payload is printed by an ALLOW-list: a field whose name is not
// known to be harmless prints as `[withheld]`, whatever it holds. A payload field
// somebody adds later is therefore withheld until it is named here.

export const WITHHELD = '[withheld]';

/** Payload fields printed under their own name: routing facts and small vocabularies. */
const PRINTED_KEYS: ReadonlySet<string> = new Set([
  'action',
  'attempt',
  'baseRef',
  'branch',
  'changedFields',
  'conclusion',
  'containerProvider',
  'defaultBranch',
  'effect',
  'environment',
  'generation',
  'headRef',
  'id',
  'identifier',
  'isEdit',
  'isReply',
  'kind',
  'model',
  'number',
  'openCodeModel',
  'provider',
  'pullRequestNumber',
  'reason',
  'ref',
  'refreshCause',
  'region',
  'repoFullName',
  'repoName',
  'repoOwner',
  'repoRef',
  'runAttempt',
  'size',
  'state',
  'subjectVersion',
  'template',
  'timeoutSeconds',
  'to',
  // Containers of printed fields. Any other nested object is withheld whole.
  'attribution',
  'handle',
  'resume',
  'session',
]);

/** Row ids, commit shas, instants and status keys, by how this codebase names them. */
const PRINTED_KEY_SUFFIX = /(?:Id|Ids|Sha|At|StatusKey)$/;

const isPrintedKey = (key: string): boolean =>
  PRINTED_KEYS.has(key) || PRINTED_KEY_SUFFIX.test(key);

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** A link: its scheme, any sign-in before the host, the host, and the rest. */
const LINK = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@"'<>]*@)?([^\s/?#"'<>]+)([/?#][^\s"'<>]*)?/gi;

/** Free text with each link cut to its host (a one-time token can sit in the path or
 *  the query, a password before the host) and every credential-shaped run removed. */
const scrubText = (text: string): string =>
  scrubSecrets(
    text.replace(
      LINK,
      (_link, scheme: string, host: string, rest: string | undefined) =>
        `${scheme}${host}${rest === undefined || rest === '/' ? '' : `/${WITHHELD}`}`,
    ),
  );

/** Every string in `value`, transformed; everything else as it is. */
function mapStrings(value: unknown, transform: (text: string) => string): unknown {
  if (typeof value === 'string') return transform(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, transform));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, transform)]),
    );
  }
  return value;
}

/** The payload as the export prints it; the text of what it withheld goes to `withheld`. */
function exportPayload(value: unknown, withheld: Set<string>): unknown {
  if (typeof value === 'string') return COMMIT_SHA.test(value) ? value : scrubText(value);
  if (Array.isArray(value)) return value.map((item) => exportPayload(item, withheld));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (isPrintedKey(key)) return [key, exportPayload(item, withheld)];
      // An absent value has nothing to hide, and "it was null" is a fact worth keeping.
      if (item === null) return [key, null];
      mapStrings(item, (text) => {
        withheld.add(text);
        return text;
      });
      return [key, WITHHELD];
    }),
  );
}

/** Shorter withheld text ("en", a first name's initial) is no credential. */
const MIN_WITHHELD_TEXT = 6;
/** A token lifted out of a withheld link: a long path segment or query value. */
const MIN_LINK_PART = 16;

/** What must not reappear in the failure: each withheld text, and a link's parts. */
function needlesOf(withheld: ReadonlySet<string>): string[] {
  const needles = new Set<string>();
  for (const text of withheld) {
    if (text.length >= MIN_WITHHELD_TEXT) needles.add(text);
    for (const part of text.split(/[/?&=#\s]+/)) {
      if (part.length >= MIN_LINK_PART) needles.add(part);
    }
  }
  // Longest first, so a link goes whole before the token inside it does.
  return [...needles].sort((a, b) => b.length - a.length);
}

/** One dead letter as the export prints it: no credential or one-time link. */
export function toDeadLetterExportRow(row: JobRunDlqDTO): DeadLetterExportRowDTO {
  const withheld = new Set<string>();
  const eventData = exportPayload(row.eventData, withheld);
  const needles = needlesOf(withheld);
  // A thrown error often quotes the payload it choked on.
  const failure = mapStrings(row.failure, (text) =>
    scrubText(needles.reduce((out, needle) => out.replaceAll(needle, WITHHELD), text)),
  ) as JobRunFailure;
  return {
    id: row.id,
    functionId: row.functionId,
    workspaceId: row.workspaceId,
    firstFailedAt: row.firstFailedAt,
    lastFailedAt: row.lastFailedAt,
    attempts: row.attempts,
    failure,
    eventName: row.eventName,
    eventData,
  };
}

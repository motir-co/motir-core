// The `app_change_turn` wire shape (Story MOTIR-9816 · MOTIR-13579) — what motir-core
// sends motir-ai for ONE turn of the Change conversation on a directly built app's
// build page, and what it reads back. Both sides spell the two the same: the request
// rides `context.appChange`, the answer `result.appChangeTurn`
// (motir-ai `src/jobs/handlers/appChangeTurn.ts`, `docs/contract.md` §2.3 / §3.2).
//
// ⚠️ THE ANSWER IS UNTRUSTED MODEL OUTPUT. motir-ai checks it before it returns it, and
// `parseAppChangeTurn` checks it again here: a job result is read through this parser
// or not at all, never cast.

/** One entity or screen of the app's stored manifest, as the model is shown it. */
export interface AppChangeManifestEntry {
  id: string;
  name: string;
  /** Repo-relative path of the file it was written to. */
  path: string;
}

export type AppChangeThreadRole = 'person' | 'motir';

/** `context.appChange` — the whole turn's input, re-sent every turn. */
export interface AppChangeTurnContext {
  /** Context for the model only; never put to the person. */
  hostingUseCase: string;
  manifest: { entities: AppChangeManifestEntry[]; screens: AppChangeManifestEntry[] };
  /** What a direct change may write and what it may not, from the copy's own contract. */
  extensionPoints: { allowed: string[]; offLimits: string[] };
  turns: { role: AppChangeThreadRole; text: string }[];
}

export const APP_CHANGE_TURN_KINDS = [
  'clarifying_question',
  'change_summary',
  'change_scope_refusal',
] as const;
export type AppChangeTurnKind = (typeof APP_CHANGE_TURN_KINDS)[number];

/** One plain question back, with the answers that settle it in one press. */
export interface AppChangeQuestion {
  text: string;
  suggestedAnswers: string[];
}

/** `result.appChangeTurn` — exactly one of the three kinds, only its own fields filled. */
export type AppChangeTurnResult =
  | { kind: 'clarifying_question'; questions: AppChangeQuestion[] }
  | { kind: 'change_summary'; summary: string }
  | { kind: 'change_scope_refusal'; outOfScope: string[]; refusal: string };

/** The bounds motir-ai's parser enforces; a result past one is not its output. */
export const APP_CHANGE_QUESTIONS_MAX = 3;
export const APP_CHANGE_SUGGESTED_ANSWERS_MAX = 4;
export const APP_CHANGE_OUT_OF_SCOPE_MAX = 8;
/** The longest turn the model is shown, and so the longest a person may send. */
export const APP_CHANGE_TURN_MAX = 4_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function text(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

/** A non-empty list of at most `max` entries, each read by `read`; null on any miss. */
function list<T>(raw: unknown, max: number, read: (entry: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) return null;
  const out: T[] = [];
  for (const entry of raw) {
    const value = read(entry);
    if (value === null) return null;
    out.push(value);
  }
  return out;
}

function question(raw: unknown): AppChangeQuestion | null {
  if (!isRecord(raw)) return null;
  const questionText = text(raw['text']);
  if (questionText === null) return null;
  const answers = raw['suggestedAnswers'];
  if (answers === undefined || answers === null)
    return { text: questionText, suggestedAnswers: [] };
  if (!Array.isArray(answers)) return null;
  if (answers.length === 0) return { text: questionText, suggestedAnswers: [] };
  const suggestedAnswers = list(answers, APP_CHANGE_SUGGESTED_ANSWERS_MAX, text);
  return suggestedAnswers === null ? null : { text: questionText, suggestedAnswers };
}

/**
 * Read a job's `result.appChangeTurn`. Answers the typed turn, or null when the value
 * is not one of the three kinds with that kind's own fields: a null is "the job
 * succeeded with nothing usable", which the settle reports as a failed turn.
 */
export function parseAppChangeTurn(raw: unknown): AppChangeTurnResult | null {
  if (!isRecord(raw)) return null;
  if (raw['kind'] === 'clarifying_question') {
    const questions = list(raw['questions'], APP_CHANGE_QUESTIONS_MAX, question);
    return questions === null ? null : { kind: 'clarifying_question', questions };
  }
  if (raw['kind'] === 'change_summary') {
    const summary = text(raw['summary']);
    return summary === null ? null : { kind: 'change_summary', summary };
  }
  if (raw['kind'] === 'change_scope_refusal') {
    const outOfScope = list(raw['outOfScope'], APP_CHANGE_OUT_OF_SCOPE_MAX, text);
    const refusal = text(raw['refusal']);
    if (outOfScope === null || refusal === null) return null;
    return { kind: 'change_scope_refusal', outOfScope, refusal };
  }
  return null;
}

// Row → DTO mappers for the Change conversation's thread (Story MOTIR-9816 ·
// MOTIR-13579). The turn's `detail` column is JSON the service wrote; it is still read
// defensively, so a row of another shape maps to an empty list, never a thrown read.

import type { DirectChangeThread, DirectChangeTurn } from '@/generated/prisma/client';
import type {
  DirectChangeQuestionDto,
  DirectChangeThreadDto,
  DirectChangeTurnDto,
} from '@/lib/dto/directChangeThread';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const strings = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];

function questionsOf(detail: unknown): DirectChangeQuestionDto[] {
  if (!Array.isArray(detail)) return [];
  return detail.flatMap((entry) =>
    isRecord(entry) && typeof entry['text'] === 'string'
      ? [{ text: entry['text'], suggestedAnswers: strings(entry['suggestedAnswers']) }]
      : [],
  );
}

export function toDirectChangeTurnDto(row: DirectChangeTurn): DirectChangeTurnDto {
  return {
    id: row.id,
    sequenceNumber: row.seq,
    role: row.role,
    kind: row.kind,
    text: row.text,
    questions: row.kind === 'clarifying_question' ? questionsOf(row.detail) : [],
    outOfScope: row.kind === 'change_scope_refusal' ? strings(row.detail) : [],
    jobId: row.jobId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The thread with its turns in sequence order; an app with no thread yet has none. */
export function toDirectChangeThreadDto(
  thread: DirectChangeThread | null,
  turns: DirectChangeTurn[],
): DirectChangeThreadDto {
  return {
    id: thread?.id ?? null,
    turns: [...turns].sort((a, b) => a.seq - b.seq).map(toDirectChangeTurnDto),
  };
}

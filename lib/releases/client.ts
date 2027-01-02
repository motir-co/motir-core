import type {
  CreateReleaseInput,
  CreateReleaseWithCardsInput,
  ProjectReleaseDto,
  ReleasePageDto,
  UpdateReleaseInput,
} from '@/lib/dto/releases';
import { cardRefusalOf, type CardReleaseRefusal } from '@/lib/releases/cardReleaseClient';

// The Releases page's thin client over the project's releases routes (Story MOTIR-7138 ·
// MOTIR-13855). Browser-safe: it imports types only. Each call answers a result rather
// than throwing, and a refusal comes back as the typed code, so the page draws its own
// sentence and never the server's.

export type ReleaseRefusal =
  | { kind: 'versionTaken'; version: string }
  | { kind: 'released' }
  /** About the cards a create brings along (MOTIR-13916). */
  | Extract<CardReleaseRefusal, { kind: 'notOpen' | 'cardDone' | 'moveUnconfirmed' | 'cardGone' }>
  /** A delete that made no choice for the release's cards (MOTIR-13922). */
  | { kind: 'hasCards'; cardCount: number }
  /**
   * A typed refusal the room has no sentence for: the same attempt is refused again. With a
   * `missingReleaseId` when a release is not there, be it the one written or one it names.
   */
  | { kind: 'refused'; missingReleaseId?: string }
  /** Nothing answered, or the server failed: a second attempt could succeed. */
  | { kind: 'failed' };

export type ReleaseResult<T> = { ok: true; data: T } | { ok: false; refusal: ReleaseRefusal };

const FAILED = { ok: false, refusal: { kind: 'failed' } } as const;

async function refusalOf(res: Response): Promise<ReleaseRefusal> {
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body?.code !== 'string' || res.status >= 500) return { kind: 'failed' };
  if (body.code === 'RELEASE_VERSION_TAKEN' && typeof body.version === 'string') {
    return { kind: 'versionTaken', version: body.version };
  }
  if (body.code === 'RELEASE_ALREADY_RELEASED') return { kind: 'released' };
  if (body.code === 'RELEASE_HAS_CARDS' && typeof body.cardCount === 'number') {
    return { kind: 'hasCards', cardCount: body.cardCount };
  }
  if (body.code === 'RELEASE_NOT_FOUND' && typeof body.releaseId === 'string') {
    return { kind: 'refused', missingReleaseId: body.releaseId };
  }
  const about = cardRefusalOf(res, body);
  switch (about.kind) {
    case 'notOpen':
    case 'cardDone':
    case 'moveUnconfirmed':
    case 'cardGone':
      return about;
    default:
      return { kind: 'refused' };
  }
}

async function call<T>(
  projectKey: string,
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  body?: unknown,
): Promise<ReleaseResult<T>> {
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectKey)}/releases${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) return { ok: false, refusal: await refusalOf(res) };
    return { ok: true, data: (res.status === 204 ? null : await res.json()) as T };
  } catch {
    return FAILED;
  }
}

const at = (releaseId: string) => `/${encodeURIComponent(releaseId)}`;

export const releasesClient = {
  async list(projectKey: string): Promise<ReleaseResult<ProjectReleaseDto[]>> {
    const result = await call<{ releases: ProjectReleaseDto[] }>(projectKey, '', 'GET');
    if (!result.ok) return result;
    return Array.isArray(result.data?.releases) ? { ok: true, data: result.data.releases } : FAILED;
  },
  /** A release with one page of its cards. */
  read: (projectKey: string, releaseId: string, page: number) =>
    call<ReleasePageDto>(projectKey, `${at(releaseId)}?page=${page}`, 'GET'),
  create: (projectKey: string, input: CreateReleaseInput | CreateReleaseWithCardsInput) =>
    call<ProjectReleaseDto>(projectKey, '', 'POST', input),
  update: (projectKey: string, releaseId: string, input: UpdateReleaseInput) =>
    call<ProjectReleaseDto>(projectKey, at(releaseId), 'PATCH', input),
  /** `moveCardsTo` is where its cards go, or null for none. Left out, no choice is made. */
  remove: (projectKey: string, releaseId: string, moveCardsTo?: string | null) =>
    call<null>(
      projectKey,
      at(releaseId),
      'DELETE',
      moveCardsTo === undefined ? undefined : { moveCardsTo },
    ),
};

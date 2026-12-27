import type { ApplicationAccessDto } from '@/lib/dto/applicationAccess';
import type { ApplicationAccess } from '@/lib/publicAddresses/applicationAccess';

// The Access place's thin client over the access route (Story MOTIR-9817 ·
// MOTIR-13610): the read (`GET …/repositories/[rowId]/production/access`) and the
// write (`PUT`, the same path). Browser-safe: it imports types only. Each call answers
// a result rather than throwing, and a failure carries no reason, because the place has
// one sentence for a failed read and one for a failed write. An answer that is not an
// access is a failure too, so a value is never guessed.

export type ApplicationAccessResult =
  | { readonly ok: true; readonly data: ApplicationAccessDto }
  | { readonly ok: false };

const FAILED: ApplicationAccessResult = { ok: false };
const JSON_ACCEPT = { accept: 'application/json' };

function accessUrl(projectKey: string, repositoryId: string): string {
  return (
    `/api/projects/${encodeURIComponent(projectKey)}/repositories/` +
    `${encodeURIComponent(repositoryId)}/production/access`
  );
}

/** The answer as an access, or null when it is not one. */
function accessDtoOf(body: unknown): ApplicationAccessDto | null {
  if (typeof body !== 'object' || body === null) return null;
  const { access, editable } = body as Record<string, unknown>;
  if (typeof editable !== 'boolean') return null;
  if (access !== null && access !== 'members_only' && access !== 'public') return null;
  return { access, editable };
}

async function call(url: string, init: RequestInit): Promise<ApplicationAccessResult> {
  try {
    const res = await fetch(url, init);
    if (!res.ok) return FAILED;
    const data = accessDtoOf(await res.json());
    return data ? { ok: true, data } : FAILED;
  } catch {
    return FAILED;
  }
}

export const applicationAccessClient = {
  /** Who may open the application, and whether the viewer may change it. */
  read(projectKey: string, repositoryId: string): Promise<ApplicationAccessResult> {
    return call(accessUrl(projectKey, repositoryId), { headers: JSON_ACCEPT });
  },

  /** Store who may open the application; answers what is stored now. */
  write(
    projectKey: string,
    repositoryId: string,
    access: ApplicationAccess,
  ): Promise<ApplicationAccessResult> {
    return call(accessUrl(projectKey, repositoryId), {
      method: 'PUT',
      headers: { ...JSON_ACCEPT, 'content-type': 'application/json' },
      body: JSON.stringify({ access }),
    });
  },
};

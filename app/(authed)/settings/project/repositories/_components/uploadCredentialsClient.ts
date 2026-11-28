import type {
  MintedScipUploadCredentialDto,
  RevokedScipUploadCredentialDto,
  ScipUploadCredentialDto,
} from '@/lib/dto/scipUploadCredentials';

// THE WIRE OF AN IMPORTED REPOSITORY'S SCIP UPLOAD CREDENTIALS (Story MOTIR-12262 ·
// MOTIR-12340; design `design/repository-set/design-notes.md` §20) — the two core
// routes under `/api/projects/[key]/repositories/[rowId]/scip-upload-credentials`,
// read with plain `fetch` as the rest of the room is (`awsHandoverClient.ts`).
//
// Every answer is either the route's value or its refusal, `{ code, retryable }`;
// nothing here throws for a refusal, so the dialog renders it in place. A network
// failure is a refusal with no code, retryable, because trying again can change it.
//
// ⚠️ THE MINTED TOKEN PASSES THROUGH HERE AND IS KEPT NOWHERE. This module holds no
// state: the mint's answer goes straight back to its caller, which hands it to the
// show-once panel and nobody else (§20.13).

/** What a call answered: its value, or the refusal's code and whether to retry. */
export type UploadCredentialAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; code: string | null; retryable: boolean };

const base = (projectKey: string, rowId: string) =>
  `/api/projects/${encodeURIComponent(projectKey)}/repositories/${encodeURIComponent(rowId)}/scip-upload-credentials`;

async function call<T>(
  url: string,
  init: RequestInit | undefined,
  read: (body: unknown) => T | null,
): Promise<UploadCredentialAnswer<T>> {
  let res: Response;
  try {
    res = await fetch(url, { cache: 'no-store', ...init });
  } catch {
    return { ok: false, code: null, retryable: true };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.ok) {
    const value = read(body);
    if (value !== null) return { ok: true, value };
    return { ok: false, code: null, retryable: false };
  }
  return {
    ok: false,
    code: typeof body?.['code'] === 'string' ? body['code'] : null,
    retryable: body?.['retryable'] === true,
  };
}

const listOf = (body: unknown): ScipUploadCredentialDto[] | null => {
  const credentials = (body as { credentials?: unknown } | null)?.credentials;
  return Array.isArray(credentials) ? (credentials as ScipUploadCredentialDto[]) : null;
};

const mintedOf = (body: unknown): MintedScipUploadCredentialDto | null => {
  const b = body as Partial<MintedScipUploadCredentialDto> | null;
  return b && typeof b.token === 'string' && typeof b.credentialId === 'string'
    ? (b as MintedScipUploadCredentialDto)
    : null;
};

const revokedOf = (body: unknown): RevokedScipUploadCredentialDto | null => {
  const b = body as Partial<RevokedScipUploadCredentialDto> | null;
  return b && typeof b.credentialId === 'string' && typeof b.revoked === 'boolean'
    ? (b as RevokedScipUploadCredentialDto)
    : null;
};

export const uploadCredentialsClient = {
  list: (projectKey: string, rowId: string) => call(base(projectKey, rowId), undefined, listOf),
  mint: (projectKey: string, rowId: string, name: string) =>
    call(
      base(projectKey, rowId),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      },
      mintedOf,
    ),
  revoke: (projectKey: string, rowId: string, credentialId: string) =>
    call(
      `${base(projectKey, rowId)}/${encodeURIComponent(credentialId)}/revoke`,
      { method: 'POST' },
      revokedOf,
    ),
};

/** The refusal sentence a mint answer selects (§20.6), or null for the generic one. */
export type MintRefusal = 'notRegistered' | 'limit' | 'unavailable';

export function mintRefusalOf(code: string | null, retryable: boolean): MintRefusal | null {
  if (code === 'codegraph_repository_not_registered') return 'notRegistered';
  if (code === 'upload_credential_limit_reached') return 'limit';
  if (code === 'codegraph_unavailable' || (code === null && retryable)) return 'unavailable';
  return null;
}

/** The longest credential name motir-ai accepts (its `MAX_UPLOAD_CREDENTIAL_NAME_LENGTH`). */
export const MAX_CREDENTIAL_NAME_LENGTH = 200;

/** The most live credentials motir-ai lets one repository hold (contract §5). */
export const LIVE_CREDENTIAL_LIMIT = 5;

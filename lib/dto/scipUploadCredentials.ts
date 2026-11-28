// The Repositories room's SCIP upload credentials on an IMPORTED repository (Story
// MOTIR-12262 · MOTIR-12339). The fields are motir-ai's (MOTIR-12337). A Motir-hosted
// repository's credential is generated and maintained internally (MOTIR-12357) and
// is never answered to a person.

/** One credential of a repository, as the room lists it. Never its token. */
export interface ScipUploadCredentialDto {
  credentialId: string;
  name: string;
  /** The token's first characters, safe to show. */
  displayPrefix: string;
  /** ISO-8601. */
  createdAt: string;
  /** ISO-8601, or null while the credential is live. */
  revokedAt: string | null;
}

/** A credential a person just minted on an IMPORTED repository — the only answer
 *  that carries its token, ONCE. A hosted repository's mint is refused. */
export interface MintedScipUploadCredentialDto extends ScipUploadCredentialDto {
  token: string;
  /** The code graph's repository id, the CI job's second value. */
  repositoryId: string;
  /** The code graph's public upload host, the CI job's third value. */
  uploadUrl: string;
}

/** A revoke's answer. `revoked: false` is a repeat. */
export interface RevokedScipUploadCredentialDto {
  credentialId: string;
  revoked: boolean;
}

import { createHash } from 'node:crypto';

/**
 * The provider's hash of a stored token (`storeTokens: "hashed"`): SHA-256,
 * base64url without padding. Mirrored here because the lookups are Motir's: the
 * MCP gate (`oauthConnectionsService.resolveAccessToken`) and the gateway
 * website's door (`gatewayAccountService`, MOTIR-12642) both hash a bearer this
 * way before probing `oauth_access_token.token`.
 */
export function providerTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('base64url');
}

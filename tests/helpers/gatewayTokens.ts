import { randomBytes } from 'node:crypto';
import { GATEWAY_SITE_CLIENT_ID, gatewayResourceUrl } from '@/lib/oauth/config';
import {
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import { providerTokenHash } from '@/lib/oauth/tokenHash';
import { adminDb } from './adminDb';

// Stored gateway access tokens for the `/api/gateway` door's suites (Story
// MOTIR-12632 · Subtask MOTIR-12642). A row is written the way the provider
// stores one (`storeTokens: "hashed"`), so the door is tested against exactly
// what it reads; issuing a token through the real exchange is MOTIR-12640's
// suite and the story's integration suite.

export const GATEWAY_TEST_ORIGIN = 'https://gateway.example';
export const GATEWAY_TEST_SECRET = 'gateway-secret-0123456789abcdef0123456789';

/** Set both gateway variables exactly; `undefined` unsets one. */
export function setGatewayEnv(secret: string | undefined, origin: string | undefined): void {
  if (secret === undefined) delete process.env[GATEWAY_SITE_CLIENT_SECRET_ENV];
  else process.env[GATEWAY_SITE_CLIENT_SECRET_ENV] = secret;
  if (origin === undefined) delete process.env[GATEWAY_SITE_ORIGIN_ENV];
  else process.env[GATEWAY_SITE_ORIGIN_ENV] = origin;
}

/** Configure the gateway website with the test secret and origin. */
export function configureGateway(): void {
  setGatewayEnv(GATEWAY_TEST_SECRET, GATEWAY_TEST_ORIGIN);
}

/** The client rows a stored token needs (its foreign key): the gateway's and one other. */
export async function seedOAuthClients(): Promise<void> {
  for (const clientId of [GATEWAY_SITE_CLIENT_ID, OTHER_CLIENT_ID]) {
    await adminDb.oauthClient.upsert({
      where: { clientId },
      update: {},
      create: { clientId, redirectUris: [`${GATEWAY_TEST_ORIGIN}/cb`] },
    });
  }
}

export const OTHER_CLIENT_ID = 'some-mcp-client';

export interface StoredTokenOptions {
  clientId?: string;
  resources?: string[];
  expiresAt?: Date;
  revoked?: Date | null;
  referenceId?: string | null;
  userId?: string | null;
}

/** Store an access token for `userId` and return its plaintext bearer. */
export async function storeGatewayToken(
  userId: string,
  opts: StoredTokenOptions = {},
): Promise<string> {
  const bearer = randomBytes(32).toString('base64url');
  await adminDb.oauthAccessToken.create({
    data: {
      token: providerTokenHash(bearer),
      clientId: opts.clientId ?? GATEWAY_SITE_CLIENT_ID,
      userId: opts.userId === undefined ? userId : opts.userId,
      referenceId: opts.referenceId ?? null,
      resources: opts.resources ?? [gatewayResourceUrl()],
      expiresAt: opts.expiresAt ?? new Date(Date.now() + 3600_000),
      revoked: opts.revoked ?? null,
      scopes: ['offline_access'],
    },
  });
  return bearer;
}

/** A request carrying `bearer` the way the gateway's server sends it. */
export function gatewayRequest(url: string, bearer?: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (bearer !== undefined) headers.set('authorization', `Bearer ${bearer}`);
  return new Request(url, { ...init, headers });
}

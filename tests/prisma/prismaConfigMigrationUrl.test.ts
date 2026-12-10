import { afterEach, describe, expect, it, vi } from 'vitest';

// MOTIR-12708 — migrations connect to the DIRECT address. `prisma migrate`
// takes its URL from `prisma.config.ts`, which reads `DATABASE_URL_UNPOOLED`
// first: behind RDS Proxy, `DATABASE_URL` is the proxy, and a migration's
// session-level work (its advisory lock, long DDL, the statements Prisma
// prepares) would pin a proxied session or not survive one. Unset — local
// Postgres, CI — the one URL serves both.

// The config loads `.env` itself; a developer's `.env` must not decide the case.
vi.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));

async function migrationUrl(): Promise<string | undefined> {
  vi.resetModules();
  const { default: config } = (await import('../../prisma.config')) as {
    default: { datasource?: { url?: string } };
  };
  return config.datasource?.url;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the migration datasource', () => {
  it('is DATABASE_URL_UNPOOLED when it is set', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://app@proxy.example:5432/motir');
    vi.stubEnv('DATABASE_URL_UNPOOLED', 'postgresql://app@direct.example:5432/motir');
    expect(await migrationUrl()).toBe('postgresql://app@direct.example:5432/motir');
  });

  it('falls back to DATABASE_URL when it is not', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://app@localhost:5432/motir');
    vi.stubEnv('DATABASE_URL_UNPOOLED', undefined);
    expect(await migrationUrl()).toBe('postgresql://app@localhost:5432/motir');
  });
});

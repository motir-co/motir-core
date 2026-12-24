import { resolveBaseUrlTrimmed } from '@/lib/baseUrl';

/** Motir's page for an app it took down at its expiry (MOTIR-13398). */
export const EXPIRED_APP_PATH = '/expired';

/** Where a visitor of an expired app's address is sent: Motir's own page, naming the host. */
export function expiredAppPageUrl(host: string): string {
  return `${resolveBaseUrlTrimmed()}${EXPIRED_APP_PATH}?${new URLSearchParams({ host })}`;
}

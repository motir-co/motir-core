/**
 * Every time on a Code page row: the service's own timestamp, ABSOLUTE, at the
 * locale's medium date and short time (design/code-context §18.4, reused by §19).
 * Never relative — "5 minutes ago" would read so for ever on a page nobody reloads.
 * Pinned to UTC, the zone every absolute time on the app renders in
 * (`i18n/request.ts`), so the server and the browser format it alike.
 */
export function formatCodeTime(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(iso));
}

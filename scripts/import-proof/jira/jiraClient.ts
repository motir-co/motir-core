// A thin Jira Cloud client (MOTIR-9331): Basic auth over `/rest/api/3` and
// `/rest/agile/1.0`, one instance per credential. It retries only a 429, which
// Jira answers before doing anything, so a retried write cannot create twice.
// No message it builds carries the token.

export interface JiraCredential {
  email: string;
  token: string;
}

export interface JiraClientOptions {
  site: string;
  credential: JiraCredential;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** A Jira answer that was not a success. */
export class JiraApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    request: string,
  ) {
    super(`Jira answered ${status} to ${request}: ${body || '(empty body)'}`);
    this.name = 'JiraApiError';
  }
}

const MAX_ATTEMPTS = 6;
const REQUEST_TIMEOUT_MS = 60_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `Retry-After` in milliseconds (seconds or an HTTP date), else a doubling wait. */
export function retryDelayMs(header: string | null, attempt: number, now = Date.now()): number {
  if (header?.trim()) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  return 1000 * 2 ** attempt;
}

export class JiraClient {
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: JiraClientOptions) {
    const { email, token } = options.credential;
    this.authorization = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
  }

  get<T>(path: string): Promise<T> {
    return this.send<T>('GET', path, {});
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>('POST', path, this.json(body));
  }

  put<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>('PUT', path, this.json(body));
  }

  /** Upload one file; the header is Jira's opt-out of its browser form check. */
  upload<T>(path: string, filename: string, contentType: string, bytes: Buffer): Promise<T> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: contentType }), filename);
    return this.send<T>('POST', path, {
      body: form,
      headers: { 'X-Atlassian-Token': 'no-check' },
    });
  }

  private json(body: unknown): { body: string; headers: Record<string, string> } {
    return { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } };
  }

  private async send<T>(
    method: string,
    path: string,
    init: { body?: BodyInit; headers?: Record<string, string> },
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchImpl(`${this.options.site}${path}`, {
        method,
        body: init.body,
        headers: {
          Accept: 'application/json',
          ...init.headers,
          Authorization: this.authorization,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      if (response.ok) return (text === '' ? undefined : JSON.parse(text)) as T;
      if (response.status === 429 && attempt + 1 < MAX_ATTEMPTS) {
        await this.sleep(retryDelayMs(response.headers.get('retry-after'), attempt));
        continue;
      }
      throw new JiraApiError(response.status, this.redact(text), `${method} ${path}`);
    }
  }

  /** Strip the credential from a body, should a proxy or Jira ever echo it. */
  private redact(body: string): string {
    return body
      .replaceAll(this.options.credential.token, '[redacted]')
      .replaceAll(this.authorization.slice('Basic '.length), '[redacted]');
  }
}

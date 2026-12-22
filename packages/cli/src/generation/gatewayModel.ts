// The one model call the generator makes, through the gateway's app lane on the
// per-app token (MOTIR-13152). It reads the models the key may call and sends
// one of them — no model name is pinned here — then posts a single non-streaming
// chat completion. A refusal for an exhausted budget is an outcome; every other
// failure is a typed error. One call, no retry.

import { DomainDesignError } from './domainDesignErrors.js';

/** The gateway's OpenAI-compatible routes, as the starter's own client uses them. */
export const CHAT_COMPLETIONS_PATH = '/v1/chat/completions';
export const MODELS_PATH = '/v1/models';

const DEFAULT_TIMEOUT_MS = 120_000;
const OUT_OF_CREDITS_CODE = 'motir_out_of_credits';

export interface GatewayModelRequest {
  baseUrl: string;
  token: string;
  system: string;
  user: string;
}

export type GatewayModelAnswer =
  | { outcome: 'reply'; content: string }
  | { outcome: 'no_credit'; reason: string };

export type GatewayModelCall = (request: GatewayModelRequest) => Promise<GatewayModelAnswer>;

export interface GatewayModelOptions {
  /** Injectable for tests; defaults to Node's global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function unavailable(error: unknown): DomainDesignError {
  const detail = error instanceof Error ? error.message : String(error);
  return new DomainDesignError(
    'gateway_unavailable',
    `The model gateway could not be reached: ${detail}`,
    { cause: error },
  );
}

async function send(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw unavailable(error);
  }
}

/** The gateway's `{ error: { code, message } }` body, when it sent one. */
function errorCode(raw: string): string | null {
  try {
    const body = JSON.parse(raw) as { error?: { code?: unknown } };
    return typeof body.error?.code === 'string' ? body.error.code : null;
  } catch {
    return null;
  }
}

function refused(status: number, raw: string): DomainDesignError {
  const code = errorCode(raw);
  return new DomainDesignError(
    'gateway_refused',
    `The model gateway refused the request (HTTP ${status}${code ? `, ${code}` : ''}).`,
  );
}

async function firstAllowedModel(
  doFetch: typeof fetch,
  base: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<string> {
  const response = await send(
    doFetch,
    `${base}${MODELS_PATH}`,
    { method: 'GET', headers },
    timeoutMs,
  );
  const raw = await response.text();
  if (!response.ok) throw refused(response.status, raw);
  let ids: unknown[] = [];
  try {
    ids = ((JSON.parse(raw) as { data?: { id?: unknown }[] }).data ?? []).map((model) => model.id);
  } catch {
    // An unreadable list is treated as an empty one, refused just below.
  }
  const first = ids.find((id): id is string => typeof id === 'string' && id !== '');
  if (first === undefined) {
    throw new DomainDesignError(
      'gateway_not_configured',
      'The per-app key is not allowed to call any model.',
    );
  }
  return first;
}

function replyContent(raw: string): string {
  try {
    const content = (JSON.parse(raw) as { choices?: { message?: { content?: unknown } }[] })
      .choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim() !== '') return content;
  } catch {
    // Falls through to the refusal below.
  }
  throw new DomainDesignError('invalid_reply', 'The model gateway answered with no reply text.');
}

export function createGatewayModelCall(options: GatewayModelOptions = {}): GatewayModelCall {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async ({ baseUrl, token, system, user }) => {
    const base = baseUrl.trim().replace(/\/+$/, '');
    if (base === '') {
      throw new DomainDesignError('gateway_not_configured', 'The model gateway address is blank.');
    }
    if (token.trim() === '') {
      throw new DomainDesignError('gateway_not_configured', 'The per-app token is blank.');
    }
    const headers = { Authorization: `Bearer ${token}` };
    const model = await firstAllowedModel(doFetch, base, headers, timeoutMs);
    const body = JSON.stringify({
      model,
      stream: false,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    });
    const response = await send(
      doFetch,
      `${base}${CHAT_COMPLETIONS_PATH}`,
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body },
      timeoutMs,
    );
    const raw = await response.text();
    if (response.status === 429 && errorCode(raw) === OUT_OF_CREDITS_CODE) {
      return {
        outcome: 'no_credit',
        reason: 'The credit available for building this app has run out.',
      };
    }
    if (!response.ok) throw refused(response.status, raw);
    return { outcome: 'reply', content: replyContent(raw) };
  };
}

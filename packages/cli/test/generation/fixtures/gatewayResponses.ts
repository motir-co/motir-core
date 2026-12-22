// Gateway answer fixtures for the model-call tests (MOTIR-13152): small
// constructors of `Response`s, so a stubbed fetch never touches the network.

import { asText, validReply } from './domainReplies.js';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export const modelsList = (...ids: string[]): Response => json({ data: ids.map((id) => ({ id })) });

export const completion = (content: unknown = asText(validReply)): Response =>
  json({ choices: [{ message: { content } }] });

export const outOfCredits = (): Response =>
  json({ error: { code: 'motir_out_of_credits', message: 'No credit left.' } }, 429);

export const otherRateLimit = (): Response =>
  json({ error: { code: 'rate_limit_exceeded', message: 'Slow down.' } }, 429);

export const unreadable429 = (): Response => new Response('Too many requests', { status: 429 });

export const serviceUnavailable = (): Response => new Response('upstream down', { status: 503 });

export const notJsonOk = (): Response => new Response('<html>oops</html>', { status: 200 });

export const networkFailure = (): never => {
  throw new TypeError('fetch failed');
};

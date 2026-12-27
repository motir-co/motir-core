import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ADMISSION_TTL_MS, safeReturnPath, type GateRefusal } from '@/lib/preview/gate';

// THE APP GATE's admission (Story MOTIR-9817 · Subtask MOTIR-13613), as pure functions.
//
// A members-only application at its motir.site address sends a visitor with no gate
// cookie to `app.motir.co/app-access`. Whoever belongs to the workspace that owns the
// application gets a signed, single-use ADMISSION and is sent to
// `https://<host>/__motir/app-auth?token=…`, where the host contract consumes it and the
// edge sets the gate cookie.
//
// The signing key, the 60-second life, the return-path rule and the cookie itself are the
// preview gate's (`lib/preview/gate.ts`). What is this file's own is the PURPOSE the
// admission is signed under, so a preview's admission is never an application's or the
// reverse, and the return path INSIDE the signed payload: the host contract is handed the
// token alone, so nothing unsigned decides where the browser lands.

/** Where the app gate's door lives on app.motir.co. */
export const APP_ACCESS_PATH = '/app-access';
/** The app host's one Motir-owned path: where an admission is consumed. */
export const APP_AUTH_PATH = '/__motir/app-auth';

const PURPOSE = 'app-admission';

/** What an app admission says: who was let in, to which host, once, until when, to where. */
export interface AppAdmission {
  readonly host: string;
  /** The admitted user — carried into the cookie for the record, never a session. */
  readonly sub: string;
  /** The admission's id; recorded as consumed so it works once. */
  readonly jti: string;
  /** Expiry, ms since the epoch. */
  readonly exp: number;
  /** The path the visitor asked for, already made safe. */
  readonly returnPath: string;
}

function macOf(key: string, body: string): Buffer {
  return createHmac('sha256', key).update(`${PURPOSE}.${body}`).digest();
}

/** Mint an admission for `sub` to `host`, valid for {@link ADMISSION_TTL_MS}. */
export function mintAppAdmission(
  input: { host: string; sub: string; returnPath: string },
  key: string,
  now: Date = new Date(),
): { token: string; admission: AppAdmission } {
  const admission: AppAdmission = {
    host: input.host,
    sub: input.sub,
    jti: randomUUID(),
    exp: now.getTime() + ADMISSION_TTL_MS,
    returnPath: safeReturnPath(input.returnPath),
  };
  const body = Buffer.from(JSON.stringify(admission)).toString('base64url');
  return { token: `${body}.${macOf(key, body).toString('base64url')}`, admission };
}

/** The signed payload as an admission, or null when it is not one. */
function admissionOf(body: string): AppAdmission | null {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof payload !== 'object' || payload === null) return null;
  const { host, sub, jti, exp, returnPath } = payload as Record<string, unknown>;
  if (typeof host !== 'string' || typeof sub !== 'string' || typeof jti !== 'string') return null;
  if (typeof exp !== 'number' || typeof returnPath !== 'string') return null;
  return { host, sub, jti, exp, returnPath: safeReturnPath(returnPath) };
}

/** Verify an admission FOR THIS HOST; the caller still consumes its `jti`. */
export function verifyAppAdmission(
  token: string | null | undefined,
  host: string,
  key: string,
  now: Date = new Date(),
): { ok: true; admission: AppAdmission } | { ok: false; refusal: GateRefusal } {
  const [body, signature, ...rest] = (token ?? '').split('.');
  if (!body || !signature || rest.length > 0) return { ok: false, refusal: 'malformed' };
  const given = Buffer.from(signature, 'base64url');
  const expected = macOf(key, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, refusal: 'tampered' };
  }
  const admission = admissionOf(body);
  if (!admission) return { ok: false, refusal: 'malformed' };
  if (admission.host !== host) return { ok: false, refusal: 'other_host' };
  if (admission.exp <= now.getTime()) return { ok: false, refusal: 'expired' };
  return { ok: true, admission };
}

import {
  parseApplicationAccess,
  type ApplicationAccess,
} from '@/lib/publicAddresses/applicationAccess';
import { InvalidApplicationAccessError } from './errors';

/**
 * The access a `PUT …/production/access` body asks for: `{ access: 'members_only'
 * | 'public' }` (MOTIR-12966). Anything else is {@link InvalidApplicationAccessError}
 * and nothing is stored — a write never falls back to the safe value.
 */
export function parseApplicationAccessRequest(body: unknown): ApplicationAccess {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InvalidApplicationAccessError('body');
  }
  const access = parseApplicationAccess((body as { access?: unknown }).access);
  if (!access) throw new InvalidApplicationAccessError('access');
  return access;
}

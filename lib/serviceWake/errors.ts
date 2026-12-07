import { MotirAiUnavailableError } from '@/lib/ai/errors';
import type { WakeServiceName } from '@/lib/services/serviceWakeService';

/**
 * A service a wake raised did not answer within the hold's bound (MOTIR-12658).
 *
 * A `MotirAiUnavailableError`, so its code stays `MOTIR_AI_UNAVAILABLE`: every
 * existing `instanceof` branch, every job retry budget and every 503 mapping
 * already treats it as RETRYABLE, which is the truth — the service is starting,
 * and the same request a little later succeeds. Its own class exists so a
 * caller can name the service that is starting instead of blaming motir-ai, as
 * {@link MotirAiTimeoutError} does for a deadline. The message is a developer
 * sentence; what a person reads is each caller's own copy.
 */
export class ServiceStartingError extends MotirAiUnavailableError {
  constructor(
    readonly service: WakeServiceName,
    readonly trigger: string,
    readonly waitedMs: number,
  ) {
    super(`the ${service} service did not answer within ${waitedMs}ms of a wake (${trigger})`);
    this.name = 'ServiceStartingError';
  }
}

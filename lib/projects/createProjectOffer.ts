// Whether a person is offered a way to create a project (Story MOTIR-13272 · MOTIR-13490).
// The answer is `projectsService.canOfferCreateProject`'s alone; this names what a surface
// holds when that read did not answer.

/** True or false as the server answered; null when the read failed, which is neither. A
 *  surface shows null as an error, never as "you may not". */
export type CreateProjectOffer = boolean | null;

/** The offer of a read that failed: `canOfferCreateProject(…).catch(offerUnread)`. */
export function offerUnread(error: unknown): null {
  console.error('[create-project] whether a project may be created could not be read', {
    detail: String(error),
  });
  return null;
}

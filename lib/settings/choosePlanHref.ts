// Where a surface sends a person to choose a plan for their organization.
//
// The ONE destination behind every "choose a plan" action that keeps or brings back an
// app built on a free account: the keep-it action in the Expiry block of the app's own
// surface, and the Choose a plan action on `/expired` (MOTIR-13596). They read it from
// here so the two cannot drift apart. Never `/plans`: that is the planning Plans room, a
// list of planning sessions with no plan to choose on it.

/** Settings › Organization › Plan and billing, where a plan is chosen. */
export const CHOOSE_PLAN_HREF = '/settings/organization/billing';

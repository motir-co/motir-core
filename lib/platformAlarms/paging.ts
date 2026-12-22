// The windows the alarms page reads its past alarms in (MOTIR-13116). Shared by
// the read (server) and the page (client), so the button names what it loads.

/** The past alarms the page draws first. */
export const INITIAL_PAST_WINDOW = 12;
/** The past alarms one "Show older" adds. */
export const PAST_WINDOW = 25;
/** The most past alarms a deep link to an old one loads at once. */
export const FOCUS_PAST_WINDOW_MAX = 500;

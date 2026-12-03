/**
 * The words a page sends when an answer or a plan was looked at, shared by
 * the browser's script (src/client/view-count.ts) and the server's normalizer
 * (metrics.ts). Nothing is imported here, so the browser bundle takes the
 * lists alone.
 */

/** What a dated flight answer said, as five words. `likely` is any estimate
 * with odds, high or low; `not_found` an answer that was an error. */
export const ANSWER_KINDS = ["yes", "no", "likely", "unknown", "not_found"] as const;
export type AnswerKind = (typeof ANSWER_KINDS)[number];

/** How a plan came to be on the screen: `link` is the planner opened at an
 * address that names the two airports (a link, the homepage's route search),
 * `form` a search sent from the planner's own form. */
export const PLAN_VIAS = ["link", "form"] as const;
export type PlanVia = (typeof PLAN_VIAS)[number];

/** Whether the plan listed any flight: a nonstop or a connection. */
export const PLAN_FOUNDS = ["found", "none"] as const;
export type PlanFound = (typeof PLAN_FOUNDS)[number];

/** A traveller's answer on a flown flight: it had Starlink, or it didn't. */
export const FLOWN_SAID = ["had", "didnt"] as const;
export type FlownSaid = (typeof FLOWN_SAID)[number];

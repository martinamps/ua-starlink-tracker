/**
 * Counting what people look at: a flight answer, a plan, a fleet list
 * with its hangar, the hangar's replay and the steps a visit takes from it,
 * the newly-equipped log, an airline homepage's first steps before an
 * answer, and a check on the paste-a-booking page. The page's own script
 * sends one short line once the answer is on a screen
 * (src/client/view-count.ts), so the count does not
 * move with where the answer was drawn: by the server, by a live re-check,
 * or from an API call.
 *
 * A count is the site and two or three fixed words. The flight, the airports,
 * the date, the page, the visitor's address and agent are read nowhere here
 * and reach no metric, span or log, and nothing is kept between requests.
 *
 * The beacon rides the /static family (and so its `route` tag), like the share
 * control's beside it: the tag budget has no room for a route of its own.
 *
 * What it can and cannot tell apart: a request with no script behind it (a
 * crawler's GET, a fetch of the page) sends nothing. A caller that writes a
 * browser's agent and Sec-Fetch-Site by hand, and POSTs the right words to
 * this address, is counted: nothing here can tell it from a browser.
 *
 * It is not metered. A page's budget is counted per address, and passengers on
 * one aircraft share an address: a beacon per answer would spend the budget
 * their pages are served from. The handler reads 32 bytes and no table.
 */
import {
  COUNTERS,
  metrics,
  normalizeAnswerKind,
  normalizeAnswerLine,
  normalizeCheckTripStep,
  normalizeExtensionLineAction,
  normalizeFleetPart,
  normalizeFleetStepWord,
  normalizeHangarReplayAction,
  normalizeHomeArrival,
  normalizeHomeStepWord,
  normalizeInstallLogVia,
  normalizePlanFound,
  normalizePlanVia,
  normalizeRouteLineAction,
  normalizeRouteLineAnswer,
  normalizeRouteLineMiss,
  normalizeScopeTag,
  normalizeScreenWidth,
  normalizeStatementAskStep,
} from "../observability/metrics";
import {
  INSTALL_LOG_LIKELY_WORD,
  INSTALL_LOG_WORD,
  LOOKED_UP_WORD,
  TRIP_STEP_WORD,
} from "../observability/view-words";
import { BASE_RESPONSE_HEADERS } from "../utils/constants";
import { type RequestContext, tenantScope } from "./context";
import { empty, methodNotAllowed } from "./respond";
import { fromOurPageInABrowser, shortBody } from "./share-tap";

export const VIEW_TAP_PATH = "/static/seen/tap";

/** The view beacon's cap: the longest line a page sends is "routefocus
 * narrow opensearch", 28 bytes (tests/view-count.test.ts works it out from
 * the word lists); nothing past 32 is read. */
export const MAX_VIEW_LINE = 32;

/** The counter and tags a beacon's line stands for, or null for any other text. */
export function readViewLine(
  line: string | null
): { counter: string; tags: Record<string, string> } | null {
  const words = (line ?? "").split(" ");
  const answerLine =
    words.length === 2 || words.length === 3 ? normalizeAnswerLine(words[0]) : null;
  if (answerLine) {
    const answer = normalizeAnswerKind(words[1]);
    if (!answer) return null;
    const tags: Record<string, string> = { answer };
    if (answerLine.surface) tags.surface = answerLine.surface;
    if (words.length === 3) {
      // The undated page's: its next departure was looked up on the page.
      if (answerLine.surface === "undated" && words[2] === LOOKED_UP_WORD) {
        return {
          counter: COUNTERS.FLIGHT_ANSWER_VIEW,
          tags: { ...tags, action: LOOKED_UP_WORD },
        };
      }
      // A dated answer's third word: the hub's step at a statement's box, or
      // why a no or odds answer drew no route line. The two lists share no word.
      if (answerLine.surface) return null;
      const step = normalizeStatementAskStep(words[2]);
      const reason =
        answer === "no" || answer === "likely" ? normalizeRouteLineMiss(words[2]) : null;
      if (step) tags.action = step;
      else if (reason) tags.reason = reason;
      else return null;
    }
    return { counter: COUNTERS.FLIGHT_ANSWER_VIEW, tags };
  }
  if (words[0] === "plan" && words.length === 3) {
    const via = normalizePlanVia(words[1]);
    const found = normalizePlanFound(words[2]);
    return via && found ? { counter: COUNTERS.PLAN_VIEW, tags: { via, found } } : null;
  }
  if (words[0] === "next" && words.length === 3) {
    const action = normalizeRouteLineAction(words[1]);
    const answer = normalizeRouteLineAnswer(words[2]);
    return action && answer
      ? { counter: COUNTERS.FLIGHT_ANSWER_ROUTE_LINE, tags: { action, answer } }
      : null;
  }
  if (words[0] === "ext" && words.length === 2) {
    const action = normalizeExtensionLineAction(words[1]);
    return action ? { counter: COUNTERS.FLIGHT_ANSWER_EXTENSION_LINE, tags: { action } } : null;
  }
  if (words[0] === "replay" && words.length === 2) {
    const action = normalizeHangarReplayAction(words[1]);
    return action ? { counter: COUNTERS.HANGAR_REPLAY, tags: { action } } : null;
  }
  if (words[0] === TRIP_STEP_WORD && words.length === 2) {
    const action = normalizeCheckTripStep(words[1]);
    return action ? { counter: COUNTERS.CHECK_TRIP_STEP, tags: { action } } : null;
  }
  if (words[0] === INSTALL_LOG_WORD && (words.length === 2 || words.length === 3)) {
    const screen = normalizeScreenWidth(words[1]);
    if (!screen) return null;
    if (words.length === 2) return { counter: COUNTERS.NEWLY_EQUIPPED_VIEW, tags: { screen } };
    const via = normalizeInstallLogVia(words[2]);
    return via ? { counter: COUNTERS.NEWLY_EQUIPPED_VIEW, tags: { screen, via } } : null;
  }
  if (words[0] === INSTALL_LOG_LIKELY_WORD && words.length === 2) {
    const screen = normalizeScreenWidth(words[1]);
    return screen
      ? { counter: COUNTERS.NEWLY_EQUIPPED_VIEW, tags: { part: "likely", screen } }
      : null;
  }
  const homeStep =
    words.length === 2 || words.length === 3 ? normalizeHomeStepWord(words[0]) : null;
  if (homeStep) {
    const screen = normalizeScreenWidth(words[1]);
    if (!screen) return null;
    const tags: Record<string, string> = { action: homeStep, screen };
    if (words.length === 3) {
      const source = normalizeHomeArrival(words[2]);
      if (!source) return null;
      tags.source = source;
    }
    return { counter: COUNTERS.HOME_PAGE_STEP, tags };
  }
  const part = normalizeFleetPart(words[0]);
  if (part && words.length === 2) {
    const screen = normalizeScreenWidth(words[1]);
    return screen ? { counter: COUNTERS.FLEET_PAGE_VIEW, tags: { part, screen } } : null;
  }
  const fleetStep = words.length === 2 ? normalizeFleetStepWord(words[0]) : null;
  if (fleetStep) {
    const screen = normalizeScreenWidth(words[1]);
    return screen
      ? { counter: COUNTERS.FLEET_PAGE_STEP, tags: { action: fleetStep, screen } }
      : null;
  }
  return null;
}

/**
 * POST /static/seen/tap with the body "{answer|nodate|recent} {kind}",
 * "nodate {kind} looked_up", "answer {no|likely} {reason}" (RouteLineMiss),
 * "answer {kind} {type|route}_{asked|entered}" (StatementAskStep),
 * "plan {via} {found}", "next {shown|opened} {no|odds}", "ext {shown|opened}"
 * "{fleet|hangar|likely} {narrow|wide}", "installs {narrow|wide}[ since]",
 * "{flchip|flcheck|flfree|flfocus|flsent|flmiss} {narrow|wide}",
 * "loglikely {narrow|wide}", "trip {shown|read|answered}",
 * "{homeview|homefocus|hometyped|homesent|homedown|routefocus|routesent|
 * routedated} {narrow|wide}[ {arrival}]" or
 * "replay {started|linked|finished|auto|autoend|autostop}".
 * Always 202 for a POST, counted or not, so the answer tells a prober nothing;
 * any other method is a 405.
 */
export async function viewTap(ctx: RequestContext): Promise<Response> {
  if (ctx.req.method !== "POST") return methodNotAllowed(["POST"]);
  const accepted = empty(202, { ...BASE_RESPONSE_HEADERS, "Cache-Control": "no-store" });
  if (!fromOurPageInABrowser(ctx.req, ctx.url)) return accepted;
  const seen = readViewLine(await shortBody(ctx.req, MAX_VIEW_LINE));
  if (seen) {
    metrics.increment(seen.counter, {
      airline: normalizeScopeTag(tenantScope(ctx.tenant)),
      ...seen.tags,
    });
  }
  return accepted;
}

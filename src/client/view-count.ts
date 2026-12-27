/**
 * Telling the server that an answer or a plan was looked at, or how far a
 * homepage visit went before one: one short line of fixed words, to our own
 * host (src/server/view-count.ts). Nothing about the flight, the airports,
 * the date, the page or the visitor is sent, and nothing is kept in the
 * browser.
 *
 * "Looked at" is held to what a browser can say for itself without being
 * asked anything: the page is on a screen (not drawn ahead of a click, not a
 * tab opened in the background and never brought forward), the browser does
 * not declare itself automated, and for an answer the page arrived with, the
 * arrival was a fresh one: a reload or a step back shows the same answer
 * again and is not a second view.
 */
import type {
  AnswerKind,
  CheckTripStep,
  ExtensionLineAction,
  FleetPart,
  FleetStepWord,
  HangarReplayAction,
  HomeArrival,
  HomeStepWord,
  InstallLogVia,
  PlanVia,
  RouteLineAction,
  RouteLineAnswer,
  RouteLineMiss,
  ScreenWidth,
  StatementAskStep,
} from "../observability/view-words";
import {
  HOME_ARRIVALS,
  INSTALL_LOG_LIKELY_WORD,
  INSTALL_LOG_VIAS,
  INSTALL_LOG_WORD,
  LOOKED_UP_WORD,
  TRIP_STEP_WORD,
} from "../observability/view-words";
import type { AnswerTone } from "./flight-answer";

export type { AnswerKind };

// In pieces so the bundle holds no address a crawler can lift and request.
const TAP_PATH = ["", "static", "seen", "tap"];

const TONE_KIND: Record<AnswerTone, AnswerKind> = {
  yes: "yes",
  probably: "yes",
  likely_yes: "yes",
  partial: "yes",
  no: "no",
  // hasStarlink is false: the view stays among the noes it was always counted with.
  unconfirmed: "no",
  likely: "likely",
  maybe: "likely",
  unlikely: "likely",
  unknown: "unknown",
};

/** A flight page's answer as one of the five words. */
export function answerKind(tone: AnswerTone, failed: boolean): AnswerKind {
  return failed ? "not_found" : TONE_KIND[tone];
}

/** The same for the hub's answer, read from /api/check-any-flight's own fields. */
export function checkAnyKind(d: {
  error?: string;
  hasStarlink?: boolean | null;
  probability?: number;
  airline_statement?: { answer: string; by?: string };
}): AnswerKind {
  if (d.error) return "not_found";
  if (d.hasStarlink === true) return "yes";
  if (d.hasStarlink === false) return "no";
  if (typeof d.probability === "number" || d.airline_statement?.answer === "likely") {
    return "likely";
  }
  return "unknown";
}

/**
 * Where a hub answer stands to the box its airline's statement opens under it
 * (wireCheckAny shows it on the same `by`): a type rule's box for the type,
 * a route rule's (no `by`) for both airports. `entered` when the search
 * carried what the box asks for, else `asked`; undefined for an answer with
 * no statement or a whole-fleet one, which opens no box. A type picked on a
 * community airline's page rides an answer with no statement, so it counts
 * nothing here. Only whether the fields were filled is read.
 */
export function statementAskStep(
  asked: URLSearchParams,
  d: { airline_statement?: { by?: string } }
): StatementAskStep | undefined {
  const by = d.airline_statement ? d.airline_statement.by : "none";
  const filled = (key: string) => !!asked.get(key)?.trim();
  if (by === "aircraft_type") return filled("aircraft_type") ? "type_entered" : "type_asked";
  if (by === undefined) {
    return filled("origin") && filled("destination") ? "route_entered" : "route_asked";
  }
  return undefined;
}

/** A hub search's answer view line: the answer, then its step at a
 * statement's box where it has one. */
export function hubAnswerViewLine(kind: AnswerKind, step?: StatementAskStep): string {
  return step ? `answer ${kind} ${step}` : `answer ${kind}`;
}

/** A hub search's answer, now on the screen (hubAnswerViewLine). */
export function countHubAnswerView(kind: AnswerKind, step?: StatementAskStep): void {
  send(hubAnswerViewLine(kind, step));
}

/**
 * Whether a search's HTTP answer was an answer to the search. A refusal (429)
 * and a server's failure carry a JSON `error` like an unknown flight does,
 * and are no "not found": nothing was looked for.
 */
export const searchAnswered = (status: number): boolean => status !== 429 && status < 500;

/**
 * Whether a plan listed any flight, or null where that cannot be said: the
 * nonstop board went unanswered (refused or failed, `nonstops` null) and the
 * plan lists no connection, so "none" would count a search that was not
 * finished.
 */
export function planFound(nonstops: boolean | null, connections: number): boolean | null {
  if (nonstops || connections > 0) return true;
  return nonstops === null ? null : false;
}

/** A fresh arrival, not a reload or a step back. A browser that cannot say counts as fresh. */
export function arrivedFresh(): boolean {
  const [nav] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return !nav || nav.type === "navigate";
}

const fresh = () => {
  try {
    return arrivedFresh();
  } catch {
    return false;
  }
};

/**
 * Runs `then` once, the first time the page is on a screen: at once for a
 * page in front, after the tap for one the browser drew ahead of it, and when
 * the tab is brought forward for one opened behind another. Never, if that
 * never happens.
 */
export function onceLookedAt(then: () => void): void {
  // A page that cannot say whether it is looked at is not counted, and is
  // otherwise left alone: counting never gets in the way of the page.
  try {
    const doc = document as Document & { prerendering?: boolean };
    const looked = () => !doc.prerendering && document.visibilityState === "visible";
    if (looked()) {
      then();
      return;
    }
    const wait = () => {
      if (!looked()) return;
      document.removeEventListener("prerenderingchange", wait);
      document.removeEventListener("visibilitychange", wait);
      then();
    };
    document.addEventListener("prerenderingchange", wait);
    document.addEventListener("visibilitychange", wait);
  } catch {
    // Not counted.
  }
}

function send(line: string): void {
  try {
    // The browser's own word that a program is driving it (WebDriver).
    if (navigator.webdriver) return;
    navigator.sendBeacon?.(TAP_PATH.join("/"), line);
  } catch {
    // Counting never gets in the way of the page.
  }
}

/** The view's line: a no or odds answer that drew no route line says why. */
export function answerViewLine(kind: AnswerKind, miss?: RouteLineMiss): string {
  return miss && (kind === "no" || kind === "likely") ? `answer ${kind} ${miss}` : `answer ${kind}`;
}

/** A dated flight answer the visitor asked for on this page, now on the screen. */
function countAnswerView(kind: AnswerKind, miss?: RouteLineMiss): void {
  send(answerViewLine(kind, miss));
}

/**
 * The undated flight page's verdict, on the dated answer's rules: a view on a
 * fresh arrival only, once the page is on a screen. `settled` is false where
 * the page looks its next departure up itself: one view still, sent when the
 * look-up ends, with what the visitor ended up reading and LOOKED_UP_WORD, or
 * as the page arrived if they leave first.
 */
export function arrivedUndatedView(kind: AnswerKind, settled = true) {
  return arrivedView<AnswerKind>(kind, settled, (read, lookedUp) =>
    send(lookedUp ? `nodate ${read} ${LOOKED_UP_WORD}` : `nodate ${read}`)
  );
}

/** What a "Your flights" row said: a hub row's `open` is odds where it
 * printed a figure, else an answer with neither. */
export function rowKind(tone: string, odds?: string): AnswerKind {
  if (Object.hasOwn(TONE_KIND, tone)) return TONE_KIND[tone as AnswerTone];
  return odds ? "likely" : "unknown";
}

/** A "Your flights" row's answer, now drawn: one per row, on a fresh arrival
 * only, once the page is on a screen. */
export function countRowView(kind: AnswerKind): void {
  if (fresh()) onceLookedAt(() => send(`recent ${kind}`));
}

/** The route line under a no or odds answer: on the screen, or followed. */
export function countRouteLine(action: RouteLineAction, answer: RouteLineAnswer): void {
  send(`next ${action} ${answer}`);
}

/** The Chrome extension line beside an answer: on the screen, or followed. */
export function countExtensionLine(action: ExtensionLineAction): void {
  send(`ext ${action}`);
}

/** A plan now on the screen. */
export function countPlanView(via: PlanVia, found: boolean): void {
  send(`plan ${via} ${found ? "found" : "none"}`);
}

/** The count for a plan the page's own address asked for: a view on a fresh
 * arrival only, however the plan was drawn. */
export function arrivedPlanView(found: boolean): void {
  if (fresh()) onceLookedAt(() => countPlanView("link", found));
}

/** What a view count says of an answer: its kind and, for a no or odds card
 * that drew no route line, why (the card's routeMiss). */
export interface AnswerView {
  kind: AnswerKind;
  miss?: RouteLineMiss;
}

/**
 * The count for an answer the page arrived with. `settled` is false while a
 * live re-check may still replace the answer: the count then waits for it, so
 * it carries what the visitor ended up reading, and goes with what was on the
 * screen if they leave first. Sent once, however many times it is settled.
 */
export function arrivedAnswerView(
  view: AnswerView,
  settled: boolean,
  /** Runs once, right after the count is sent: what rides on the same view. */
  counted?: () => void
) {
  return arrivedView(view, settled, ({ kind, miss }) => {
    countAnswerView(kind, miss);
    counted?.();
  });
}

/** `count` runs once, with the view as it ended up, and whether it waited for
 * something that has ended. */
function arrivedView<View>(
  view: View,
  settled: boolean,
  count: (view: View, waited: boolean) => void
) {
  let current = view;
  let done = settled;
  let looked = false;
  let sent = !fresh();
  const flush = () => {
    if (sent || !looked) return;
    sent = true;
    count(current, done && !settled);
  };
  onceLookedAt(() => {
    looked = true;
    if (done) flush();
  });
  try {
    // Leaving, or the tab put away (a phone often sends no pagehide): what was
    // on the screen until then is what was read.
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  } catch {
    // Counted when the re-check settles, or not at all.
  }
  return {
    /** The re-check ended; `changed` is what it drew, when it drew anything. */
    settle(changed?: View): void {
      if (changed && !sent) current = changed;
      done = true;
      flush();
    },
  };
}

/** A part of a fleet list on the screen: the page, or its hangar. */
export function countFleetView(part: FleetPart, screen: ScreenWidth): void {
  send(`${part} ${screen}`);
}

/** A step a fleet list's visit took from it (src/client/fleet-steps.ts). */
export function countFleetStep(word: FleetStepWord, screen: ScreenWidth): void {
  send(`${word} ${screen}`);
}

/** The log's address fragment the since-your-last-visit line links with
 * ("#since"), as the word its view sends, or null for any other address. */
export function installLogVia(hash: string): InstallLogVia | null {
  return INSTALL_LOG_VIAS.find((v) => hash === `#${v}`) ?? null;
}

/**
 * The newly-equipped log, on a fresh arrival: once, the first time it is on a
 * screen, and its likely list, the first time at least SEEN_PX of `likely` is
 * on a screen after that. `narrow` is read when the log is looked at. `via`
 * is the way in its address named (installLogVia), sent as the view's third
 * word; the likely list's count carries none.
 */
export function watchInstallLogView(
  narrow: () => boolean,
  likely: Element | null = null,
  via: InstallLogVia | null = null
): void {
  if (!fresh()) return;
  onceLookedAt(() => {
    const screen: ScreenWidth = narrow() ? "narrow" : "wide";
    send(via ? `${INSTALL_LOG_WORD} ${screen} ${via}` : `${INSTALL_LOG_WORD} ${screen}`);
    whenSeen(likely, () => send(`${INSTALL_LOG_LIKELY_WORD} ${screen}`));
  });
}

/**
 * The paste-a-booking page's steps (src/client/check-trip.ts): a function
 * that sends each word the first time it is given and never again on this
 * page view, however often the visitor checks. Only the word goes: nothing
 * pasted, no flight and no date.
 */
export function tripSteps(): (step: CheckTripStep) => void {
  const sent = new Set<CheckTripStep>();
  return (step) => {
    if (sent.has(step)) return;
    sent.add(step);
    send(`${TRIP_STEP_WORD} ${step}`);
  };
}

/** The hangar's replay: Play pressed from the first day, a pressed play that reached
 * today, or a replay that began on its own and how it ended (HANGAR_REPLAY_ACTIONS). */
export function countHangarReplay(action: HangarReplayAction): void {
  send(`replay ${action}`);
}

/** The fleet list's hangar section ("Every aircraft"), drawn by
 * components/fleet/hangar.tsx. */
export const HANGAR_ID = "hangar";

/** The likely list (planes seen leaving a fit line that no list names), on
 * /fleet's pipeline and the newly-equipped log, drawn by
 * components/fleet/pipeline.tsx and components/newly-equipped-page.tsx. */
export const LIKELY_ID = "likely-starlink";

/** How much of a part (the hangar's squares, a likely list) must be on the
 * screen for it to count as seen: a few rows, not a sliver at the screen's foot. */
export const HANGAR_SEEN_PX = 100;

/**
 * Runs `then` once, the first time at least HANGAR_SEEN_PX of `el` is on a
 * visible screen. Never, with no element or no IntersectionObserver.
 */
function whenSeen(el: Element | null, then: () => void): void {
  if (!el || typeof IntersectionObserver === "undefined") return;
  try {
    // The screen less its bottom 100 px: anything of the element inside it
    // puts at least that much of it in view, or all of a shorter block.
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (document.visibilityState !== "visible") return;
        seen.disconnect();
        then();
      },
      { rootMargin: `0px 0px -${HANGAR_SEEN_PX}px 0px` }
    );
    seen.observe(el);
  } catch {
    // Not counted.
  }
}

/**
 * The fleet list's counts, on a fresh arrival: the page, the first time it is
 * on a screen, and its hangar and its likely list, each the first time at
 * least HANGAR_SEEN_PX of `squares` or `likely` is on a screen after that.
 * `screen` is read when the page is looked at. A browser with no
 * IntersectionObserver counts the page alone.
 */
export function watchFleetViews(
  squares: Element | null,
  narrow: () => boolean,
  likely: Element | null = null
): void {
  if (!fresh()) return;
  onceLookedAt(() => {
    const screen: ScreenWidth = narrow() ? "narrow" : "wide";
    countFleetView("fleet", screen);
    whenSeen(squares, () => countFleetView("hangar", screen));
    whenSeen(likely, () => countFleetView("likely", screen));
  });
}

/** How far the page must be scrolled, as a share of the screen's height, for
 * a homepage visit to count as reading past its first screen: the form and
 * the count above it are then half gone. */
export const HOME_DOWN_SHARE = 0.5;

/** The arrival word the server wrote around the homepage's flight form
 * (data-arrival), or null where there is none or it is not one of the words. */
function homeArrivalOf(form: Element): HomeArrival | null {
  const word = form.closest<HTMLElement>("[data-arrival]")?.dataset.arrival;
  return HOME_ARRIVALS.find((a) => a === word) ?? null;
}

/**
 * An airline homepage's first steps, on a fresh arrival: the page, the first
 * time it is on a screen; after that, each once, its flight-number field
 * taken up, a first character in it, the form sent with a number in it, and
 * the page scrolled HOME_DOWN_SHARE of a screen. A later step sends the ones
 * before it that went unseen (a paste into a field already holding focus), so
 * sent is never more than typed, nor typed more than focused. Where the page
 * has a route search under the form (`route`), either of its airport boxes
 * taken up and the search sent with both boxes filled are two more steps, on
 * the same rule. `screen` is read when the page is looked at, and every step
 * carries that word, then the visit's arrival word where the page carries one
 * (homeArrivalOf). Only whether a field is empty is read, never what is in
 * it. With no such form it counts nothing: the hub's homepage answers in
 * place.
 */
export function watchHomeSteps(
  form: HTMLFormElement | null,
  narrow: () => boolean,
  route: HTMLFormElement | null = null
): void {
  const field = form?.querySelector<HTMLInputElement>('input[name="flight_number"]');
  if (!form || !field || !fresh()) return;
  onceLookedAt(() => {
    const screen: ScreenWidth = narrow() ? "narrow" : "wide";
    const arrival = homeArrivalOf(form);
    const tail = arrival ? `${screen} ${arrival}` : screen;
    const sent = new Set<HomeStepWord>();
    const step = (word: HomeStepWord) => {
      if (sent.has(word)) return;
      sent.add(word);
      send(`${word} ${tail}`);
    };
    const focused = () => step("homefocus");
    const typed = () => {
      if (!field.value.trim()) return;
      focused();
      step("hometyped");
    };
    step("homeview");
    try {
      if (document.activeElement === field) focused();
      typed();
      field.addEventListener("focus", focused);
      field.addEventListener("input", typed);
      form.addEventListener("submit", () => {
        if (!field.value.trim()) return;
        typed();
        step("homesent");
      });
      const down = () => {
        if (window.scrollY < window.innerHeight * HOME_DOWN_SHARE) return;
        window.removeEventListener("scroll", down);
        step("homedown");
      };
      window.addEventListener("scroll", down, { passive: true });
      watchRouteSteps(route, step);
    } catch {
      // The view is counted; the steps after it are not.
    }
  });
}

/** The route search's steps: a box taken up, and the search sent with both
 * boxes filled (focused first, where it went unseen), and that send with a
 * day picked (`routedated`, after `routesent`). `routesent` is a try: it is
 * counted on submit, before home-route-search.ts reads the names, so a
 * search that stops for an airport choice or a name it can't place still
 * counts. Arrivals at the planner are counted there (plan.view). Only
 * whether the date field is empty is read, never the day. */
function watchRouteSteps(route: HTMLFormElement | null, step: (word: HomeStepWord) => void): void {
  const boxes = route
    ? [
        ...route.querySelectorAll<HTMLInputElement>(
          'input[name="origin"], input[name="destination"]'
        ),
      ]
    : [];
  if (!route || boxes.length !== 2) return;
  const date = route.querySelector<HTMLInputElement>('input[type="date"]');
  const focused = () => step("routefocus");
  if (boxes.some((b) => document.activeElement === b)) focused();
  for (const box of boxes) box.addEventListener("focus", focused);
  route.addEventListener("submit", () => {
    if (boxes.some((b) => !b.value.trim())) return;
    focused();
    step("routesent");
    if (date?.value) step("routedated");
  });
}

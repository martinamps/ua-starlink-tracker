/**
 * The view counts' server half: POST /static/seen/tap, the words it takes,
 * who it counts, and what the pages carry for the script that sends it.
 * What a real browser sends, and when, is tests/view-counts-in-browser.test.ts.
 *
 * Pinned here: a count is the site and fixed words; any other text is
 * answered and dropped; a request with no script behind it is never counted;
 * a caller that writes a browser's two marks by hand and knows the words is
 * counted, which is the limit of what a server can tell and is stated in
 * docs/OBSERVABILITY.md; and the beacon adds no route and no reader data.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { ANSWER_TONES } from "../src/client/flight-answer";
import {
  answerKind,
  answerViewLine,
  checkAnyKind,
  hubAnswerViewLine,
  installLogVia,
  planFound,
  rowKind,
  searchAnswered,
  statementAskStep,
} from "../src/client/view-count";
import { LANDING_SOURCES, homeArrival, landingSource } from "../src/observability/landing";
import {
  COUNTERS,
  VISIT_SOURCES,
  metrics,
  normalizeAnswerKind,
  normalizeAnswerLine,
  normalizeCheckTripStep,
  normalizeFleetPart,
  normalizeHomeArrival,
  normalizeHomeStepWord,
  normalizeInstallLogVia,
  normalizePlanFound,
  normalizePlanVia,
  normalizeRouteLineAction,
  normalizeRouteLineAnswer,
  normalizeRouteLineMiss,
  normalizeScreenWidth,
  normalizeStatementAskStep,
} from "../src/observability/metrics";
import {
  ANSWER_KINDS,
  ANSWER_LINE_SURFACES,
  CHECK_TRIP_STEPS,
  FLEET_PARTS,
  HOME_ARRIVALS,
  HOME_STEP_WORDS,
  INSTALL_LOG_VIAS,
  ROUTE_LINE_ACTIONS,
  ROUTE_LINE_ANSWERS,
  ROUTE_LINE_MISSES,
  SCREEN_WIDTHS,
  STATEMENT_ASK_STEPS,
} from "../src/observability/view-words";
import { API_RATE_LIMIT, createApp } from "../src/server/app";
import { MAX_VIEW_LINE, VIEW_TAP_PATH, readViewLine } from "../src/server/view-count";
import {
  addFleet,
  addFlight,
  addPlane,
  elementAttrs,
  jsonIsland,
  makeFreshDb,
  req,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
// Three days, not two: from 18:00 UTC on, a departure two days out is under 48
// hours away, and the undated page opens on it instead of on its estimate.
const SOON = isoDay(now + 3 * DAY);
const FAR = isoDay(now + 40 * DAY);
const SOON_DEP = Date.parse(`${SOON}T18:00:00Z`) / 1000;
const BROWSER =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  db = makeFreshDb();
  addPlane(db, "N37529", "Starlink", { aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N37529", "confirmed", {
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY,
  });
  addFlight(db, "N37529", "UA1932", "DEN", SOON_DEP, { arrivalAirport: "ORD" });
  app = createApp(db);
});

const spy = spyOn(metrics, "increment");
afterEach(() => spy.mockClear());
afterAll(() => spy.mockRestore());
const counted = (name: string) =>
  spy.mock.calls.filter(([n]) => n === name).map(([, tags]) => tags as Record<string, unknown>);
const views = () => [...counted(COUNTERS.FLIGHT_ANSWER_VIEW), ...counted(COUNTERS.PLAN_VIEW)];

const tap = (host: string, body: string | null, headers: Record<string, string> = {}) =>
  app.dispatch(
    req(VIEW_TAP_PATH, host, {
      method: "POST",
      body,
      headers: { "sec-fetch-site": "same-origin", "user-agent": BROWSER, ...headers },
    })
  );

describe("the words", () => {
  test("an answer is one of five words, a plan two of four", () => {
    expect(readViewLine("answer yes")).toEqual({
      counter: COUNTERS.FLIGHT_ANSWER_VIEW,
      tags: { answer: "yes" },
    });
    expect(readViewLine("plan link none")).toEqual({
      counter: COUNTERS.PLAN_VIEW,
      tags: { via: "link", found: "none" },
    });
    for (const kind of ANSWER_KINDS) expect(normalizeAnswerKind(kind)).toBe(kind);
    for (const bad of [null, undefined, "", "Yes", "maybe", "constructor", "yes "]) {
      expect(normalizeAnswerKind(bad)).toBeNull();
      expect(normalizePlanVia(bad)).toBeNull();
      expect(normalizePlanFound(bad)).toBeNull();
    }
  });

  test("an undated answer and a 'Your flights' row are the answer's words, with a surface", () => {
    expect(readViewLine("nodate yes")).toEqual({
      counter: COUNTERS.FLIGHT_ANSWER_VIEW,
      tags: { answer: "yes", surface: "undated" },
    });
    expect(readViewLine("recent likely")).toEqual({
      counter: COUNTERS.FLIGHT_ANSWER_VIEW,
      tags: { answer: "likely", surface: "recent" },
    });
    // A dated answer keeps the tags it always had, so its series reads on unbroken.
    expect(readViewLine("answer no")?.tags).toEqual({ answer: "no" });
    expect(normalizeAnswerLine("answer")).toEqual({ surface: null });
    for (const bad of [
      "nodate",
      "recent",
      "recent  yes",
      "recent maybe",
      "undated yes",
      "Recent yes",
      "recent yes no",
      "constructor yes",
      "toString yes",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "Answer", "constructor", "__proto__", "recent "]) {
      expect(normalizeAnswerLine(bad)).toBeNull();
    }
  });

  test("the route line under an answer is two of four words", () => {
    expect(readViewLine("next shown no")).toEqual({
      counter: COUNTERS.FLIGHT_ANSWER_ROUTE_LINE,
      tags: { action: "shown", answer: "no" },
    });
    expect(readViewLine("next opened odds")).toEqual({
      counter: COUNTERS.FLIGHT_ANSWER_ROUTE_LINE,
      tags: { action: "opened", answer: "odds" },
    });
    for (const bad of [
      "next shown",
      "next shown yes",
      "next tapped no",
      "next  no",
      "route shown no",
    ]) {
      expect(readViewLine(bad)).toBeNull();
    }
    for (const bad of [null, undefined, "", "Shown", "constructor", "no "]) {
      expect(normalizeRouteLineAction(bad)).toBeNull();
      expect(normalizeRouteLineAnswer(bad)).toBeNull();
    }
  });

  test("a dated no or odds answer with no route line says why, as one of the reason words", () => {
    for (const reason of ROUTE_LINE_MISSES) {
      expect(normalizeRouteLineMiss(reason)).toBe(reason);
      for (const answer of ["no", "likely"] as const) {
        const line = answerViewLine(answer, reason);
        expect(line).toBe(`answer ${answer} ${reason}`);
        expect(readViewLine(line)).toEqual({
          counter: COUNTERS.FLIGHT_ANSWER_VIEW,
          tags: { answer, reason },
        });
      }
    }
    // A line drawn, or an answer of another kind, sends the two words it always did.
    expect(answerViewLine("no")).toBe("answer no");
    expect(answerViewLine("likely")).toBe("answer likely");
    expect(answerViewLine("yes", "passed")).toBe("answer yes");
    expect(answerViewLine("unknown", "passed")).toBe("answer unknown");
    for (const bad of [
      "answer yes passed",
      "answer unknown passed",
      "answer not_found far",
      "nodate no passed",
      "recent likely none_likely",
      "answer no shown",
      "answer no Passed",
      "answer no constructor",
      "answer no passed far",
      "answer no  passed",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "Passed", "constructor", "passed ", "reason"]) {
      expect(normalizeRouteLineMiss(bad)).toBeNull();
    }
  });

  test("a hub answer at a statement's box says its step, on the dated view", () => {
    for (const step of STATEMENT_ASK_STEPS) {
      expect(normalizeStatementAskStep(step)).toBe(step);
      // Its own word list: no step reads as a route line's reason.
      expect(normalizeRouteLineMiss(step)).toBeNull();
      for (const answer of ANSWER_KINDS) {
        const line = hubAnswerViewLine(answer, step);
        expect(line).toBe(`answer ${answer} ${step}`);
        expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_VIEW_LINE);
        expect(readViewLine(line)).toEqual({
          counter: COUNTERS.FLIGHT_ANSWER_VIEW,
          tags: { answer, action: step },
        });
      }
    }
    for (const reason of ROUTE_LINE_MISSES) expect(normalizeStatementAskStep(reason)).toBeNull();
    // A hub answer with no box sends the two words it always did.
    expect(hubAnswerViewLine("likely")).toBe("answer likely");
    for (const bad of [
      "nodate unknown type_asked",
      "recent unknown route_asked",
      "answer unknown type_asked passed",
      "answer unknown Type_asked",
      "answer unknown type_asked ",
      "answer unknown  type_asked",
      "answer unknown type",
      "answer maybe type_entered",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "type", "asked", "constructor", "type_asked "]) {
      expect(normalizeStatementAskStep(bad)).toBeNull();
    }
  });

  test("a hub answer's step is read from its statement's `by` and the fields the search sent", () => {
    const q = (fields: Record<string, string>) =>
      new URLSearchParams({ flight_number: "VS3", date: "2026-12-21", ...fields });
    const type = { airline_statement: { answer: "needs_type", by: "aircraft_type" } };
    const route = { airline_statement: { answer: "needs_route" } };
    expect(statementAskStep(q({}), type)).toBe("type_asked");
    expect(statementAskStep(q({ aircraft_type: "  " }), type)).toBe("type_asked");
    expect(statementAskStep(q({ aircraft_type: "A350" }), type)).toBe("type_entered");
    expect(
      statementAskStep(q({ aircraft_type: "A330" }), {
        airline_statement: { answer: "other_type", by: "aircraft_type" },
      })
    ).toBe("type_entered");
    expect(statementAskStep(q({}), route)).toBe("route_asked");
    expect(statementAskStep(q({ origin: "DUB" }), route)).toBe("route_asked");
    expect(statementAskStep(q({ origin: "DUB", destination: "JFK" }), route)).toBe("route_entered");
    // A whole-fleet statement opens no box; an answer with none (a tracked
    // airline's, or a community page's with its optional type) is no step.
    expect(statementAskStep(q({}), { airline_statement: { answer: "likely", by: "fleet" } })).toBe(
      undefined
    );
    expect(statementAskStep(q({ aircraft_type: "A350" }), { hasStarlink: null } as never)).toBe(
      undefined
    );
    expect(statementAskStep(q({ origin: "SFO", destination: "ORD" }), {})).toBe(undefined);
  });

  test("a fleet list and its hangar are a part and a screen width", () => {
    expect(readViewLine("fleet narrow")).toEqual({
      counter: COUNTERS.FLEET_PAGE_VIEW,
      tags: { part: "fleet", screen: "narrow" },
    });
    expect(readViewLine("hangar wide")).toEqual({
      counter: COUNTERS.FLEET_PAGE_VIEW,
      tags: { part: "hangar", screen: "wide" },
    });
    for (const bad of [
      "hangar",
      "fleet",
      "hangar tall",
      "hangar narrow wide",
      "hangar  narrow",
      "Hangar narrow",
      "squares narrow",
      "narrow hangar",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "Fleet", "constructor", "page", "narrow "]) {
      expect(normalizeFleetPart(bad)).toBeNull();
      expect(normalizeScreenWidth(bad)).toBeNull();
    }
  });

  test("the newly-equipped log is its word and a screen width", () => {
    expect(readViewLine("installs narrow")).toEqual({
      counter: COUNTERS.NEWLY_EQUIPPED_VIEW,
      tags: { screen: "narrow" },
    });
    expect(readViewLine("installs wide")).toEqual({
      counter: COUNTERS.NEWLY_EQUIPPED_VIEW,
      tags: { screen: "wide" },
    });
    for (const bad of [
      "installs",
      "installs tall",
      "installs narrow wide",
      "installs  narrow",
      "Installs narrow",
      "narrow installs",
      "install narrow",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const screen of ["narrow", "wide"]) {
      expect(`installs ${screen}`.length).toBeLessThanOrEqual(16);
    }
  });

  test("a paste-a-booking check's step is 'trip' and one of three words, its action", () => {
    for (const action of CHECK_TRIP_STEPS) {
      expect(readViewLine(`trip ${action}`)).toEqual({
        counter: COUNTERS.CHECK_TRIP_STEP,
        tags: { action },
      });
      expect(`trip ${action}`.length).toBeLessThanOrEqual(16);
    }
    expect([...CHECK_TRIP_STEPS]).toEqual(["shown", "read", "answered"]);
    for (const bad of [
      "trip",
      "trip ",
      "trip sent",
      "trip shown narrow",
      "trip  shown",
      "Trip shown",
      "shown trip",
      "trip UA1932",
      "trip 2026-12-18",
      "trip constructor",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "Shown", "constructor", "shown "]) {
      expect(normalizeCheckTripStep(bad)).toBeNull();
    }
  });

  test("the log's view through the since-your-last-visit line adds one word, its via", () => {
    for (const screen of SCREEN_WIDTHS) {
      for (const via of INSTALL_LOG_VIAS) {
        expect(readViewLine(`installs ${screen} ${via}`)).toEqual({
          counter: COUNTERS.NEWLY_EQUIPPED_VIEW,
          tags: { screen, via },
        });
        expect(`installs ${screen} ${via}`.length).toBeLessThanOrEqual(MAX_VIEW_LINE);
      }
    }
    expect([...INSTALL_LOG_VIAS]).toEqual(["since"]);
    for (const bad of [
      "installs narrow Since",
      "installs since narrow",
      "installs narrow since since",
      "installs narrow  since",
      "installs narrow link",
      "installs narrow 2026-12-12",
      "installs narrow 3",
      "loglikely narrow since",
      "installs tall since",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "Since", "#since", "since ", "constructor"]) {
      expect(normalizeInstallLogVia(bad)).toBeNull();
    }
    expect(installLogVia("#since")).toBe("since");
    for (const hash of ["", "#", "#Since", "#since2", "#N37529", "since", "#since?x"]) {
      expect(installLogVia(hash), hash).toBeNull();
    }
  });

  test("a homepage visit's steps are a word and a screen width, filed under their action", () => {
    expect(readViewLine("homeview narrow")).toEqual({
      counter: COUNTERS.HOME_PAGE_STEP,
      tags: { action: "shown", screen: "narrow" },
    });
    expect(readViewLine("homefocus wide")).toEqual({
      counter: COUNTERS.HOME_PAGE_STEP,
      tags: { action: "focused", screen: "wide" },
    });
    expect(readViewLine("hometyped narrow")?.tags).toEqual({ action: "typed", screen: "narrow" });
    expect(readViewLine("homesent wide")?.tags).toEqual({ action: "sent", screen: "wide" });
    expect(readViewLine("homedown narrow")?.tags).toEqual({ action: "scrolled", screen: "narrow" });
    for (const bad of [
      "homeview",
      "homeview tall",
      "homeview narrow wide",
      "homeview  narrow",
      "Homeview narrow",
      "narrow homeview",
      "home narrow",
      "typed narrow",
      "shown narrow",
      "constructor narrow",
      "toString wide",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "shown", "constructor", "__proto__", "homeview "]) {
      expect(normalizeHomeStepWord(bad)).toBeNull();
    }
  });

  test("a homepage step carries how the visit arrived as its source, after the screen", () => {
    expect(readViewLine("homeview narrow search")).toEqual({
      counter: COUNTERS.HOME_PAGE_STEP,
      tags: { action: "shown", screen: "narrow", source: "search" },
    });
    expect(readViewLine("homesent wide own")?.tags).toEqual({
      action: "sent",
      screen: "wide",
      source: "own",
    });
    // A page served before the word was sends two words: counted, with no source.
    expect(readViewLine("homeview wide")?.tags).toEqual({ action: "shown", screen: "wide" });
    for (const source of HOME_ARRIVALS) {
      expect(readViewLine(`homedown wide ${source}`)?.tags.source).toBe(source);
    }
    for (const bad of [
      "homeview narrow google",
      "homeview narrow Search",
      "homeview narrow none",
      "homeview narrow social-reddit",
      "homeview narrow search x",
      "homeview narrow  search",
      "homeview search narrow",
      "homeview narrow constructor",
      "homeview narrow __proto__",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "constructor", "Search", " search"]) {
      expect(normalizeHomeArrival(bad)).toBeNull();
    }
  });

  test("the route search under the flight form has steps of its own", () => {
    expect(readViewLine("routefocus narrow search")).toEqual({
      counter: COUNTERS.HOME_PAGE_STEP,
      tags: { action: "route_focused", screen: "narrow", source: "search" },
    });
    expect(readViewLine("routesent wide direct")?.tags).toEqual({
      action: "route_sent",
      screen: "wide",
      source: "direct",
    });
    // A send with a day picked, beside route_sent, so the undated are the rest.
    expect(readViewLine("routedated narrow opensearch")?.tags).toEqual({
      action: "route_dated",
      screen: "narrow",
      source: "opensearch",
    });
    for (const bad of [
      "route_sent wide",
      "routesent",
      "routesent tall own",
      "route narrow",
      "route_dated wide",
      "routedated",
      "routedated wide 2026-12-17",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
  });

  test("every visit source is one homepage arrival word, a landing's own where it has one", () => {
    for (const visit of VISIT_SOURCES) {
      const word = homeArrival(visit);
      expect(HOME_ARRIVALS, visit).toContain(word);
      const landing = landingSource(visit);
      if (landing) expect(word, visit).toBe(landing);
    }
    for (const landing of LANDING_SOURCES) expect(HOME_ARRIVALS).toContain(landing);
    expect(homeArrival("own")).toBe("own");
    expect(homeArrival("direct")).toBe("direct");
    expect(homeArrival("none")).toBe("direct");
    expect(homeArrival("social-reddit")).toBe("social");
    expect(homeArrival("sister")).toBe("other");
    expect(homeArrival("calendar")).toBe("other");
    expect(homeArrival("not-a-word")).toBe("other");
  });

  test("every line fits the beacon's sixteen bytes; a homepage step, with its arrival, the view beacon's 32", () => {
    for (const word of Object.keys(HOME_STEP_WORDS)) {
      for (const screen of SCREEN_WIDTHS) {
        for (const source of HOME_ARRIVALS) {
          expect(`${word} ${screen} ${source}`.length).toBeLessThanOrEqual(MAX_VIEW_LINE);
        }
      }
    }
    for (const word of Object.keys(ANSWER_LINE_SURFACES)) {
      for (const kind of ANSWER_KINDS) expect(`${word} ${kind}`.length).toBeLessThanOrEqual(16);
    }
    for (const reason of ROUTE_LINE_MISSES) {
      expect(answerViewLine("likely", reason).length).toBeLessThanOrEqual(MAX_VIEW_LINE);
    }
    for (const part of FLEET_PARTS) {
      for (const screen of SCREEN_WIDTHS) {
        expect(`${part} ${screen}`.length).toBeLessThanOrEqual(16);
      }
    }
    expect("plan form found".length).toBeLessThanOrEqual(16);
    for (const action of ROUTE_LINE_ACTIONS) {
      for (const answer of ROUTE_LINE_ANSWERS) {
        expect(`next ${action} ${answer}`.length).toBeLessThanOrEqual(16);
      }
    }
  });

  test("every tone a flight card can take has a word, and an error is not found", () => {
    for (const tone of ANSWER_TONES) expect(ANSWER_KINDS).toContain(answerKind(tone, false));
    expect(answerKind("yes", false)).toBe("yes");
    expect(answerKind("partial", false)).toBe("yes");
    expect(answerKind("no", false)).toBe("no");
    expect(answerKind("unlikely", false)).toBe("likely");
    expect(answerKind("unknown", false)).toBe("unknown");
    expect(answerKind("unknown", true)).toBe("not_found");
  });

  test("a 'Your flights' row's tone is the flight card's word; a hub row's open is odds or neither", () => {
    for (const tone of ANSWER_TONES) expect(rowKind(tone)).toBe(answerKind(tone, false));
    expect(rowKind("open", "40%")).toBe("likely");
    expect(rowKind("open")).toBe("unknown");
    expect(rowKind("constructor")).toBe("unknown");
  });

  test("the hub's answer is read from the API's own fields", () => {
    expect(checkAnyKind({ error: "Airline not tracked." })).toBe("not_found");
    expect(checkAnyKind({ hasStarlink: true })).toBe("yes");
    expect(checkAnyKind({ hasStarlink: false })).toBe("no");
    expect(checkAnyKind({ hasStarlink: null, probability: 0 })).toBe("likely");
    expect(checkAnyKind({ airline_statement: { answer: "likely" } })).toBe("likely");
    expect(checkAnyKind({ airline_statement: { answer: "needs_route" } })).toBe("unknown");
    expect(checkAnyKind({ hasStarlink: null })).toBe("unknown");
  });

  test("a refused or failed search is no answer; an unknown flight's error is one", () => {
    for (const status of [429, 500, 502, 503])
      expect(searchAnswered(status), `${status}`).toBe(false);
    for (const status of [200, 400, 404]) expect(searchAnswered(status), `${status}`).toBe(true);
  });

  test("a plan is 'none' only when the nonstop board answered too", () => {
    expect(planFound(true, 0)).toBe(true);
    expect(planFound(false, 2)).toBe(true);
    expect(planFound(null, 1)).toBe(true);
    expect(planFound(false, 0)).toBe(false);
    expect(planFound(null, 0)).toBeNull();
  });
});

describe("the count", () => {
  test.each([
    [UA, "answer yes", COUNTERS.FLIGHT_ANSWER_VIEW, { airline: "united", answer: "yes" }],
    [
      AS,
      "answer not_found",
      COUNTERS.FLIGHT_ANSWER_VIEW,
      { airline: "alaska", answer: "not_found" },
    ],
    [HUB, "answer likely", COUNTERS.FLIGHT_ANSWER_VIEW, { airline: "all", answer: "likely" }],
    [
      UA,
      "nodate yes",
      COUNTERS.FLIGHT_ANSWER_VIEW,
      { airline: "united", answer: "yes", surface: "undated" },
    ],
    [
      HUB,
      "answer unknown type_asked",
      COUNTERS.FLIGHT_ANSWER_VIEW,
      { airline: "all", answer: "unknown", action: "type_asked" },
    ],
    [
      HUB,
      "answer likely route_entered",
      COUNTERS.FLIGHT_ANSWER_VIEW,
      { airline: "all", answer: "likely", action: "route_entered" },
    ],
    [
      HUB,
      "recent not_found",
      COUNTERS.FLIGHT_ANSWER_VIEW,
      { airline: "all", answer: "not_found", surface: "recent" },
    ],
    [UA, "plan link found", COUNTERS.PLAN_VIEW, { airline: "united", via: "link", found: "found" }],
    [AS, "plan form none", COUNTERS.PLAN_VIEW, { airline: "alaska", via: "form", found: "none" }],
  ])("%s %s is the site and the words", async (host, body, counter, tags) => {
    const res = await tap(host, body);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(counted(counter)).toEqual([tags]);
    expect(views()).toHaveLength(1);
  });

  test.each([
    [UA, "trip shown", { airline: "united", action: "shown" }],
    [AS, "trip read", { airline: "alaska", action: "read" }],
    [HUB, "trip answered", { airline: "all", action: "answered" }],
  ])(
    "%s %s is a paste-a-booking step: the site and the word, no view",
    async (host, body, tags) => {
      const res = await tap(host, body);
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("");
      expect(counted(COUNTERS.CHECK_TRIP_STEP)).toEqual([tags]);
      expect(views()).toEqual([]);
    }
  );

  test("a homepage step's longest line is counted whole, and one past the limit is dropped", async () => {
    const lines = Object.keys(HOME_STEP_WORDS).flatMap((word) =>
      SCREEN_WIDTHS.flatMap((screen) =>
        HOME_ARRIVALS.map((source) => `${word} ${screen} ${source}`)
      )
    );
    const longest = lines.reduce((a, b) => (Buffer.byteLength(b) > Buffer.byteLength(a) ? b : a));
    // The figures the docs and comments give: a longer word changes them here first.
    expect(longest).toBe("routefocus narrow opensearch");
    expect(Buffer.byteLength(longest)).toBe(28);
    expect(MAX_VIEW_LINE).toBe(32);
    expect((await tap(UA, longest)).status).toBe(202);
    expect(counted(COUNTERS.HOME_PAGE_STEP)).toEqual([
      { airline: "united", action: "route_focused", screen: "narrow", source: "opensearch" },
    ]);
    const past = `homeview narrow ${"x".repeat(MAX_VIEW_LINE)}`;
    expect((await tap(UA, past)).status).toBe(202);
    expect(counted(COUNTERS.HOME_PAGE_STEP)).toHaveLength(1);
  });

  test.each([
    [UA, "hangar narrow", { airline: "united", part: "hangar", screen: "narrow" }],
    [UA, "fleet wide", { airline: "united", part: "fleet", screen: "wide" }],
    [AS, "hangar wide", { airline: "alaska", part: "hangar", screen: "wide" }],
    [HUB, "fleet narrow", { airline: "all", part: "fleet", screen: "narrow" }],
  ])("%s %s is the site, the part and the screen", async (host, body, tags) => {
    const res = await tap(host, body);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(counted(COUNTERS.FLEET_PAGE_VIEW)).toEqual([tags]);
    expect(views()).toHaveLength(0);
    spy.mockClear();
    // Not from our page in a browser: answered alike, never counted.
    await tap(host, body, { "sec-fetch-site": "cross-site" });
    await tap(host, body, { "user-agent": "curl/8.5.0" });
    expect(counted(COUNTERS.FLEET_PAGE_VIEW)).toHaveLength(0);
  });

  test.each([
    [UA, "installs narrow", { airline: "united", screen: "narrow" }],
    [AS, "installs wide", { airline: "alaska", screen: "wide" }],
    [HUB, "installs wide", { airline: "all", screen: "wide" }],
  ])("%s %s is the site and the screen", async (host, body, tags) => {
    const res = await tap(host, body);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(counted(COUNTERS.NEWLY_EQUIPPED_VIEW)).toEqual([tags]);
    expect(views()).toHaveLength(0);
    spy.mockClear();
    await tap(host, body, { "sec-fetch-site": "cross-site" });
    await tap(host, body, { "user-agent": "curl/8.5.0" });
    expect(counted(COUNTERS.NEWLY_EQUIPPED_VIEW)).toHaveLength(0);
  });

  test("the route line's shown and opened are the site and the words, nothing more", async () => {
    expect((await tap(UA, "next shown odds")).status).toBe(202);
    expect((await tap(UA, "next opened no")).status).toBe(202);
    expect(counted(COUNTERS.FLIGHT_ANSWER_ROUTE_LINE)).toEqual([
      { airline: "united", action: "shown", answer: "odds" },
      { airline: "united", action: "opened", answer: "no" },
    ]);
    expect(views()).toHaveLength(0);
    spy.mockClear();
    // Not from our page in a browser: answered alike, never counted.
    await tap(UA, "next opened no", { "sec-fetch-site": "cross-site" });
    expect(counted(COUNTERS.FLIGHT_ANSWER_ROUTE_LINE)).toHaveLength(0);
  });

  test("the request counter files it under /static: no new route, no new tag key", async () => {
    const before = await app.dispatch(req("/static/nothing-here.png", UA));
    const keys = Object.keys(counted(COUNTERS.HTTP_REQUEST)[0]).sort();
    spy.mockClear();
    await tap(UA, "answer yes");
    const [request] = counted(COUNTERS.HTTP_REQUEST);
    expect(before.status).toBe(404);
    expect(request.route).toBe("/static");
    expect(Object.keys(request).sort()).toEqual(keys);
    expect(app.routeTags).not.toContain(VIEW_TAP_PATH);
    expect(app.routeTags.some((t) => t.includes("seen"))).toBe(false);
  });

  test("nothing but the words is counted", async () => {
    for (const body of [
      "",
      "yes",
      "answer",
      "answer  yes",
      "answer yes ",
      "answer YES",
      "answer UA1932",
      "answer yes no",
      "plan link",
      "plan home found",
      "plan link found x",
      "copy",
      "x".repeat(10_000),
      '{"answer":"yes"}',
    ]) {
      expect((await tap(UA, body)).status, body.slice(0, 20)).toBe(202);
    }
    expect((await tap(UA, null)).status).toBe(202);
    // A length that lies is not believed.
    expect((await tap(UA, "x".repeat(10_000), { "content-length": "10" })).status).toBe(202);
    expect(views()).toEqual([]);
  });

  test("a caller that is not a browser on our own page is answered and not counted", async () => {
    const callers: Array<Record<string, string>> = [
      // A plain fetch: an agent, or none, and no mark of where it came from.
      { "sec-fetch-site": "" },
      { "sec-fetch-site": "", "user-agent": "" },
      { "user-agent": "curl/8.5.0" },
      { "user-agent": "python-requests/2.32" },
      // Another site's page, an address typed in, a sister site.
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": "same-site" },
      // Robots that say so.
      { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" },
      { "user-agent": "meta-externalagent/1.1" },
      {
        "user-agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36",
      },
      { "user-agent": "Mozilla/5.0 (compatible; ua-starlink-live-check)" },
      { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" },
    ];
    for (const headers of callers) {
      expect((await tap(UA, "answer yes", headers)).status, JSON.stringify(headers)).toBe(202);
      expect((await tap(UA, "plan link found", headers)).status).toBe(202);
    }
    expect(views()).toEqual([]);
  });

  test("the limit of it: both marks written by hand, with the right words, is counted", async () => {
    // What a script must do to be counted: read our bundle for the address
    // and the words, POST, and write the header a browser will not let a page
    // set. Nothing on a server can tell that from a browser.
    await tap(UA, "answer yes", { "sec-fetch-site": "same-origin", "user-agent": BROWSER });
    expect(views()).toEqual([{ airline: "united", answer: "yes" }]);
  });

  test("an address lifted from somewhere and fetched is a 405, counted nowhere", async () => {
    for (const method of ["GET", "HEAD"]) {
      const res = await app.dispatch(
        req(VIEW_TAP_PATH, UA, {
          method,
          headers: { "sec-fetch-site": "same-origin", "user-agent": BROWSER },
        })
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
    expect(views()).toEqual([]);
  });

  test("the pages themselves count no view: fetching one sends nothing", async () => {
    for (const path of [
      `/check-flight/UA1932/${SOON}`,
      "/route-planner?origin=DEN&destination=ORD",
      "/",
    ]) {
      const res = await app.dispatch(
        req(path, UA, { headers: { "user-agent": BROWSER, "sec-fetch-site": "none" } })
      );
      expect(res.status, path).toBe(200);
    }
    expect(views()).toEqual([]);
  });

  test("the beacon spends none of an address's page budget", async () => {
    // Passengers on one aircraft share an address: their pages must not be
    // refused for the counts those pages sent.
    const fresh = createApp(db);
    const from = { "cf-connecting-ip": "203.0.113.77", "x-forwarded-for": "203.0.113.77" };
    for (let i = 0; i < API_RATE_LIMIT + 20; i++) {
      const res = await fresh.dispatch(
        req(VIEW_TAP_PATH, UA, {
          method: "POST",
          body: "answer yes",
          headers: { "sec-fetch-site": "same-origin", "user-agent": BROWSER, ...from },
        })
      );
      expect(res.status).toBe(202);
    }
    const page = await fresh.dispatch(
      req(`/check-flight/UA1932/${SOON}`, UA, { headers: { "user-agent": BROWSER, ...from } })
    );
    expect(page.status).toBe(200);
  });
});

describe("what the pages carry for the script", () => {
  const html = async (host: string, path: string) =>
    (await app.dispatch(req(path, host, { headers: { "user-agent": BROWSER } }))).text();

  test("a dated flight page names its answer's word, and an undated one none", async () => {
    const yes = jsonIsland(await html(UA, `/check-flight/UA1932/${SOON}`), "check-flight-config");
    expect(yes.kind).toBe("yes");
    const estimate = jsonIsland(
      await html(UA, `/check-flight/UA1932/${FAR}`),
      "check-flight-config"
    );
    expect(estimate.kind).toBe("likely");
    expect(await html(UA, "/check-flight/UA1932")).not.toContain('id="check-flight-config"');
  });

  test("an undated flight page names its verdict's word, and no other page does", async () => {
    // Here UA1932 has no history the undated page reads, so the model's
    // estimate for a new number is its answer, counted as odds, as the dated
    // card is (tests/undated-new-number.test.ts). The assigned verdict's words
    // are pinned beside that page's own tests (tests/undated-lead-unheld.test.ts).
    const undated = jsonIsland(await html(UA, "/check-flight/UA1932"), "check-flight-undated");
    expect(undated).toEqual({ kind: "likely" });
    for (const path of [
      `/check-flight/UA1932/${SOON}`,
      `/check-flight/UA1932/${FAR}`,
      "/check-flight",
      "/check-flight/AA100",
      "/check-flight/NOTAFLIGHT",
    ]) {
      expect(await html(UA, path), path).not.toContain('id="check-flight-undated"');
    }
  });

  test("an airline homepage carries the arrival word its own request was counted under", async () => {
    const arrival = async (host: string, headers: Record<string, string>) =>
      (
        await (
          await app.dispatch(req("/", host, { headers: { "user-agent": BROWSER, ...headers } }))
        ).text()
      ).match(/data-arrival="([^"]*)"/g) ?? [];
    expect(
      await arrival(UA, { referer: "https://www.google.com/", "sec-fetch-site": "cross-site" })
    ).toEqual(['data-arrival="search"']);
    expect(
      await arrival(AS, {
        referer: "https://www.reddit.com/r/flying/",
        "sec-fetch-site": "cross-site",
      })
    ).toEqual(['data-arrival="social"']);
    expect(await arrival(UA, { "sec-fetch-site": "same-origin" })).toEqual(['data-arrival="own"']);
    expect(await arrival(UA, { "sec-fetch-site": "none" })).toEqual(['data-arrival="direct"']);
    expect(await arrival(UA, {})).toEqual(['data-arrival="direct"']);
    // The hub answers in place and counts no steps.
    expect(await arrival(HUB, { referer: "https://www.google.com/" })).toEqual([]);
    // Nothing of the referrer is written into the page beyond the word.
    const page = await (
      await app.dispatch(
        req("/", UA, {
          headers: { "user-agent": BROWSER, referer: "https://www.google.com/search?q=zz9-secret" },
        })
      )
    ).text();
    expect(page).not.toContain("zz9-secret");
  });

  test("the planner marks a drawn plan, and only a plan", async () => {
    const plan = (page: string) => elementAttrs(page, "route-form")["data-plan"];
    expect(plan(await html(UA, "/route-planner?origin=DEN&destination=ORD"))).toBe("found");
    expect(plan(await html(UA, "/route-planner?origin=DEN&destination=BOI"))).toMatch(
      /^(found|none)$/
    );
    expect(plan(await html(UA, "/route-planner"))).toBeUndefined();
    expect(plan(await html(UA, "/route-planner?origin=DEN"))).toBeUndefined();
    // Drawn, and no plan: the note that asks for two different airports.
    const same = await html(UA, "/route-planner?origin=DEN&destination=DEN");
    expect(elementAttrs(same, "route-form")["data-drawn"]).toBeDefined();
    expect(plan(same)).toBeUndefined();
  });
});

describe("the browser bundles", () => {
  const bundle = async (host: string, path: string, name: string) => {
    const page = await (await app.dispatch(req(path, host))).text();
    const src = page.match(new RegExp(`src="(/static/${name}\\.[a-z0-9]+\\.js)"`))?.[1];
    expect(src, `${name} on ${host}${path}`).toBeDefined();
    return (await app.dispatch(req(src as string, host))).text();
  };

  test("send the count and hold no beacon address a crawler could lift and request", async () => {
    for (const code of [
      await bundle(UA, `/check-flight/UA1932/${SOON}`, "check-flight"),
      await bundle(UA, "/route-planner", "route-planner"),
      await bundle(HUB, "/", "hub"),
      // The homepage's, for the answers "Your flights" draws.
      await bundle(UA, "/", "home"),
      // The paste-a-booking page's, for its check_trip.step.
      await bundle(UA, "/check-trip", "check-trip"),
      await bundle(HUB, "/check-trip", "check-trip"),
    ]) {
      expect(code.includes('"seen"')).toBe(true);
      expect(code.includes("webdriver")).toBe(true);
      expect(code.includes("/static/seen")).toBe(false);
      expect(code.includes("seen/tap")).toBe(false);
    }
  });
});

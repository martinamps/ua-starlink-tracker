/**
 * "Starlink wasn't working on my flight": a dated flight page whose date has
 * passed names the aircraft our stored rows last saw on the flight, on
 * United's host only. Each case is one sentence the page has to get right;
 * the assertions hold the answer's shape (which state, which aircraft, what
 * is and isn't claimed), not its wording.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  type AssignmentLogRow,
  getOldestAssignmentDate,
  pruneAssignmentLog,
} from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import { flownDepartures } from "../src/server/flown-answer";
import { type FlownCases, isoDay, seedFlownFlights } from "./fixtures/flown-flights";
import { makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

let db: Database;
let app: ReturnType<typeof createApp>;
let cases: FlownCases;

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - 3600) * 1000).toISOString()
  );
  cases = seedFlownFlights(db, now);
  app = createApp(db);
});
afterAll(() => setAssignmentFetcher(null));

interface Flown {
  status: number;
  html: string;
  text: string;
  /** data-flown of each answer panel, in page order. */
  states: string[];
  /** The past-flight answer's own text. */
  answer: string;
}

async function flownPage(fn: string, date: string, host = UA, query = ""): Promise<Flown> {
  const res = await app.dispatch(req(`/check-flight/${fn}/${date}${query}`, host));
  const html = await res.text();
  const section = html.match(/<section id="flown-answer"[\s\S]*?<\/section>/)?.[0] ?? "";
  return {
    status: res.status,
    html,
    text: readableText(html),
    states: [...section.matchAll(/data-flown="([a-z_]+)"/g)].map((m) => m[1]),
    answer: readableText(section.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " "),
  };
}

describe("a past flight on United's dated page", () => {
  test("names the aircraft still assigned at departure, and the change that led to it", async () => {
    const p = await flownPage("UA4775", cases.date);
    expect(p.status).toBe(200);
    expect(p.states).toEqual(["yes"]);
    expect(p.answer).toContain("N301ZZ");
    // The first aircraft seen and the one between are both named as replaced.
    expect(p.html).toContain('id="plane-swap"');
    expect(p.answer).toMatch(/N800ZZ first, then N302ZZ/);
    expect(p.answer).toContain("Starlink gained");
    // A plane this host has a page for is linked to it.
    expect(p.html).toContain('href="/fleet/N301ZZ"');
    // The live card and its re-check are gone: nothing about a flown flight changes.
    expect(p.html).not.toContain('id="flight-answer"');
    expect(p.html).not.toContain("We don't keep old aircraft assignments");
  });

  test("says a plane without Starlink flew it, with no change to report", async () => {
    const p = await flownPage("UA4776", cases.date);
    expect(p.states).toEqual(["no"]);
    expect(p.answer).toContain("N800ZZ");
    expect(p.html).not.toContain('id="plane-swap"');
    expect(p.answer).toMatch(/only aircraft we saw assigned/);
  });

  test("does not say a plane flew when it was last seen long before departure", async () => {
    const p = await flownPage("UA1", cases.date);
    expect(p.states).toEqual(["unconfirmed"]);
    expect(p.answer).toContain("N611ZZ");
    expect(p.answer).toMatch(/can't confirm which plane flew/);
    expect(p.answer).toMatch(/Another aircraft may have/);
  });

  test("does not say a plane flew once a later lookup no longer showed it", async () => {
    const p = await flownPage("UA3000", cases.date);
    expect(p.states).toEqual(["unconfirmed"]);
    expect(p.answer).toMatch(/no longer showed that aircraft/);
    // No green label on an aircraft we can't place on the flight.
    expect(p.answer).not.toContain("Starlink plane ");
  });

  test("names a plane we never checked without guessing its Wi-Fi", async () => {
    const p = await flownPage("UA2000", cases.date);
    expect(p.states).toEqual(["unknown"]);
    expect(p.answer).toContain("N777ZZ");
    expect(p.answer).toMatch(/no Wi-Fi record/);
    // Not on any roster of ours: named, never linked.
    expect(p.html).not.toContain('href="/fleet/N777ZZ"');
  });

  test("gives each leg of a multi-leg day its own aircraft", async () => {
    const p = await flownPage("UA1234", cases.date);
    expect(p.states).toEqual(["yes", "no"]);
    expect(p.answer).toMatch(/more than one leg/);
    expect(p.answer.indexOf("N301ZZ")).toBeLessThan(p.answer.indexOf("N800ZZ"));
    expect(p.answer).toContain("Starlink lost");

    const leg = await flownPage("UA1234", cases.date, UA, "?origin=DEN&destination=SFO");
    expect(leg.states).toEqual(["no"]);
    expect(leg.answer).not.toContain("N301ZZ");
  });

  test("shows both departures of a number that left one airport twice, as it cannot tell them apart", async () => {
    const p = await flownPage("UA777", cases.date);
    expect(p.states).toEqual(["yes", "no"]);
    expect(p.answer).toMatch(/more than 12 hours apart/);
    expect(p.answer).toMatch(/can't tell which was yours/);
    // Two departures are not a change of aircraft.
    expect(p.html).not.toContain('id="plane-swap"');
  });

  test("finds a regional flight logged under its operating number", async () => {
    const p = await flownPage("UA5720", cases.date);
    expect(p.states).toEqual(["yes"]);
    expect(p.answer).toContain("N302ZZ");
  });

  test("reads the year-long flown record once the log's week is over", async () => {
    const p = await flownPage("UA4775", cases.olderDate);
    expect(p.states).toEqual(["yes"]);
    expect(p.answer).toContain("N302ZZ");
  });

  test("says it has no aircraft on record, and marks its inference as one", async () => {
    const p = await flownPage("UA5366", cases.date);
    expect(p.states).toEqual(["none"]);
    expect(p.answer).toMatch(/can't name the plane/);
    expect(p.answer).toMatch(/deduction/);
    expect(p.answer).not.toMatch(/N\d{3}[A-Z]{2}/);
  });

  test("says so when the number has never been seen", async () => {
    const p = await flownPage("UA9999", cases.date);
    expect(p.status).toBe(200);
    expect(p.states).toEqual(["unknown_number"]);
    expect(p.html).toContain('content="noindex, follow"');
  });

  test("says where its records begin for a date before them", async () => {
    const p = await flownPage("UA4775", cases.tooOldDate);
    expect(p.states).toEqual(["before_records"]);
    expect(p.answer).toMatch(/records start on/);
  });

  test("says once that it cannot speak to the connection, then the site's own connection steps", async () => {
    const p = await flownPage("UA4775", cases.date);
    const note = p.html.match(/<section id="not-working"[\s\S]*?<\/section>/)?.[0] ?? "";
    const text = readableText(note);
    expect(text).toMatch(/don't know whether Starlink was switched on or working/);
    // The steps are /is-starlink-free's own sentence, not advice written here.
    const free = await (await app.dispatch(req("/is-starlink-free", UA))).text();
    const steps = "sign in with your MileagePlus number";
    expect(text).toContain(steps);
    expect(readableText(free)).toContain(steps);
    expect(note).toContain('href="/is-starlink-free"');
    // The page's words, not its markup: the stylesheet's content-hashed name
    // ("tailwind.3sp22bymdvpnj.css") once matched /VPN/i.
    const words = readableText(
      p.html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")
    );
    expect(words).toContain(steps);
    for (const advice of [/VPN/i, /Mbps/i, /restart/i, /airplane mode/i]) {
      expect(words).not.toMatch(advice);
    }
  });

  test("titles and describes the date it is about, and adds no address to the index", async () => {
    const p = await flownPage("UA4776", cases.date);
    const title = p.html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
    expect(title).toMatch(/^Did UA4776 on .+ Have Starlink Wi-Fi\?/);
    const description = p.html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
    expect(description).toContain("N800ZZ");
    // A number with a page of its own keeps that page canonical; one without is noindex.
    const known = await flownPage("UA5366", cases.date);
    expect(known.html).toContain(`<link rel="canonical" href="https://${UA}/check-flight/UA5366"`);
    expect(p.html).toContain('content="noindex, follow"');
  });

  test("leaves a date that has not passed to the live answer", async () => {
    const p = await flownPage("UA4775", isoDay(now + DAY));
    expect(p.states).toEqual([]);
    expect(p.html).toContain('id="flight-answer"');
  });
});

describe("the lookup on United's /is-starlink-free", () => {
  test("asks for the flight and its date, and says what the answer covers", async () => {
    const html = await (await app.dispatch(req("/is-starlink-free", UA))).text();
    const section = html.match(/<section id="not-working"[\s\S]*?<\/section>/)?.[0] ?? "";
    expect(readableText(section)).toContain("Starlink wasn't working on your flight?");
    const form = section.match(/<form[^>]*id="flown-flight-search"[\s\S]*?<\/form>/)?.[0] ?? "";
    expect(form).toContain('action="/check-flight"');
    expect(form).toMatch(/<input[^>]*type="date"[^>]*required/);
    expect(readableText(section)).toMatch(/can't tell you whether the service was down/);
    // The traveller's words head the section once; they are no list of phrases.
    expect(readableText(html).match(/wasn't working/g)?.length).toBe(1);
  });

  test("is absent while no past flight can be looked up", async () => {
    const empty = createApp(makeFreshDb());
    const html = await (await empty.dispatch(req("/is-starlink-free", UA))).text();
    expect(html).not.toContain('id="not-working"');
  });
});

describe("hosts that don't answer past flights", () => {
  test("Alaska's past-date page is the one it was", async () => {
    const res = await app.dispatch(req(`/check-flight/AS100/${cases.date}`, AS));
    const html = await res.text();
    expect(html).not.toContain('id="flown-answer"');
    expect(html).not.toContain('id="not-working"');
  });

  test("the hub's /is-starlink-free and llms.txt carry none of it", async () => {
    for (const host of [HUB, AS]) {
      const llms = await (await app.dispatch(req("/llms.txt", host))).text();
      expect(llms).not.toContain("wasn't working");
    }
    const hub = await (await app.dispatch(req("/is-starlink-free", HUB))).text();
    expect(hub).not.toContain('id="not-working"');
    const ua = await (await app.dispatch(req("/llms.txt", UA))).text();
    expect(ua).toMatch(/"Starlink wasn't working on my flight"/);
    expect(ua).toMatch(/cannot say whether the service was down/);
  });
});

describe("the stored rows behind it", () => {
  const row = (over: Partial<AssignmentLogRow>): AssignmentLogRow => ({
    airline: "UA",
    flight_number: "UA1",
    dep_date: "2026-01-10",
    departure_airport: "DEN",
    arrival_airport: "ORD",
    tail_number: "N1AA",
    starlink: 1,
    departure_time: 1_000_000,
    arrival_time: 1_007_200,
    first_seen: 900_000,
    last_seen: 999_000,
    ...over,
  });
  const describeTail = () => ({ aircraft: null, href: null });

  test("the aircraft last seen is the record, and an earlier one makes it a change", () => {
    const { departures, repeated } = flownDepartures(
      [row({}), row({ tail_number: "N2BB", starlink: 0, first_seen: 800_000, last_seen: 850_000 })],
      describeTail
    );
    expect(repeated).toEqual([]);
    expect(departures).toHaveLength(1);
    expect(departures[0]).toMatchObject({ tail: "N1AA", starlink: true, confirmed: true });
    expect(departures[0].swap).toMatchObject({ from: "N2BB", to: "N1AA", change: "gained" });
  });

  test("a change to or from a plane we never verified says which one that is", () => {
    const swapOf = (to: Partial<AssignmentLogRow>, from: Partial<AssignmentLogRow>) =>
      flownDepartures(
        [row(to), row({ tail_number: "N2BB", first_seen: 800_000, last_seen: 850_000, ...from })],
        describeTail
      ).departures[0].swap;
    const unverified = { starlink_unverified: true as const };
    expect(swapOf(unverified, { starlink: 0 })).toMatchObject({ change: "gained", probably: "to" });
    expect(swapOf({}, unverified)).toMatchObject({ change: "same", probably: "from" });
    expect(swapOf(unverified, unverified)).toMatchObject({ change: "same", probably: "both" });
    expect(swapOf({}, {})).not.toHaveProperty("probably");
  });

  test("an ICAO and an IATA spelling of one airport are one departure", () => {
    const { departures } = flownDepartures(
      [row({}), row({ departure_airport: "KDEN", tail_number: "N2BB", last_seen: 990_000 })],
      describeTail
    );
    expect(departures).toHaveLength(1);
  });

  test("a withdrawal survives the move to the flown record", () => {
    const fresh = makeFreshDb();
    const dep = now - 20 * DAY;
    fresh
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen, withdrawn_at)
         VALUES ('UA', 'UA1', ?, 'DEN', 'ORD', 'N1AA', 1, ?, ?, ?, ?, ?)`
      )
      .run(isoDay(dep), dep, dep + 7200, dep - 7200, dep - 3600, dep - 1800);
    pruneAssignmentLog(fresh, now);
    const kept = fresh.query("SELECT withdrawn_at FROM flown_assignments").all() as {
      withdrawn_at: number | null;
    }[];
    expect(kept).toEqual([{ withdrawn_at: dep - 1800 }]);
    expect(getOldestAssignmentDate(fresh, ["UA"])).toBe(isoDay(dep));
    expect(getOldestAssignmentDate(fresh, ["AS"])).toBeNull();
  });
});

/**
 * The undated flight page's search description is shown for weeks after it was
 * written, so it gives what the flight usually gets, by the page's own rules
 * and figures, and the month that figure is from. It never says what one day's
 * plane has, however firm the page's opening is, and it asks for a date.
 *
 * Every case is a kind of usual answer (usualAnswer's basis) or an edge of
 * the length limit; the pages themselves are read at the end.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { type AircraftTiming, dateInvites } from "../src/airlines/aircraft-timing";
import type { FlightFacts } from "../src/components/check-flight/types";
import { usualAnswer, usualDescription } from "../src/components/check-flight/usual";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addFleet, addFlight, addPlane, makeSyntheticDb, readableText, req } from "./helpers";
import { expectLastingDescription } from "./lasting-description";

const MAX = 158;
const NOW = Date.parse("2026-12-26T12:00:00Z") / 1000;
const UNITED: AircraftTiming = { by: "airline", days: 2 };
const ALASKA: AircraftTiming = { by: "source", days: 2 };
const QATAR: AircraftTiming = { by: "schedule", days: 8 };

const facts = (over: Partial<FlightFacts> = {}): FlightFacts => ({
  flightNumber: "UA1104",
  airlineName: "United Airlines",
  observedTotal: 0,
  observedStarlink: 0,
  prediction: null,
  typeRule: null,
  aircraftTypes: [],
  lastStarlink: null,
  routes: [],
  upcoming: [],
  siblings: [],
  ...over,
});
const alaska = (over: Partial<FlightFacts> = {}) =>
  facts({ flightNumber: "AS2048", airlineName: "Alaska Airlines", ...over });
const odds = (probability: number, n_observations = 40) => ({
  prediction: { probability, n_observations, confidence: "high" as const },
});
const united = (f: FlightFacts, now = NOW) => usualDescription(f, UNITED, "United", now, MAX);
const forAlaska = (f: FlightFacts, now = NOW) => usualDescription(f, ALASKA, "Alaska", now, MAX);

const E175 = { probability: 1, label: "Regional (E175)", fleetWide: { per: null, asOf: null } };
const HAWAIIAN = { ...E175, label: "Hawaiian-operated (A330/A321neo)" };
const MAINLINE = "Mainline (737/787)";

describe("what the description says", () => {
  test("a flight with history: its odds, the month, and the invitation", () => {
    expect(united(facts(odds(0.57)))).toBe(
      "United Airlines flight UA1104 has about 57% Starlink odds, weighted to recent UA1104 flights, as of December 2026. Enter your date to check your plane."
    );
  });

  test("one leg's odds name the leg, as the page's opening does", () => {
    const said = united(facts({ ...odds(0.09), oddsLeg: { origin: "SFO", destination: "TPE" } }));
    expect(said).toStartWith("United Airlines flight UA1104 from SFO to TPE has about 9% ");
    expectLastingDescription(said);
  });

  test("a type that always has it: usual, never a yes", () => {
    const f = alaska({ typeRule: E175 });
    expect(usualAnswer(f).sentence).toStartWith("Yes: ");
    expect(forAlaska(f)).toBe(
      "AS2048 usually flies regional E175 aircraft, and every one has Starlink, as of December 2026. Enter your date to check your plane."
    );
  });

  test("a type that never has it: usual, never a no", () => {
    const f = alaska({ typeRule: { ...E175, probability: 0, label: "Regional (Q400)" } });
    expect(usualAnswer(f).sentence).toStartWith("No: ");
    expect(forAlaska(f)).toStartWith(
      "AS2048 usually flies regional Q400 aircraft, which don't have Starlink, as of December 2026."
    );
  });

  test("a number we haven't seen lately: that first, with the day, then the type", () => {
    const f = (lastSeen: number | null, typeRule = E175) =>
      alaska({ typeRule: { ...typeRule, unseen: { lastSeen } } });
    const seen = Date.parse("2026-12-01T18:00:00Z") / 1000;
    expect(forAlaska(f(seen))).toBe(
      "We haven't seen AS2048 since Dec 1. If it still flies, it's on regional E175 aircraft, and every one has Starlink. Enter your date to check your plane."
    );
    expect(forAlaska(f(null))).toStartWith("We haven't seen AS2048 fly. If ");
    // Past the new year the day brings its year, and the text still fits whole.
    for (const rule of [E175, HAWAIIAN]) {
      const later = forAlaska(f(seen, rule), Date.parse("2027-01-09T00:00:00Z") / 1000);
      expect(later).toStartWith("We haven't seen AS2048 since Dec 1, 2026. ");
      expect(later).toContain(" Enter your date");
      expectLastingDescription(later);
    }
  });

  test("the band's share by the airline's chart keeps the chart's own date, and no other", () => {
    const f = alaska({
      typeRule: {
        probability: 36 / 244,
        label: MAINLINE,
        fleetWide: { per: "Alaska", asOf: "2026-12-01" },
      },
    });
    const said = forAlaska(f);
    expect(said).toStartWith(usualAnswer(f).sentence);
    expect(said).toContain("(Dec 1, 2026)");
    expect(said).not.toContain("as of");
  });

  test("the aircraft that fly it: their share, none of them, or that it depends", () => {
    const by = (probability: number | null) =>
      forAlaska(
        alaska({
          typeRule: {
            probability,
            label: MAINLINE,
            aircraft: "The 787-9 is on all 17 departures since Nov 27, 2026.",
          },
        })
      );
    expect(by(0.18)).toStartWith(
      "About 18% of the aircraft that fly AS2048 have Starlink, as of December 2026. "
    );
    expect(by(0)).toStartWith(
      "AS2048 usually flies aircraft without Starlink, as of December 2026. "
    );
    expect(by(0)).not.toContain("0%");
    expect(by(null)).toStartWith("Starlink on AS2048 depends on the aircraft that flies it. ");
  });

  test("little or no history says so, in the page's words", () => {
    const cold = (method: string) =>
      facts({ prediction: { probability: 0.12, n_observations: 0, confidence: "low", method } });
    const thin = [
      cold("fleet_prior_mainline"),
      cold("fleet_prior_express"),
      facts({ observedTotal: 14, observedStarlink: 3 }),
      alaska({ observedTotal: 4, observedStarlink: 3, aircraftSite: "alaskaair.com" }),
      alaska(),
    ];
    for (const f of thin) {
      const said = united(f);
      expect(said).toStartWith(`${usualAnswer(f).sentence.slice(0, -1)}, as of December 2026. `);
      expectLastingDescription(said);
    }
  });
});

describe("whatever the answer", () => {
  const all: [string, FlightFacts][] = [
    ...[0, 0.004, 0.57, 0.995, 1].map((p): [string, FlightFacts] => [`odds ${p}`, facts(odds(p))]),
    ["one leg's odds", facts({ ...odds(0.995), oddsLeg: { origin: "SFO", destination: "TPE" } })],
    ["always", alaska({ typeRule: E175 })],
    ["always, the longest type", alaska({ typeRule: HAWAIIAN })],
    ["not seen", alaska({ typeRule: { ...HAWAIIAN, unseen: { lastSeen: NOW - 40 * 86400 } } })],
    ["checks", alaska({ observedTotal: 1234, observedStarlink: 1200, aircraftSite: "x" })],
    ["nothing", alaska()],
  ];
  const days = ["2026-09-30T23:59:59Z", "2026-12-31T23:59:59Z", "2027-01-01T00:00:00Z"];

  test.each(all)("%s: whole, inside the limit, and no one day's answer", (_name, f) => {
    for (const day of days) {
      for (const [timing, name] of [
        [UNITED, "United"],
        [ALASKA, "Alaska"],
        [QATAR, "Qatar"],
      ] as const) {
        expectLastingDescription(usualDescription(f, timing, name, Date.parse(day) / 1000, MAX));
      }
    }
  });

  test("the invitation is the longest that fits, and goes before a word of the answer does", () => {
    const f = alaska();
    const [whole, plain, short] = dateInvites(ALASKA, "Alaska");
    const at = (max: number) => usualDescription(f, ALASKA, "Alaska", NOW, max);
    const said = "No Starlink history for AS2048 yet, as of December 2026.";
    expect(at(MAX)).toBe(`${said} ${whole}`);
    expect(at(MAX - 25)).toBe(`${said} ${plain}`);
    expect(at(said.length + short.length + 1)).toBe(`${said} ${short}`);
    expect(at(said.length)).toBe(said);
  });

  test("the month is the UTC month it is written in", () => {
    expect(united(facts(odds(0.5)), Date.parse(days[1]) / 1000)).toContain("as of December 2026");
    expect(united(facts(odds(0.5)), Date.parse(days[2]) / 1000)).toContain("as of January 2027");
  });
});

describe("the page's own head", () => {
  const FN = "UA5763";
  let db: Database | undefined;
  afterEach(() => {
    setSystemTime();
    db?.close();
    db = undefined;
  });

  function seed() {
    setSystemTime(new Date(NOW * 1000));
    db = makeSyntheticDb();
    addPlane(db, "N601UX", "Starlink", { aircraft: "ERJ-175" });
    addFleet(db, "N601UX", "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
    return createApp(db);
  }
  const departs = NOW + 20 * 3600;
  const fly = () =>
    addFlight(db as Database, "N601UX", FN, "DEN", departs, {
      arrivalAirport: "EWR",
      lastUpdated: NOW - 1800,
    });
  async function head(
    app: ReturnType<typeof createApp>,
    path = `/check-flight/${FN}`,
    host = "unitedstarlinktracker.com"
  ) {
    const res = await app.dispatch(req(path, host));
    const html = await res.text();
    const meta = (name: string) =>
      readableText(
        html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`))?.[1] ?? ""
      );
    return {
      text: readableText(html.replace(/<!-- -->/g, "")),
      search: meta("description"),
      shared: meta("og:description"),
      title: html.match(/<title>([^<]*)</)?.[1],
    };
  }

  test("the day's plane changes the opening and the share text, never the search description", async () => {
    const app = seed();
    addFlight(db as Database, "N601UX", FN, "DEN", NOW + 96 * 3600, { arrivalAirport: "EWR" });
    const before = await head(app);
    fly();
    const after = await head(createApp(db as Database));
    expect(after.text).toContain("Yes: as of ");
    expect(after.shared).toStartWith("Yes: as of ");
    expect(after.search).toBe(before.search);
    expect(after.title).toBe(before.title as string);
    expectLastingDescription(after.search);
  });

  test("its figure is the one the page prints for other dates", async () => {
    const app = seed();
    fly();
    db?.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, airline, tail_confirmed)
       VALUES ('N601UX', 'united', ?, 1, 'Starlink', ?, 'UA', 1)`
    ).run(NOW - 86400, FN);
    const { text, search } = await head(app);
    const figure = search.match(/^United Airlines flight UA5763 has (.*?), as of /)?.[1];
    expect(figure).toMatch(/% Starlink odds, weighted to recent UA5763 flights$/);
    expect(text).toContain(`On other dates: ${figure}.`);
  });

  test("a page with a date still describes its date", async () => {
    const app = seed();
    fly();
    const day = airportLocalDate("DEN", departs);
    const { search, shared } = await head(app, `/check-flight/${FN}/${day}`);
    expect(search).toStartWith(`Yes — ${FN} on `);
    expect(shared).toBe(search);
  });

  test("a date we send no answer for keeps its page's description too", async () => {
    const app = seed();
    db?.query(
      `INSERT INTO flight_routes
         (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('QR701', 'DOH', 'JFK', 50400, ?, ?, 9)`
    ).run(NOW - 30 * 86400, NOW - 3600);
    const host = "qatarstarlinktracker.com";
    const undated = await head(app, "/check-flight/QR701", host);
    const dated = await head(app, "/check-flight/QR701/2026-12-27", host);
    expectLastingDescription(undated.search);
    expect(dated.search).toStartWith("Does Qatar Airways QR701 ");
    expect(dated.search).toContain("Pick a date for ");
    expect(dated.shared).toBe(undated.shared);
  });
});

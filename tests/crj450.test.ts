/**
 * United's CRJ450 is a CRJ200 rebuilt with Starlink (United release, Dec 16,
 * 2026), first flying Chicago O'Hare to South Bend on Dec 18, 2026. Until we
 * verify a rebuilt tail, its flights look like the CRJ200's in every feed we
 * read, and the CRJ200's zero share would price them as "no". These hold:
 * a search for the CRJ450 lands on a page of ours that says what United
 * announced and what we verified; the CRJ200 page stops promising no Wi-Fi;
 * and a flight on a route United named for the CRJ450, whose odds rest on
 * CRJ200s, gets no figure from type alone. Alaska and the hub are untouched.
 *
 * Every date here is fixed: the clock is set, never read.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { normalizeAircraftType } from "../src/airlines/aircraft-families";
import { aircraftTypeFaq, typeFactsFor } from "../src/airlines/aircraft-pages";
import { AIRLINES } from "../src/airlines/registry";
import {
  CONVERSION_FAMILY_SHARE,
  announcedAnswer,
  announcedDescription,
  announcedFaq,
  announcedType,
  conversionFrom,
  conversionOddsNote,
  conversionOnFlight,
  conversionsFor,
  onConversionRoute,
} from "../src/airlines/type-conversions";
import { resolveFlightVerdict, verdictSummary } from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import {
  getAircraftTypePageData,
  negativeRecheckPlan,
  syncSpreadsheetToFleet,
  updateDatabase,
  upsertFleetAircraft,
} from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { oddsConversion, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import type { AircraftTypePageData, FleetStats, FleetTail } from "../src/types";
import { FLEET_SHEETS, fetchAllSheets, reconcileSheetTabs } from "../src/utils/utils";
import {
  addFleet,
  addFlight,
  addPlane,
  makeFreshDb,
  mcpTool,
  readableText,
  req,
  utc,
} from "./helpers";

const UA = "unitedstarlinktracker.com";
const CRJ450 = conversionsFor("UA")[0];

describe("the CRJ450's type strings", () => {
  test.each([
    "CRJ450",
    "CRJ-450",
    "CRJ 450",
    "Mitsubishi CRJ-450",
    "Bombardier CRJ450",
    "MHI RJ CRJ-450",
  ])("%s is a CRJ-450", (raw) => {
    expect(normalizeAircraftType(raw)).toBe("CRJ-450");
  });

  // The airframe's own names, which FR24 and ADS-B give a rebuilt jet too.
  test.each(["CRJ2", "Bombardier CRJ-200LR", "Mitsubishi CRJ-200", "CRJ-200"])(
    "%s stays a CRJ-200",
    (raw) => {
      expect(normalizeAircraftType(raw)).toBe("CRJ-200");
    }
  );

  test("the other CRJs keep their families", () => {
    expect(normalizeAircraftType("Mitsubishi CRJ-550")).toBe("CRJ-550");
    expect(normalizeAircraftType("Mitsubishi CRJ-701ER")).toBe("CRJ-700");
  });
});

describe("conversionOnFlight", () => {
  const crj200 = new Map([["CRJ-200", 5]]);
  const ordSbn = [{ origin: "ORD", destination: "SBN" }];

  test("United alone rebuilds a type; Alaska and the hub have none", () => {
    expect(conversionsFor("UA").map((c) => c.to)).toEqual(["CRJ-450"]);
    for (const code of ["AS", "HA", "QR", "AF", "ALL"]) expect(conversionsFor(code)).toEqual([]);
    expect(conversionOnFlight("AS", ordSbn, crj200, "2026-12-20", "2026-12-20")).toBeNull();
  });

  test("either direction, and the K-prefixed ICAO form", () => {
    expect(onConversionRoute(CRJ450, "ORD", "SBN")).toBe(true);
    expect(onConversionRoute(CRJ450, "SBN", "ORD")).toBe(true);
    expect(onConversionRoute(CRJ450, "KORD", "KFWA")).toBe(true);
    expect(onConversionRoute(CRJ450, "ord", "fwa")).toBe(true);
    expect(onConversionRoute(CRJ450, "ORD", "MKE")).toBe(false);
    expect(onConversionRoute(CRJ450, "SBN", "FWA")).toBe(false);
    expect(onConversionRoute(CRJ450, "ORD", null)).toBe(false);
  });

  test("a dated ask counts from the first flight, an undated one from the announcement", () => {
    expect(conversionOnFlight("UA", ordSbn, crj200, "2026-12-17", "2026-12-16")).toBeNull();
    expect(conversionOnFlight("UA", ordSbn, crj200, "2026-12-18", "2026-12-16")).toBe(CRJ450);
    expect(conversionOnFlight("UA", ordSbn, crj200, null, "2026-12-15")).toBeNull();
    expect(conversionOnFlight("UA", ordSbn, crj200, null, "2026-12-16")).toBe(CRJ450);
  });

  test("only where the old type carries the odds", () => {
    const at = (crj: number, e175: number) =>
      conversionOnFlight(
        "UA",
        ordSbn,
        new Map([
          ["CRJ-200", crj],
          ["E175", e175],
        ]),
        "2026-12-20",
        "2026-12-20"
      );
    expect(at(1, 1)).toBe(CRJ450);
    expect(CONVERSION_FAMILY_SHARE).toBe(0.5);
    expect(at(1, 3)).toBeNull();
    expect(at(0, 4)).toBeNull();
    // No draws behind the figure: nothing to say it rests on CRJ200s.
    expect(conversionOnFlight("UA", ordSbn, new Map(), "2026-12-20", "2026-12-20")).toBeNull();
  });

  test("a route United didn't name keeps the CRJ200's share", () => {
    const ordMke = [{ origin: "ORD", destination: "MKE" }];
    expect(conversionOnFlight("UA", ordMke, crj200, "2026-12-20", "2026-12-20")).toBeNull();
  });

  test("the note names United's words and gives no figure", () => {
    const note = conversionOddsNote(CRJ450, "United");
    expect(note).toContain("CRJ450");
    expect(note).toContain("Dec 18, 2026");
    expect(note).toContain("Dec 16, 2026");
    expect(note).not.toMatch(/\d+%/);
  });
});

const tail = (t: string, family: string, provider: FleetTail["provider"]): FleetTail => ({
  tail: t,
  type: family,
  family,
  provider,
  fleet: "express",
  verified_at: null,
});

describe("the announced page's words", () => {
  test("no tail yet: United's word, and none verified", () => {
    const m = announcedType(CRJ450, "United", "united.com", []);
    const a = announcedAnswer(m);
    expect(a.headline).toBe("Yes, per United.");
    expect(a.sentence).toContain("We haven't verified a CRJ450 on united.com yet.");
    expect(announcedDescription(m)).toContain("None verified by us yet.");
    expect(announcedDescription(m).length).toBeLessThanOrEqual(158);
  });

  test("a CRJ450 tail with no Starlink read yet is named, never claimed", () => {
    const m = announcedType(CRJ450, "United", "united.com", [
      { family: "CRJ-450", tails: [tail("N401SW", "CRJ-450", "unknown")] },
    ]);
    expect(m.unchecked.map((t) => t.tail)).toEqual(["N401SW"]);
    expect(m.verified).toEqual([]);
    expect(announcedAnswer(m).sentence).toContain("We haven't verified");
  });

  test("an unconverted CRJ200 counts for nothing; one reading Starlink is shown apart", () => {
    const m = announcedType(CRJ450, "United", "united.com", [
      {
        family: "CRJ-200",
        tails: [tail("N402SW", "CRJ-200", "none"), tail("N403SW", "CRJ-200", "starlink")],
      },
      { family: "CRJ-450", tails: [tail("N404SW", "CRJ-450", "starlink_listed")] },
    ]);
    expect(m.verified).toEqual([]);
    expect(m.verifiedOldName.map((t) => t.tail)).toEqual(["N403SW"]);
    expect(m.listed.map((t) => t.tail)).toEqual(["N404SW"]);
    const s = announcedAnswer(m).sentence;
    expect(s).toContain("We've verified one with Starlink on united.com.");
    expect(s).toContain("The fleet sheet lists one more with Starlink, not yet verified by us.");
  });

  test("the FAQ dates and sources United's words", () => {
    const faq = announcedFaq(announcedType(CRJ450, "United", "united.com", []));
    expect(faq.length).toBeGreaterThanOrEqual(3);
    expect(faq[0].q).toBe("Does the United CRJ450 have Starlink?");
    expect(faq.some((f) => f.a.includes("Dec 16, 2026 release"))).toBe(true);
  });

  test("United's release is a fact on both type pages, from a press copy", () => {
    for (const slug of ["crj-200", "crj-450"]) {
      const f = typeFactsFor("UA", slug).find((x) => x.asOf === "2026-12-16");
      expect(f?.source.url).toContain("prnewswire.com");
      expect(f?.source.url).toBe(CRJ450.source.url);
    }
  });
});

describe("pages and flight answers (synthetic, clock set to Dec 19, 2026)", () => {
  const now = utc("2026-12-19T15:00:00Z");
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const CRJ200S = ["N460SW", "N461SW", "N462SW", "N463SW", "N464SW", "N465SW"];
  const E175S = ["N601YX", "N602YX", "N603YX", "N604YX"];

  const flown = (fn: string, tailNumber: string, dep: number, pair: [string, string]) =>
    db
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(
        fn,
        departureLocalDate(pair[0], dep),
        pair[0],
        pair[1],
        tailNumber,
        dep,
        dep + 3600,
        dep,
        dep
      );
  const checked = (fn: string, tailNumber: string, t: number, wifi: string | null) =>
    db
      .query(
        `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
         VALUES (?, 'united', ?, ?, ?, ?, 1, 'UA')`
      )
      .run(tailNumber, t, wifi === "Starlink" ? 1 : 0, wifi, fn);
  const week = (fn: string, pair: [string, string], tails: string[], wifi: string | null) => {
    db.query(
      `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, 3600, ?, ?, 20)`
    ).run(fn, pair[0], pair[1], now - 30 * DAY_SEC, now - 3600);
    for (let d = 1; d <= 7; d++) {
      const dep = now - d * DAY_SEC;
      flown(fn, tails[d % tails.length], dep, pair);
      checked(fn, tails[d % tails.length], dep, wifi);
    }
  };

  beforeAll(() => {
    setSystemTime(new Date(now * 1000));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    for (const t of CRJ200S) {
      addFleet(db, t, "negative", { aircraftType: "Bombardier CRJ-200LR", verifiedWifi: "None" });
    }
    for (const t of E175S) {
      addPlane(db, t, "Starlink", { aircraft: "Embraer E175" });
      addFleet(db, t, "confirmed", { aircraftType: "Embraer E175", verifiedWifi: "Starlink" });
    }
    // A route United named for the CRJ450, flown by CRJ200s.
    week("UA5001", ["ORD", "SBN"], CRJ200S, "None");
    // A CRJ200 route United didn't name.
    week("UA5002", ["ORD", "MKE"], CRJ200S, "None");
    // A named route flown by Starlink E175s: its odds don't rest on CRJ200s.
    week("UA5003", ["ORD", "FWA"], E175S, "Starlink");
    // The CRJ200 route again, with tomorrow's departure assigned a Starlink E175.
    week("UA5004", ["ORD", "SBN"], CRJ200S, "None");
    addFlight(db, E175S[0], "UA5004", "ORD", now + 20 * 3600, { arrivalAirport: "SBN" });
    // Flown by Starlink E175s, logged each day, with only today's departure
    // in the schedule: yesterday is a logged sighting and no schedule row.
    week("UA5005", ["ORD", "FWA"], E175S, "Starlink");
    addFlight(db, E175S[1], "UA5005", "ORD", now + 2 * 3600, {
      arrivalAirport: "FWA",
      lastUpdated: now - 2 * DAY_SEC,
    });
    app = createApp(db);
  });
  afterAll(() => {
    setAssignmentFetcher(null);
    setSystemTime();
  });

  const reader = () => createReaderFactory(db)("UA");
  const verdict = (fn: string, date: string, leg?: { origin: string; destination: string }) =>
    resolveFlightVerdict(AIRLINES.UA, reader(), fn, date, { now, lookupTail: null, leg });

  test("a CRJ200 flight on a CRJ450 route gets no figure and says why", async () => {
    const v = await verdict("UA5001", "2026-12-21");
    expect(v.kind).toBe("no_model");
    if (v.kind !== "no_model") return;
    expect(v.answer.kind === "no_model" && v.answer.reason).toContain("CRJ450");
    const s = verdictSummary(v);
    expect(s.hasStarlink).toBeNull();
    expect(s.probability).toBeNull();
  });

  test("scoped to the leg, the same", async () => {
    const v = await verdict("UA5001", "2026-12-21", { origin: "ORD", destination: "SBN" });
    expect(v.kind).toBe("no_model");
  });

  test("a CRJ200 route United didn't name keeps its prediction", async () => {
    const v = await verdict("UA5002", "2026-12-21");
    expect(v.kind).toBe("prediction");
  });

  test("a named route flown by Starlink jets keeps its odds", async () => {
    const v = await verdict("UA5003", "2026-12-21");
    expect(v.kind).toBe("prediction");
    if (v.kind === "prediction") expect(v.pred.probability).toBeGreaterThan(0.5);
  });

  test("the predictor's own figure is unchanged; the conversion is said beside it", () => {
    const r = reader();
    expect(predictLegOrFlight(r, "UA5001", null, null, now).probability).toBeLessThan(0.2);
    expect(oddsConversion(r, "UA5001", null, null, "2026-12-21", now)).toBe(CRJ450);
    expect(oddsConversion(r, "UA5002", null, null, "2026-12-21", now)).toBeNull();
    // Before the first flight a CRJ200 is all that can fly it.
    expect(oddsConversion(r, "UA5001", null, null, "2026-12-17", now)).toBeNull();
  });

  test("REST check-flight: hasStarlink null, no probability, the reason as its message", async () => {
    const r = await app.dispatch(
      req("/api/check-flight?flight_number=UA5001&date=2026-12-21", UA, {
        headers: { "x-forwarded-for": "127.0.0.1" },
      })
    );
    expect(r.status).toBe(200);
    const body = (await r.json()) as Record<string, unknown>;
    expect(body.hasStarlink).toBeNull();
    expect(body.prediction).toBeUndefined();
    expect(String(body.message)).toContain("CRJ450");
    expect(String(body.message)).not.toMatch(/\d+% Starlink/);
  });

  test("/api/predict-flight and the undated flight page give no figure", async () => {
    const api = (await (
      await app.dispatch(
        req("/api/predict-flight?flight_number=UA5001", UA, {
          headers: { "x-forwarded-for": "127.0.0.1" },
        })
      )
    ).json()) as Record<string, unknown>;
    expect(api.probability).toBeUndefined();
    expect(String(api.message)).toContain("CRJ450");
    const page = await (
      await app.dispatch(
        req("/check-flight/UA5001", UA, {
          headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" },
        })
      )
    ).text();
    expect(readableText(page)).toContain("CRJ450");
    expect(page).not.toMatch(/\d+% Starlink odds, weighted to recent UA5001/);
  });

  // United's note already says when to check again; the page adds no second
  // timing line after it, bare or asked from one end.
  for (const path of [
    "/check-flight/UA5001",
    "/check-flight/UA5001?origin=ORD",
    "/check-flight/UA5001?destination=SBN",
    "/check-flight/UA5001?origin=ORD&destination=SBN",
  ]) {
    test(`the undated page states the note's timing once: ${path}`, async () => {
      const text = readableText(
        await (
          await app.dispatch(
            req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
          )
        ).text()
      );
      const h1 = text.indexOf("<h1");
      const p = text.indexOf("<p", h1);
      const dek = text.slice(text.indexOf(">", p) + 1, text.indexOf("</p>", p));
      expect(dek).toStartWith("United named this route for its new CRJ450");
      expect(dek).toEndWith(
        "Check again once the aircraft is assigned, about 2 days before departure."
      );
      expect(dek.match(/about 2 days before departure/g)?.length).toBe(1);
      expect(dek).not.toContain("A firm answer comes");
    });
  }

  test("under an assigned departure, the other dates' note keeps United's capital", async () => {
    const page = await (
      await app.dispatch(
        req("/check-flight/UA5004", UA, {
          headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" },
        })
      )
    ).text();
    const text = readableText(page);
    expect(text).toContain("On other dates: United named this route for its new CRJ450");
    expect(text).not.toContain("united named");
  });

  // The odds tool once answered a dated ask from the number's past planes
  // alone, and told people to wait for an aircraft already assigned.
  test("MCP predict_flight_starlink on a day with its plane assigned answers from that plane", async () => {
    const odds = await mcpTool(app, UA, "predict_flight_starlink", {
      flight_number: "UA5004",
      date: "2026-12-20",
    });
    const check = await mcpTool(app, UA, "check_flight", {
      flight_number: "UA5004",
      date: "2026-12-20",
    });
    expect(odds.isError).toBeFalsy();
    expect(odds.text).toContain("already assigned");
    expect(odds.text).toContain("check_flight");
    expect(odds.text).toContain(E175S[0]);
    expect(odds.text).toContain(check.text);
    expect(odds.text).not.toMatch(
      /once the aircraft is assigned|check again (?:then|closer|1-2 days)/i
    );
  });

  // A past day with no schedule row but a listed tail logged on the flight:
  // check_flight on United's site reads the schedule and a live lookup, and
  // the odds tool reads back only a logged no in that lookup's place, so it
  // answers as it did before, with no lookup.
  test("MCP predict_flight_starlink on a past day with only a logged sighting keeps its odds and looks nothing up", async () => {
    let lookups = 0;
    setAssignmentFetcher(async () => {
      lookups++;
      return [];
    });
    try {
      const odds = await mcpTool(app, UA, "predict_flight_starlink", {
        flight_number: "UA5005",
        date: "2026-12-18",
      });
      expect(odds.text).not.toContain("already assigned");
      expect(odds.text).toMatch(/\*\*UA5005\*\*: ~?\d+% Starlink probability/);
      expect(lookups).toBe(0);
    } finally {
      setAssignmentFetcher(async () => []);
    }
  });

  test("MCP predict_flight_starlink with no plane on the day keeps the CRJ450 note", async () => {
    for (const [fn, date] of [
      ["UA5004", "2026-12-21"],
      ["UA5001", "2026-12-20"],
    ]) {
      const odds = await mcpTool(app, UA, "predict_flight_starlink", { flight_number: fn, date });
      expect(odds.text).toContain("CRJ450");
      expect(odds.text).not.toContain("already assigned");
    }
    const undated = await mcpTool(app, UA, "predict_flight_starlink", { flight_number: "UA5004" });
    expect(undated.text).not.toContain("already assigned");
  });

  test("the CRJ450 page is served from United's word, indexed, and claims no tail", async () => {
    const r = await app.dispatch(req("/fleet/crj-450", UA, { headers: { Accept: "text/html" } }));
    expect(r.status).toBe(200);
    const html = await r.text();
    const text = readableText(html);
    expect(text).toContain("Does the United CRJ450 have Starlink?");
    expect(text).toContain("Dec 18, 2026");
    expect(text).toContain("No CRJ450 is verified yet.");
    expect(html).toContain(CRJ450.source.url);
    expect(html).not.toContain("noindex");
    expect(html).toContain('"@type":"FAQPage"');
    const alias = await app.dispatch(req("/fleet/CRJ450", UA));
    expect(alias.status).toBe(301);
    expect(alias.headers.get("location")).toBe(`https://${UA}/fleet/crj-450`);
    const sitemap = await (await app.dispatch(req("/sitemap.xml", UA))).text();
    expect(sitemap).toContain(`https://${UA}/fleet/crj-450</loc>`);
  });

  test("the CRJ200 page names the rebuild and promises no 'no Wi-Fi'", async () => {
    const r = await app.dispatch(req("/fleet/crj-200", UA, { headers: { Accept: "text/html" } }));
    expect(r.status).toBe(200);
    const html = await r.text();
    const text = readableText(html);
    expect(text).toContain("United is rebuilding CRJ200s as CRJ450s with Starlink.");
    expect(html).toContain('href="/fleet/crj-450"');
    expect(text).not.toContain("expect no Wi-Fi");
    const data = getAircraftTypePageData(db, "UA", "crj-200") as AircraftTypePageData;
    const faq = aircraftTypeFaq(data, { ...conversionDef("crj-200") }, [], null);
    expect(faq.some((f) => f.q === "Will United's CRJ200s get Starlink?")).toBe(true);
  });

  test("the fleet find box sends every spelling of the CRJ450 to its page", async () => {
    for (const q of ["CRJ450", "crj-450", "CRJ 450", " crj450 ", "Bombardier CRJ450"]) {
      const r = await app.dispatch(req(`/fleet?q=${encodeURIComponent(q)}`, UA));
      expect(r.status, q).toBe(302);
      expect(r.headers.get("location"), q).toBe(`https://${UA}/fleet/crj-450`);
    }
  });

  test("Alaska's find box sends no one to a CRJ450 page", async () => {
    const r = await app.dispatch(req("/fleet?q=CRJ450", "alaskastarlinktracker.com"));
    expect(r.headers.get("location") ?? "").not.toContain("crj-450");
  });

  test("Alaska serves no CRJ450 page", async () => {
    const r = await app.dispatch(req("/fleet/crj-450", "alaskastarlinktracker.com"));
    expect(r.status).toBe(404);
  });

  test("an announced rebuild shortens the CRJ200s' re-check", () => {
    const plan = negativeRecheckPlan(db, "UA", now);
    expect(plan.retrofitting("N460SW", "Bombardier CRJ-200LR")).toBe(true);
    const before = negativeRecheckPlan(db, "UA", utc("2026-12-10T12:00:00Z"));
    expect(before.retrofitting("N460SW", "Bombardier CRJ-200LR")).toBe(false);
  });
});

// Live on Dec 17, 2026 the sheet's CR4 tab put two CRJ450s in United's
// by-type list while the type had only its announced page: the find box said
// "CRJ450 is in the list below, with no page of its own yet" beside a live
// /fleet/crj-450. With CRJ450 tails stored, the box still sends the type to
// its page, whichever page that is.
describe("the fleet find box with CRJ450 tails listed", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    setSystemTime(new Date(utc("2026-12-17T19:40:00Z") * 1000));
    const db = makeFreshDb();
    for (const t of ["N963SW", "N973SW"]) {
      addPlane(db, t, null, { aircraft: "CRJ-450" });
      addFleet(db, t, "negative", { aircraftType: "CRJ-450" });
    }
    for (const t of ["N460SW", "N461SW"])
      addFleet(db, t, "negative", { aircraftType: "Bombardier CRJ-200LR", verifiedWifi: "None" });
    app = createApp(db);
  });
  afterAll(() => setSystemTime());

  const answer = async (q: string) => {
    const r = await app.dispatch(req(`/fleet?q=${encodeURIComponent(q)}`, UA));
    if (r.status === 302) return { location: r.headers.get("location"), text: "" };
    const html = await r.text();
    return {
      location: null,
      text: html.match(/id="fleet-search-result".*?<\/section>/s)?.[0] ?? "",
    };
  };

  test("each spelling lands on the CRJ450 page", async () => {
    expect((await app.dispatch(req("/fleet/crj-450", UA))).status).toBe(200);
    for (const q of ["CRJ450", "crj-450", "CRJ 450"]) {
      expect((await answer(q)).location, q).toBe(`https://${UA}/fleet/crj-450`);
    }
  });

  test("a word naming the CRJs links the CRJ450 page, never 'no page of its own'", async () => {
    const { location, text } = await answer("crj");
    if (location) {
      expect(location).toBe(`https://${UA}/fleet/crj-450`);
      return;
    }
    expect(text).toContain('href="/fleet/crj-450"');
    expect(text).not.toContain("CRJ450 is in");
  });
});

// Live on Dec 25, 2026 the CRJ450 page answered and was in the sitemap, but
// /fleet's CRJ450 bar and the CRJ450 tails' own pages linked nowhere: type
// links read only the ordinary pages, which need five tails. A type linked
// from these surfaces is one whose page answers 200; a type with neither an
// ordinary page nor United's announcement stays plain text.
describe("links to the CRJ450 page with two CRJ450 tails stored", () => {
  let app: ReturnType<typeof createApp>;
  const E175S = ["N601YX", "N602YX", "N603YX", "N604YX"];
  beforeAll(() => {
    setSystemTime(new Date(utc("2026-12-18T21:00:00Z") * 1000));
    const db = makeFreshDb();
    addPlane(db, "N963SW", "Starlink", { aircraft: "CRJ-450" });
    addFleet(db, "N963SW", "confirmed", { aircraftType: "CRJ-450", verifiedWifi: "Starlink" });
    addPlane(db, "N973SW", null, { aircraft: "CRJ-450" });
    addFleet(db, "N973SW", "negative", { aircraftType: "CRJ-450" });
    // Fewer E175s than an ordinary type page needs, and no announcement.
    for (const t of E175S) {
      addPlane(db, t, "Starlink", { aircraft: "Embraer E175" });
      addFleet(db, t, "confirmed", { aircraftType: "Embraer E175", verifiedWifi: "Starlink" });
    }
    app = createApp(db);
  });
  afterAll(() => setSystemTime());

  const html = async (path: string) => {
    const r = await app.dispatch(req(path, UA, { headers: { Accept: "text/html" } }));
    expect(r.status, path).toBe(200);
    return r.text();
  };

  test("the pages linked are the pages served", async () => {
    expect((await app.dispatch(req("/fleet/crj-450", UA))).status).toBe(200);
    expect((await app.dispatch(req("/fleet/e175", UA))).status).toBe(404);
  });

  test("/fleet's CRJ450 bar links its page; the E175's, with no page, links none", async () => {
    const page = await html("/fleet");
    const bars = page.match(/<ul class="mt-1">.*?<\/ul>/gs)?.join("") ?? "";
    expect(bars).toContain('href="/fleet/crj-450"');
    expect(page).not.toContain('href="/fleet/e175"');
  });

  test("home's by-type block links the CRJ450 page", async () => {
    const page = await html("/");
    expect(page).toContain('href="/fleet/crj-450"');
    expect(page).not.toContain('href="/fleet/e175"');
  });

  test.each(["N963SW", "N973SW"])("%s's page links its type's page", async (tail) => {
    const page = await html(`/fleet/${tail}`);
    expect(page).toContain('href="/fleet/crj-450"');
    expect(page).toContain(`"item":"https://${UA}/fleet/crj-450"`);
  });

  test("an E175's page, with no type page to link, links none", async () => {
    expect(await html(`/fleet/${E175S[0]}`)).not.toContain('href="/fleet/e175"');
  });
});

function conversionDef(slug: string) {
  const conv = conversionFrom("UA", "CRJ-200");
  if (!conv) throw new Error("no CRJ200 conversion");
  return {
    slug,
    family: "CRJ-200",
    name: "Bombardier CRJ200",
    short: "CRJ200",
    aliases: [],
  };
}

// The community sheet's United Express workbook gave the CRJ450 a tab of its
// own, "CR4", on about Dec 16, 2026. Its rows as the export gave them on Dec
// 17, 2026, cut to nothing: the two tails it then listed.
const CR4_GID = 1779940540;
const CR4_CSV = [
  "Aircraft,Reg #,AC #,Winglets,Delivery Year,Seats,WiFi,IFE,Pwr,Parked,Operated By,Livery,J,F,PP,E+,Y",
  "CRJ-450,N963SW,963,Yes,2003,7F/14E+/18Y,StrLnk,PDE,In 2027,ORD,SkyWest/UAX,EvoBlu/23,,7,,14,18",
  "CRJ-450,N973SW,973,Yes,2004,7F/14E+/18Y,StrLnk,PDE,In 2027,MKE,SkyWest/UAX,EvoBlu/23,,7,,14,18",
].join("\n");
/** The express workbook's tabs, as its tab list named them on Dec 17, 2026. */
const EXPRESS_TABS = [
  { name: "E175", gid: 13 },
  { name: "75SC", gid: 1106195214 },
  { name: "E170", gid: 11 },
  { name: "CJ5", gid: 6 },
  { name: "CR4", gid: CR4_GID },
  { name: "E145X", gid: 9 },
  { name: "CJ2", gid: 5 },
  { name: "Future", gid: 969079667 },
];

describe("the sheet's CR4 tab", () => {
  const EXPRESS = FLEET_SHEETS.find((s) => s.fleet === "express");
  if (!EXPRESS) throw new Error("no express sheet");

  test("is read, and the express tab list holds no tab left unclassified", () => {
    expect(EXPRESS.gids as readonly number[]).toContain(CR4_GID);
    const r = reconcileSheetTabs(EXPRESS.gids, EXPRESS_TABS, new Set(), EXPRESS.ignoredGids);
    expect(r.added).toEqual([]);
    expect(r.fetch).toContain(CR4_GID);
  });

  test("its tails are stored as CRJ450s listing Starlink", async () => {
    const read = await fetchAllSheets({
      today: "2026-12-17",
      fetchTabs: async (doc) => (doc === EXPRESS.docId ? EXPRESS_TABS : null),
      fetchCsv: async (doc, gid) =>
        doc === EXPRESS.docId && gid === CR4_GID ? CR4_CSV : "Aircraft,Reg #,WiFi\n",
    });
    const tails = read.starlinkAircraft.filter((a) => a.sheet_gid === String(CR4_GID));
    expect(tails.map((a) => a.TailNumber).sort()).toEqual(["N963SW", "N973SW"]);

    const stats: FleetStats = {
      express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
      mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
    };
    const db = makeFreshDb();
    // FR24 knew them as the CRJ200s they were.
    for (const tail of ["N963SW", "N973SW"])
      addFleet(db, tail, "negative", { aircraftType: "Bombardier CRJ-200LR" });
    expect(updateDatabase(db, 900, read.starlinkAircraft, stats, "UA", [])).toBeNull();
    const rows = db
      .query(
        "SELECT TailNumber, aircraft, wifi, sheet_gid FROM starlink_planes WHERE airline = 'UA' ORDER BY TailNumber"
      )
      .all() as Array<{ TailNumber: string; aircraft: string; wifi: string; sheet_gid: string }>;
    expect(rows.map((r) => r.TailNumber)).toEqual(["N963SW", "N973SW"]);
    for (const r of rows) {
      expect(normalizeAircraftType(r.aircraft)).toBe("CRJ-450");
      expect(r.wifi).toBe("StrLnk");
      expect(r.sheet_gid).toBe(String(CR4_GID));
    }

    // The hourly sync moves them out of the CRJ200s, and FR24's next pull,
    // still calling them CRJ200s, leaves them CRJ450s.
    syncSpreadsheetToFleet(db, "UA");
    upsertFleetAircraft(db, "N963SW", "Bombardier CRJ-200LR", "fr24", "express", null, "UA");
    const fleet = db
      .query(
        "SELECT tail_number, aircraft_type FROM united_fleet WHERE airline = 'UA' ORDER BY tail_number"
      )
      .all() as Array<{ tail_number: string; aircraft_type: string }>;
    expect(fleet.map((r) => normalizeAircraftType(r.aircraft_type))).toEqual([
      "CRJ-450",
      "CRJ-450",
    ]);
  });

  test("listed by the sheet alone, they are named as listed, never as verified", () => {
    const words = announcedAnswer(
      announcedType(CRJ450, "United", "united.com", [
        {
          family: "CRJ-450",
          tails: [
            tail("N963SW", "CRJ-450", "starlink_listed"),
            tail("N973SW", "CRJ-450", "starlink_listed"),
          ],
        },
      ])
    );
    expect(words.sentence).toContain("We haven't verified a CRJ450 on united.com yet.");
    expect(words.sentence).toContain(
      "The fleet sheet lists 2 with Starlink, not yet verified by us."
    );
    expect(words.sentence).not.toContain("more");
  });
});

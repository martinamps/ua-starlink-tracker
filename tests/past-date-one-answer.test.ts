/**
 * Once a flight's date is over, every surface answers from the one record of
 * what flew it: its page, its calendar entry, the APIs, the search box and the
 * assistants. Before that they went apart: the page said who flew it, or that
 * nobody saw, while the others still quoted the number's odds.
 *
 * With it, the places where two of them said different things of a flight
 * ahead: a through flight on two planes, a type its airline's own chart counts,
 * a plane that only the community sheet lists, and a flight that left today.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { type CheckAnyBody, checkAnyLead } from "../src/client/flight-search";
import {
  logFlightAssignments,
  logResolvedAssignments,
  pruneAssignmentLog,
} from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = utc("2026-12-27T18:00:00Z");
const TODAY = "2026-12-27";
const SOON = "2026-12-28";
const FLOWN = "2026-12-24";
/** Over in Newark, two hours after its last departure, with no day gone by yet. */
const JUST_OVER = "2026-12-26";

let db: Database;
let app: ReturnType<typeof createApp>;

type Wifi = "Starlink" | "Viasat";
function plane(tail: string, aircraftType: string, wifi: Wifi, airline = "UA") {
  const verified = { airline, aircraftType, verifiedWifi: wifi, verifiedAt: NOW - DAY };
  addFleet(db, tail, wifi === "Starlink" ? "confirmed" : "negative", verified);
  if (wifi === "Starlink") addPlane(db, tail, wifi, { airline, aircraft: aircraftType });
}

const leg = (from: string, to: string, departs: number) => ({
  departure_airport: from,
  arrival_airport: to,
  departure_time: departs,
  arrival_time: departs + 2 * HOUR,
});

/** Read on the plane's own schedule an hour before it left, and archived as
 * still on it when it did. */
function flew(fn: string, tail: string, on: ReturnType<typeof leg>, airline = "UA") {
  const seen = on.departure_time - HOUR;
  logFlightAssignments(db, airline, tail, [{ flight_number: fn, ...on }], seen, seen, "poll");
  db.query(
    "INSERT INTO departure_log (tail_number, airport, departed_at, airline) VALUES (?, ?, ?, ?)"
  ).run(tail, on.departure_airport, on.departure_time, airline);
}

/** A look-up named the plane on the leg, two hours ago. */
function named(fn: string, tail: string, on: ReturnType<typeof leg>, airlines = ["UA"]) {
  const { departure_airport: origin, arrival_airport: destination, ...times } = on;
  const row = { tail_number: tail, origin, destination, ...times };
  logResolvedAssignments(db, airlines, fn, [row], NOW - 2 * HOUR);
}

beforeAll(() => {
  setSystemTime(new Date(NOW * 1000));
  setRouteFetcher(async () => []);
  setAssignmentFetcher(async () => {
    throw new Fr24UnavailableError("shed: budget");
  });
  db = makeFreshDb();
  plane("N301SY", "Embraer E175LR", "Starlink");
  plane("N305SY", "Embraer E175LR", "Starlink");
  plane("N302UA", "Airbus A319-132", "Viasat");
  plane("N303UA", "Boeing 737 MAX 8", "Starlink");
  plane("N640QX", "Embraer E175LR", "Starlink", "AS");
  plane("N641AS", "Boeing 737-890", "Viasat", "AS");
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
  db.close();
});

const unfold = (ics: string) => ics.replace(/\r\n[ \t]/g, "").replace(/\\([,;])/g, "$1");
const calendar = async (fn: string, date: string, host = UA) => {
  const text = unfold((await bodyOf(app, `/cal/${fn}/${date}.ics`, host)).text);
  return { title: text.match(/SUMMARY:(.*)/)?.[1].trim() ?? "", text };
};
const page = async (fn: string, date: string, host = UA) =>
  readableText((await bodyOf(app, `/check-flight/${fn}/${date}`, host)).text);

/** What each surface says of the flight, in one go. */
async function all(fn: string, date: string, host = UA) {
  const query = `flight_number=${fn}&date=${date}`;
  const any = await jsonOf(app, `/api/check-any-flight?${query}`, HUB);
  return {
    page: await page(fn, date, host),
    calendar: await calendar(fn, date, host),
    api: await jsonOf(app, `/api/check-flight?${query}`, host),
    any,
    label: checkAnyLead(any as CheckAnyBody, false)?.label ?? "",
    tool: (await mcpTool(app, host, "check_flight", { flight_number: fn, date })).text,
    hubTool: (await mcpTool(app, HUB, "check_flight", { flight_number: fn, date })).text,
  };
}

describe("a date that is over", () => {
  const at = utc(`${FLOWN}T18:00:00Z`);

  for (const [host, airline, yes, no, none] of [
    [UA, "UA", ["UA601", "N301SY"], ["UA602", "N302UA"], "UA603"],
    [AS, "AS", ["AS2601", "N640QX"], ["AS602", "N641AS"], "AS603"],
  ] as const) {
    test(`${airline}: a Starlink plane flew it, everywhere`, async () => {
      const [fn, tail] = yes;
      flew(fn, tail, leg("ORD", "MSP", at), airline);
      const s = await all(fn, FLOWN, host);
      const line = `${fn} on Dec 24 had a Starlink plane`;
      for (const text of [s.page, s.tool, s.hubTool]) expect(text).toContain(line);
      for (const body of [s.api, s.any]) {
        expect(body.hasStarlink).toBe(true);
        expect(body.flown.answer).toBe("yes");
        expect(body.flown.note).toContain(line);
      }
      expect(s.calendar.title).toBe(`Flown: ${fn} ORD→MSP · Starlink ✅ ${tail}`);
      expect(s.label).toBe("Starlink");
    });

    test(`${airline}: a plane without Starlink flew it, everywhere`, async () => {
      const [fn, tail] = no;
      flew(fn, tail, leg("ORD", "MSP", at), airline);
      const s = await all(fn, FLOWN, host);
      for (const text of [s.page, s.tool, s.hubTool]) {
        expect(text).toContain(`${fn} on Dec 24`);
        expect(text).toContain(tail);
        expect(text).not.toMatch(/\d% (chance|Starlink)/);
      }
      for (const body of [s.api, s.any]) {
        expect(body.hasStarlink).toBe(false);
        expect(body.flown.answer).toBe("no");
      }
      expect(s.calendar.title).toMatch(/^Flown: /);
      expect(s.calendar.title).not.toContain("✅");
      expect(s.label).toMatch(/^No Starlink/);
    });

    test(`${airline}: nobody saw its plane: no odds in place of a record`, async () => {
      flew(none, yes[1], leg("ORD", "MSP", at + 2 * DAY), airline);
      const s = await all(none, FLOWN, host);
      const line = `No aircraft on record for ${none} on Dec 24`;
      for (const text of [s.page, s.tool, s.hubTool]) expect(text).toContain(line);
      expect(s.tool).not.toMatch(/\d%/);
      for (const body of [s.api, s.any]) {
        expect(body.hasStarlink).toBeNull();
        expect(body.flown).toMatchObject({ answer: "none", note: expect.stringContaining(line) });
      }
      expect(s.calendar.title).toBe(`Date passed: ${none} · no aircraft record`);
      expect(s.label).toBe("No aircraft on record");
    });
  }

  test("a flight ahead has none of it", async () => {
    const s = await all("UA601", SOON);
    for (const body of [s.api, s.any]) expect(body).not.toHaveProperty("flown");
  });

  test("the calendar gives the page's answer before the entry is final", async () => {
    const left = utc(`${JUST_OVER}T23:00:00Z`);
    flew("UA604", "N302UA", leg("EWR", "ORD", left));
    const { title, text } = await calendar("UA604", JUST_OVER);
    expect(title).not.toMatch(/%|^Flown/);
    expect(text).toContain("N302UA");
    expect(text).not.toMatch(/\d+% chance/);
    expect(await page("UA604", JUST_OVER)).toContain("N302UA");
  });

  test("nor does it go back to odds where nobody saw the plane", async () => {
    flew("UA608", "N301SY", leg("EWR", "ORD", at));
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES ('UA608', 'EWR', 'ORD', 7200, ?, ?, 9)`
    ).run(at - 30 * DAY, at);
    expect((await calendar("UA608", JUST_OVER)).title).toBe("UA608 · no aircraft record");
    expect(await page("UA608", JUST_OVER)).toContain("No aircraft on record for UA608 on Dec 26");
  });

  test("a plane read only after the flight gives no yes and no no of it", async () => {
    const left = utc(`${JUST_OVER}T17:00:00Z`);
    for (const [fn, tail] of [
      ["UA611", "N302UA"],
      ["UA612", "N301SY"],
    ]) {
      named(fn, tail, leg("EWR", "ORD", left));
      const s = await all(fn, JUST_OVER);
      const line = `${fn} on Dec 26: we know the plane, not its Wi-Fi that day`;
      for (const text of [s.page, s.tool, s.hubTool]) expect(text).toContain(line);
      for (const body of [s.api, s.any]) {
        expect(body.hasStarlink).toBeNull();
        expect(body.flown.answer).toBe("undated");
      }
      expect(s.any.confidence).toBe("none");
      expect(s.label).toBe("Starlink not recorded");
      expect(s.calendar.title).toContain(`${tail}, Starlink not recorded`);
    }
  });

  test("so does one from weeks ago, whose rows have moved to the year's record", async () => {
    const date = "2026-12-10";
    flew("UA613", "N301SY", leg("ORD", "MSP", utc(`${date}T18:00:00Z`)));
    pruneAssignmentLog(db, NOW);
    const s = await all("UA613", date);
    const args = { flight_number: "UA613", date };
    const odds = (await mcpTool(app, UA, "predict_flight_starlink", args)).text;
    for (const text of [s.page, s.tool, s.hubTool, odds]) {
      expect(text).toContain("UA613 on Dec 10 had a Starlink plane");
    }
    for (const body of [s.api, s.any]) expect(body.hasStarlink).toBe(true);
  });

  test("a leg the number may have left by then is not said to have flown", async () => {
    const onLeg = async (fn: string, origin: string, destination: string) => {
      const text = await page(fn, `${FLOWN}?origin=${origin}&destination=${destination}`);
      const args = { flight_number: fn, date: FLOWN, origin, destination };
      return [text, (await mcpTool(app, UA, "check_flight", args)).text];
    };
    flew("UA616", "N301SY", leg("ORD", "MSP", at - DAY));
    flew("UA616", "N301SY", leg("EWR", "IAH", at));
    const moved = await onLeg("UA616", "ORD", "MSP");
    for (const text of moved) {
      expect(text).toContain("No aircraft on record for UA616 ORD → MSP on Dec 24");
      expect(text).toContain("UA616 may not have flown ORD → MSP that day");
      expect(text).not.toMatch(/likelier reading|name the plane that flew it/);
    }
    // Two legs of one day's flight: the plane without a record did fly.
    flew("UA617", "N301SY", leg("DEN", "ORD", at - DAY));
    flew("UA617", "N305SY", leg("ORD", "BOS", at - DAY + 4 * HOUR));
    flew("UA617", "N305SY", leg("ORD", "BOS", at + 4 * HOUR));
    const [through, tool] = await onLeg("UA617", "DEN", "ORD");
    expect(through).toContain("likelier reading");
    for (const text of [through, tool]) expect(text).not.toContain("may not have flown");
  });

  test("the odds tool, asked for that date, gives the record too", async () => {
    const odds = async (fn: string, date: string) =>
      (await mcpTool(app, UA, "predict_flight_starlink", { flight_number: fn, date })).text;
    expect(await odds("UA601", FLOWN)).toContain("UA601 on Dec 24 had a Starlink plane");
    expect(await odds("UA602", FLOWN)).toContain("UA602 on Dec 24 did not have a Starlink plane");
    const none = await odds("UA603", FLOWN);
    expect(none).toContain("No aircraft on record for UA603 on Dec 24");
    expect(none).not.toMatch(/\d%/);
  });
});

describe("a flight ahead", () => {
  const at = utc(`${SOON}T16:00:00Z`);

  test("a through flight on two planes: the entry names each leg's own", async () => {
    named("UA605", "N303UA", leg("DEN", "ORD", at));
    named("UA605", "N302UA", leg("ORD", "BOS", at + 4 * HOUR));
    const { title, text } = await calendar("UA605", SOON);
    expect(title).toContain("DEN→ORD");
    expect(title).not.toMatch(/\d%/);
    for (const tail of ["N303UA", "N302UA"]) expect(text).toContain(tail);
    const shown = await page("UA605", SOON);
    for (const tail of ["N303UA", "N302UA"]) expect(shown).toContain(tail);
  });

  test("nor does it give one plane for both where both have Starlink", async () => {
    named("UA609", "N303UA", leg("DEN", "ORD", at));
    named("UA609", "N301SY", leg("ORD", "BOS", at + 4 * HOUR));
    const { title } = await calendar("UA609", SOON);
    expect(title).toContain("DEN→ORD on N303UA and ORD→BOS on N301SY");
  });

  test("a number that leaves one airport twice: each leg gets its own plane, whichever we saw last", async () => {
    const [yes, no] = ["N301SY", "N302UA"];
    for (const [fn, first, second] of [
      ["UA614", no, yes],
      ["UA615", yes, no],
    ]) {
      named(fn, first, leg("ORD", "MSP", at));
      const { departure_time, arrival_time } = leg("ORD", "DEN", at + 6 * HOUR);
      const later = { origin: "ORD", destination: "DEN", departure_time, arrival_time };
      logResolvedAssignments(db, ["UA"], fn, [{ tail_number: second, ...later }], NOW - HOUR);
      for (const [to, tail] of [
        ["MSP", first],
        ["DEN", second],
      ]) {
        const query = `origin=ORD&destination=${to}`;
        const args = { flight_number: fn, date: SOON, origin: "ORD", destination: to };
        const ask = `flight_number=${fn}&date=${SOON}&${query}`;
        const name = `${fn} to ${to}`;
        expect(await page(fn, `${SOON}?${query}`), name).toContain(tail);
        expect(unfold((await bodyOf(app, `/cal/${fn}/${SOON}.ics?${query}`, UA)).text)).toMatch(
          new RegExp(`SUMMARY:.*ORD→${to} · .*${tail}`)
        );
        for (const [path, host] of [
          ["/api/check-flight", UA],
          ["/api/check-any-flight", HUB],
        ]) {
          const body = await jsonOf(app, `${path}?${ask}`, host);
          expect([name, body.hasStarlink]).toEqual([name, tail === yes]);
          expect(JSON.stringify(body)).toContain(tail);
        }
        for (const host of [UA, HUB]) {
          const { text } = await mcpTool(app, host, "check_flight", args);
          expect(text, name).toContain(tail);
          expect(text, name).toContain(`ORD → ${to}`);
        }
      }
    }
  });

  test("a plane that only the sheet lists is planned, on every surface or on none", async () => {
    addPlane(db, "N304UA", null, { aircraft: "Boeing 737 MAX 8" });
    addFleet(db, "N304UA", "unknown", { aircraftType: "Boeing 737 MAX 8" });
    addFlight(db, "N304UA", "UA606", "DEN", at, { arrivalAirport: "ORD", lastUpdated: NOW });
    const s = await all("UA606", SOON);
    const planned = [
      s.page
        .slice(0, s.page.indexOf("Route"))
        .match(/planned|probably/i)?.[0]
        .toLowerCase(),
      s.calendar.title.match(/planned|probably/i)?.[0].toLowerCase(),
      s.label.match(/planned|probably/i)?.[0].toLowerCase(),
      s.tool.match(/planned|probably/i)?.[0].toLowerCase(),
    ];
    expect(new Set(planned).size).toBe(1);
    expect(planned[0]).toBeDefined();
  });

  test("a flight that left today: the odds tool gives its plane, as the page does", async () => {
    const left = NOW - 4 * HOUR;
    const {
      departure_airport: origin,
      arrival_airport: destination,
      ...times
    } = leg("IAH", "MSY", left);
    const row = { tail_number: "N305SY", origin, destination, ...times };
    logResolvedAssignments(db, ["UA"], "UA607", [row], left - HOUR);
    // Its schedule, read since, holds the flight no longer.
    db.query("UPDATE starlink_planes SET last_flight_check = ? WHERE TailNumber = ?").run(
      left + 600,
      "N305SY"
    );
    db.query(
      "UPDATE flight_assignment_log SET departed_at = ? WHERE flight_number LIKE '%607'"
    ).run(left + 300);
    const args = { flight_number: "UA607", date: TODAY };
    const { text } = await mcpTool(app, UA, "predict_flight_starlink", args);
    expect(text).toContain("N305SY");
    expect(text).not.toMatch(/\d% Starlink probability/);
    expect(await page("UA607", TODAY)).toContain("N305SY");
  });

  test("the trip check promises no more than its rows look up", async () => {
    const trip = readableText((await bodyOf(app, "/check-trip", UA)).text);
    expect(trip).toContain("what we have on record now");
    expect(trip).toContain("looks the plane up live");
  });
});

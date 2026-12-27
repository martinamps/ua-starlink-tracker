/**
 * check_flight's answer hours ahead says it can still change: how often such
 * an answer changed on that type of plane (src/airlines/ahead-shares.ts) and to
 * check again. A yes opened with "Yes!" and said nothing of swaps, on a type
 * that loses its Starlink plane one time in four too; there it opens with a
 * plan. A no said "the assignment is currently firm", also on a type where half
 * of those flights leave with Starlink after all. The clock is held: figures are quoted for 60 days.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AHEAD_SHARES, SWAP_CAVEAT_ON_DAY } from "../src/airlines/ahead-shares";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addFleet, addFlight, addPlane, makeFreshDb, mcpTool, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = "airlinestarlinktracker.com";
const HOUR = 3600;
const NOW = utc(`${AHEAD_SHARES.yes.to}T12:00:00Z`);
const MAX9 = "Boeing 737 MAX 9";
const JET = "E175SC";
const CAN_CHANGE = /This can still change\. When we named .* of those flights left with Starlink/;

let db: Database;
let now = NOW;
const clock = (sec: number) => {
  now = sec;
  setSystemTime(new Date(sec * 1000));
};
beforeEach(() => {
  clock(NOW);
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

function leg(
  type: string,
  hours: number,
  opts: { fn?: string; tail?: string; pair?: [string, string]; airline?: string; wifi?: null } = {}
) {
  const { fn = "UA1864", tail = "N27419", pair = ["EWR", "LAS"], airline = "UA" } = opts;
  addPlane(db, tail, opts.wifi === null ? null : "Starlink", { aircraft: type, airline });
  if (opts.wifi !== null) {
    addFleet(db, tail, "confirmed", { aircraftType: type, verifiedWifi: "Starlink", airline });
  }
  const departs = now + hours * HOUR;
  addFlight(db, tail, fn, pair[0], departs, { arrivalAirport: pair[1], lastUpdated: now, airline });
  return airportLocalDate(pair[0], departs);
}

const ask = async (date: string, flight_number = "UA1864", host = UA) =>
  (await mcpTool(createApp(db), host, "check_flight", { flight_number, date })).text;

describe("check_flight's yes", () => {
  test("a MAX a day ahead is planned, not a yes, with its share", async () => {
    const date = leg(MAX9, 30);
    for (const host of [UA, HUB]) {
      const text = await ask(date, "UA1864", host);
      expect(text).toStartWith(
        "✈️ Planned, not certain: flight UA1864 on 2026-12-26 is scheduled on a verified Starlink aircraft:"
      );
      expect(text).not.toContain("Yes");
      expect(text).toMatch(CAN_CHANGE);
      expect(text).toContain("named a 737 MAX 9 with Starlink 24 to 48 hours ahead");
    }
  });

  test("a type that lasts keeps its yes, and says how often it did", async () => {
    const text = await ask(leg(JET, 30));
    expect(text).toStartWith("✈️ Yes! Flight UA1864 on 2026-12-26 is scheduled on a verified");
    expect(text).toMatch(CAN_CHANGE);
    expect(text).toContain("named an E175 with Starlink");
  });

  test("close to departure it is what it was", async () => {
    const text = await ask(leg(MAX9, 5));
    expect(text).toStartWith("✈️ Yes! Flight UA1864 on 2026-12-25");
    expect(text).not.toContain("can still change");
    expect(text).not.toContain("check again on the day");
  });

  test("a listed plane not yet verified carries the share too", async () => {
    const text = await ask(leg(MAX9, 30, { wifi: null }));
    expect(text).toStartWith("Planned, not certain — ");
    expect(text).toMatch(CAN_CHANGE);
  });

  test("so does a plane found by the live lookup", async () => {
    addPlane(db, "N27419", "Starlink", { aircraft: MAX9 });
    addFleet(db, "N27419", "confirmed", { aircraftType: MAX9, verifiedWifi: "Starlink" });
    for (const checkedAt of [NOW - 72 * HOUR, NOW - 24 * HOUR]) {
      db.query(
        `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
         VALUES ('N27419', 'united', ?, 1, 'Starlink', 1, 'UA')`
      ).run(checkedAt);
    }
    const departs = NOW + 30 * HOUR;
    setAssignmentFetcher(async () => [
      {
        tail_number: "N27419",
        aircraft_model: MAX9,
        origin: "EWR",
        destination: "LAS",
        departure_time: departs,
        arrival_time: departs + 5 * HOUR,
      },
    ]);
    const text = await ask(airportLocalDate("EWR", departs));
    expect(text).toStartWith("✈️ Planned, not certain: flight UA1864 on 2026-12-26 is assigned");
    expect(text).toContain("live tail lookup");
    expect(text).toMatch(CAN_CHANGE);
  });

  test("a yes for some legs only keeps its opening and gains the share", async () => {
    const date = leg(MAX9, 30);
    addPlane(db, "N4VIA", "Viasat", { aircraft: MAX9 });
    addFleet(db, "N4VIA", "negative", { aircraftType: MAX9, verifiedWifi: "Viasat" });
    addFlight(db, "N4VIA", "UA1864", "LAS", NOW + 37 * HOUR, {
      arrivalAirport: "SFO",
      lastUpdated: NOW,
    });
    const text = await ask(date);
    expect(text).toStartWith("⚠️ Starlink on some legs only");
    expect(text).toContain("has a Starlink plane planned on EWR → LAS");
    expect(text).toMatch(CAN_CHANGE);
  });

  test("figures gone old leave the words alone", async () => {
    clock(NOW + 61 * 24 * HOUR);
    const text = await ask(leg(JET, 30));
    expect(text).toContain(SWAP_CAVEAT_ON_DAY);
    expect(text).not.toMatch(CAN_CHANGE);
  });

  test("another airline's yes takes no share", async () => {
    const date = leg(MAX9, 30, {
      fn: "AS100",
      tail: "N979AK",
      pair: ["SEA", "LAX"],
      airline: "AS",
    });
    const text = await ask(date, "AS100", SITES.alaska.canonicalHost);
    expect(text).toStartWith("Likely yes — AS100 on 2026-12-26");
    expect(text).not.toContain("can still change");
    expect(text).not.toContain("check again on the day");
  });
});

describe("check_flight's no", () => {
  const FIRM = "Aircraft swaps can happen, but the assignment is currently firm.";
  const B738 = "Boeing 737-824";
  function without(type: string, hours: number, tail = "N37548", pair = ["LAX", "MCO"]) {
    addPlane(db, tail, "Viasat", { aircraft: type });
    addFleet(db, tail, "negative", { aircraftType: type, verifiedWifi: "Viasat" });
    const departs = now + hours * HOUR;
    addFlight(db, tail, "UA1621", pair[0], departs, { arrivalAirport: pair[1], lastUpdated: now });
    return airportLocalDate(pair[0], departs);
  }
  /** The person's own row in the table under the answer. */
  const ownRow = (text: string) => text.split("\n").find((l) => l.includes("your flight")) ?? "";

  test("a 737-800 a day ahead isn't firm, and says how often it turns", async () => {
    const date = without(B738, 30);
    for (const host of [UA, HUB]) {
      const text = await ask(date, "UA1621", host);
      expect(text).toStartWith("❌ No Starlink so far: UA1621 on 2026-12-26 is assigned to tail");
      expect(text).toContain("This can still change. We estimate that about half of the flights");
      expect(text).not.toContain("currently firm");
      expect(ownRow(text)).toContain("none so far (assigned N37548, Viasat)");
      expect(ownRow(text)).not.toContain("0%");
    }
  });

  test("a MAX 9 keeps its no, with the estimate in place of the firm words", async () => {
    const text = await ask(without(MAX9, 30), "UA1621");
    expect(text).toStartWith("❌ No Starlink: UA1621 on 2026-12-26");
    expect(text).toContain("about 1 in 4 flights assigned a 737 MAX 9 without Starlink");
    expect(text).not.toContain("currently firm");
  });

  for (const [type, name, lead, share] of [
    [B738, "737-800", "No Starlink so far", "about 1 in 3 flights assigned a 737-800"],
    [MAX9, "737 MAX 9", "No Starlink", "about 1 in 7 flights assigned a 737 MAX 9"],
  ] as const) {
    test(`from 12 hours ahead it says so too: a ${name}`, async () => {
      const text = await ask(without(type, 14), "UA1621");
      expect(text).toStartWith(`❌ ${lead}: UA1621 on `);
      expect(text).toContain(
        `${share} without Starlink 12 to 24 hours ahead leave with Starlink after all`
      );
      expect(text).toContain("Check again before you leave for the airport.");
      expect(text).not.toContain("currently firm");
    });
  }

  for (const [name, type, hours] of [
    ["a 777 a day ahead", "Boeing 777-224(ER)", 30],
    ["a 737-800 on the day", B738, 5],
  ] as const) {
    test(`${name} is as firm as it was`, async () => {
      const text = await ask(without(type, hours), "UA1621");
      expect(text).toStartWith("❌ No Starlink: UA1621 on ");
      expect(text).toContain(FIRM);
      expect(text).not.toContain("can still change");
      expect(ownRow(text)).toContain("0% (assigned N37548, Viasat)");
    });
  }

  test("one from the live lookup says the same, and figures gone old leave the words", async () => {
    clock(NOW + 61 * 24 * HOUR);
    addFleet(db, "N37548", "negative", { aircraftType: B738, verifiedWifi: "Viasat" });
    const departs = now + 30 * HOUR;
    setAssignmentFetcher(async () => [
      {
        tail_number: "N37548",
        aircraft_model: B738,
        origin: "LAX",
        destination: "MCO",
        departure_time: departs,
        arrival_time: departs + 5 * HOUR,
      },
    ]);
    const text = await ask(airportLocalDate("LAX", departs), "UA1621");
    expect(text).toStartWith("❌ No Starlink so far: UA1621 on ");
    expect(text).toContain("This can still change. Check again on the day you fly.");
    expect(text).not.toContain("currently firm");
  });
});

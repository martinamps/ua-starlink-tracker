/**
 * A no on a number that flies two legs in a day (SLC→IAD→BOS, a plane change
 * at IAD, neither plane Starlink) names the first leg flown and its plane.
 * The schedule hands rows back by when each plane was last read, so the
 * answer used to name whichever leg was read last: IAD→BOS here, beside a leg
 * list that reads SLC→IAD first, and liable to flip at the next refresh.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { legsInFlyingOrder } from "../src/utils/leg-order";
import { addFleet, addFlight, addPlane, bodyOf, jsonOf, makeFreshDb, mcpTool } from "./helpers";

const UA = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";

const now = unixNow();
const tomorrow = Math.floor(now / DAY_SEC) * DAY_SEC + DAY_SEC;
const FIRST = tomorrow + 15 * 3600;
const SECOND = tomorrow + 20 * 3600;
const date = departureLocalDate("SLC", FIRST);
const seenAt = now - 3600;

const FIRST_TAIL = "N37601";
const SECOND_TAIL = "N37602";

describe("the leg rule", () => {
  test("legs go in flying order; inside a leg the reader's order stands", () => {
    const rows = [
      { departure_airport: "IAD", arrival_airport: "BOS", departure_time: 200, tail: "B1" },
      { departure_airport: "SLC", arrival_airport: "IAD", departure_time: 150, tail: "A-newest" },
      { departure_airport: "IAD", arrival_airport: "BOS", departure_time: 190, tail: "B2" },
      { departure_airport: "SLC", arrival_airport: "IAD", departure_time: 100, tail: "A-older" },
    ];
    expect(legsInFlyingOrder(rows).map((r) => r.tail)).toEqual(["A-newest", "A-older", "B1", "B2"]);
    expect(legsInFlyingOrder([])).toEqual([]);
  });
});

describe("a no on a through flight names the first leg flown", () => {
  let db: Database;

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    setRouteFetcher(async () => []);
    db = makeFreshDb();
    for (const [tail, wifi] of [
      [FIRST_TAIL, "Viasat"],
      [SECOND_TAIL, "Panasonic"],
    ] as const) {
      addPlane(db, tail, wifi);
      addFleet(db, tail, "negative", { aircraftType: "Boeing 737-924ER", verifiedWifi: wifi });
    }
    // The second leg's plane was read more recently, so the schedule hands it back first.
    addFlight(db, FIRST_TAIL, "UA1820", "SLC", FIRST, {
      arrivalAirport: "IAD",
      lastUpdated: seenAt - 600,
    });
    addFlight(db, SECOND_TAIL, "UA1820", "IAD", SECOND, {
      arrivalAirport: "BOS",
      lastUpdated: seenAt,
    });
  });
  afterAll(() => {
    setAssignmentFetcher(null);
    setRouteFetcher(null);
  });

  const q = `flight_number=UA1820&date=${date}`;
  const namesFirst = (text: string) => {
    expect(text).toContain(FIRST_TAIL);
    expect(text).not.toContain(SECOND_TAIL);
  };

  for (const [path, host] of [
    [`/api/check-flight?${q}`, UA],
    [`/api/check-flight?${q}`, HUB],
    [`/api/check-any-flight?${q}`, HUB],
  ] as const) {
    test(`${host}${path.split("?")[0]}`, async () => {
      const body = await jsonOf(createApp(db), path, host);
      expect(body.hasStarlink).toBe(false);
      namesFirst(body.message ?? body.reason);
    });
  }

  for (const host of [UA, HUB]) {
    test(`the assistant tool on ${host}`, async () => {
      const { text } = await mcpTool(createApp(db), host, "check_flight", {
        flight_number: "UA1820",
        date,
      });
      expect(text).toContain("No Starlink");
      expect(text).toContain(`assigned to tail ${FIRST_TAIL}`);
    });
  }

  test("the calendar feed", async () => {
    const { status, text } = await bodyOf(createApp(db), `/cal/UA1820/${date}.ics`, UA);
    expect(status).toBe(200);
    namesFirst(text);
  });

  test("a leg asked for still answers that leg", async () => {
    const body = await jsonOf(
      createApp(db),
      `/api/check-any-flight?${q}&origin=IAD&destination=BOS`,
      HUB
    );
    expect(body.hasStarlink).toBe(false);
    expect(body.reason).toContain(SECOND_TAIL);
    expect(body.reason).not.toContain(FIRST_TAIL);
  });
});

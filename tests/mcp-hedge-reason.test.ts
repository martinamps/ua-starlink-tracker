/**
 * predict_flight_starlink's sentence on the sample is worded from what set
 * the grade. A number priced from its own history is graded on its count and
 * the age of that history; one priced from its route's flights, on their
 * recency-weighted size. UA876 (HND-SFO, 6 flights, 5 of them that week) was
 * once told its history was old, and UA853 (SFO-TPE, 6 flights, weighing as
 * 5.8, high) that its sample was solid.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { oddsLeg, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpReq } from "./helpers";

const UA = "unitedstarlinktracker.com";
const STARLINK = ["N801UA", "N802UA", "N803UA"];
const OTHER = ["N901UA", "N902UA"];
const OLD_HISTORY = "Most of its history is old";
const WEIGHTED_SAMPLE = "newest weighted most, and together they weigh as fewer than 5";
const SOLID = "Sample size is solid.";
const WEIGHTED_FEW = "together they weigh as 5 to 10: enough for high confidence";

describe("predict_flight_starlink: the sentence on the sample under its figure", () => {
  const now = unixNow();
  let db: Database;
  let app: ReturnType<typeof createApp>;

  const flown = (fn: string, tail: string, dep: number, pair: [string, string]) =>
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
        tail,
        dep,
        dep + 9 * 3600,
        dep,
        dep
      );
  const checked = (fn: string, tail: string, t: number, yes: boolean) =>
    db
      .query(
        `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
         VALUES (?, 'united', ?, ?, ?, ?, 1, 'UA')`
      )
      .run(tail, t, yes ? 1 : 0, yes ? "Starlink" : "Viasat", fn);

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    for (const t of STARLINK) {
      addPlane(db, t, "Starlink", { aircraft: "Airbus A321-271NX" });
      addFleet(db, t, "confirmed", { aircraftType: "Airbus A321-271NX", verifiedWifi: "Starlink" });
    }
    for (const t of OTHER)
      addFleet(db, t, "negative", { aircraftType: "Boeing 757-224", verifiedWifi: "Viasat" });
    // A census-sized roster, so the number's own model is the type-aware one
    // that grades on the age of its history.
    for (let i = 0; i < AIRLINES.UA.minFleetSanity; i++)
      addFleet(db, `N${1000 + i}CE`, null, { aircraftType: "Boeing 757-224" });

    // Route-priced: five departures in the past week and one six weeks ago,
    // on its one pair. Weighted by a 7-day half-life they count as under five.
    for (const [i, d] of [1, 2, 3, 4, 5, 45].entries()) {
      const yes = i !== 2;
      flown("UA876", (yes ? STARLINK : OTHER)[i % 2], now - d * DAY_SEC, ["HND", "SFO"]);
      checked("UA876", (yes ? STARLINK : OTHER)[i % 2], now - d * DAY_SEC, yes);
    }

    // Number-priced: no departure logged, eight checks six to eight weeks old,
    // each worth under half a fresh one. UA902 has one of last month's besides.
    for (const fn of ["UA902", "UA903"])
      for (let k = 0; k < 8; k++) {
        const yes = k !== 3;
        checked(fn, (yes ? STARLINK : OTHER)[k % 2], now - (42 + 2 * k) * DAY_SEC, yes);
      }
    checked("UA902", STARLINK[0], now - 25 * DAY_SEC, true);

    // Route-priced high: six departures in the past week, on one pair.
    for (const d of [1, 2, 3, 4, 5, 6]) {
      const yes = d !== 3;
      flown("UA853", (yes ? STARLINK : OTHER)[d % 2], now - d * DAY_SEC, ["SFO", "TPE"]);
      checked("UA853", (yes ? STARLINK : OTHER)[d % 2], now - d * DAY_SEC, yes);
    }
    // Route-priced high on twelve departures in the past twelve days.
    for (let d = 1; d <= 12; d++) {
      const yes = d % 4 !== 0;
      flown("UA7", (yes ? STARLINK : OTHER)[d % 2], now - d * DAY_SEC, ["SFO", "NRT"]);
      checked("UA7", (yes ? STARLINK : OTHER)[d % 2], now - d * DAY_SEC, yes);
    }
    // Number-priced high: no departure logged, seven checks in the past week.
    for (let k = 1; k <= 7; k++) {
      const yes = k !== 4;
      checked("UA907", (yes ? STARLINK : OTHER)[k % 2], now - k * DAY_SEC, yes);
    }
    app = createApp(db);
  });
  afterAll(() => setAssignmentFetcher(null));

  const reader = () => createReaderFactory(db)("UA");
  const predict = async (fn: string) => {
    const r = await app.dispatch(
      mcpReq(UA, "tools/call", {
        name: "predict_flight_starlink",
        arguments: { flight_number: fn },
      })
    );
    const body = (await r.json()) as { result: { content: Array<{ text: string }> } };
    return body.result.content.map((c) => c.text).join("\n");
  };

  test("route-priced medium odds name the weighted sample, not old history", async () => {
    const leg = oddsLeg(reader(), "UA876");
    expect(leg).not.toBeNull();
    const pred = predictLegOrFlight(reader(), "UA876");
    expect(pred.confidence).toBe("medium");
    expect(pred.n_observations).toBeGreaterThanOrEqual(5);
    expect(pred.n_recent_observations).toBe(5);
    expect(leg?.n_effective).toBeLessThan(5);

    const text = await predict("UA876");
    expect(text).toContain("medium confidence");
    expect(text).toContain(WEIGHTED_SAMPLE);
    expect(text).not.toContain(OLD_HISTORY);
  });

  test("number-priced medium odds on old checks say the history is old", async () => {
    expect(oddsLeg(reader(), "UA902")).toBeNull();
    const pred = predictLegOrFlight(reader(), "UA902");
    expect(pred.method).toBe("flight_history_smoothed");
    expect(pred.confidence).toBe("medium");
    expect(pred.n_observations).toBeGreaterThanOrEqual(5);
    expect(pred.n_recent_observations).toBe(1);

    const text = await predict("UA902");
    expect(text).toContain("medium confidence");
    expect(text).toContain(`${OLD_HISTORY}, so the estimate may lag recent installs.`);
    expect(text).not.toContain(WEIGHTED_SAMPLE);
  });

  test("with no check of the last month, they say so as the flight's page does", async () => {
    expect(predictLegOrFlight(reader(), "UA903").n_recent_observations).toBe(0);
    const text = await predict("UA903");
    expect(text).toContain("The flights behind these odds are more than a month old.");
    expect(text).not.toContain(OLD_HISTORY);
  });

  test("route-priced high odds on 5-10 weighted flights don't call the sample solid", async () => {
    const leg = oddsLeg(reader(), "UA853");
    expect(leg?.confidence).toBe("high");
    expect(leg?.n_observations).toBe(6);
    expect(leg?.n_effective).toBeGreaterThanOrEqual(5);
    expect(leg?.n_effective).toBeLessThan(10);

    const text = await predict("UA853");
    expect(text).toContain("6 observed departures · high confidence");
    expect(text).toContain(WEIGHTED_FEW);
    expect(text).not.toContain(SOLID);
  });

  test("route-priced high odds weighing 10 or more call the sample solid", async () => {
    const leg = oddsLeg(reader(), "UA7");
    expect(leg?.confidence).toBe("high");
    expect(leg?.n_effective).toBeGreaterThanOrEqual(10);

    const text = await predict("UA7");
    expect(text).toContain("high confidence");
    expect(text).toContain(SOLID);
    expect(text).not.toContain(WEIGHTED_FEW);
  });

  test("number-priced high odds on fewer than 10 flights name the count", async () => {
    expect(oddsLeg(reader(), "UA907")).toBeNull();
    const pred = predictLegOrFlight(reader(), "UA907");
    expect(pred.method).toBe("flight_history_smoothed");
    expect(pred.confidence).toBe("high");
    expect(pred.n_observations).toBe(7);

    const text = await predict("UA907");
    expect(text).toContain(
      "Its history is recent enough for high confidence, but 7 flights are few, so the estimate may still move with the next few."
    );
    expect(text).not.toContain(SOLID);
  });
});

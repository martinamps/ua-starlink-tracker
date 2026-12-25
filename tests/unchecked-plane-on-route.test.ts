/**
 * A route's list and the flight page answer for one plane alike. The list said
 * "No Starlink" of every plane off our list, a plane we have never checked and
 * an Alaska 737 MAX 9 among them, where the flight page gives odds.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { resolveTailVerdict } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { assignedWords, upcomingStarlink } from "../src/components/route-flights-copy";
import {
  mixedOddsSentence,
  noLikelyNonstop,
  nonstopOddsUnknown,
} from "../src/components/route-page";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { createReaderFactory } from "../src/database/reader";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { routeLead } from "../src/server/app";
import { addFleet, addPlane, makeSyntheticDb } from "./helpers";

const NOON = Date.parse(`${utcDay()}T12:00:00Z`);
const now = NOON / 1000;
beforeAll(() => setSystemTime(new Date(NOON)));
afterAll(() => setSystemTime());

function put(
  db: ReturnType<typeof makeSyntheticDb>,
  airline: string,
  flight_number: string,
  tail: string,
  from: string,
  to: string,
  inHours = 8
) {
  const departure_time = now + inHours * 3600;
  const leg = { flight_number, departure_airport: from, arrival_airport: to, departure_time };
  const legs = [{ ...leg, arrival_time: departure_time + 9000 }];
  logFlightAssignments(db, airline, tail, legs, now - 3600, now - 3600, "lookup");
}

const boardOf = (
  db: ReturnType<typeof makeSyntheticDb>,
  code: "UA" | "AS",
  from: string,
  to: string
) => {
  const cfg = AIRLINES[code];
  const board = buildRouteFlightBoard(cfg, createReaderFactory(db)(code), from, to, {
    nowSec: now,
  });
  const plane = (fn: string) => {
    const a = board.flights.find((f) => f.flight_number === fn)?.assignment;
    if (!a) throw new Error(`${fn} has no plane on the board`);
    return a;
  };
  return { board, plane };
};

describe("a route's list says no only of a plane the flight page says no to", () => {
  test("United: a settled plane is a no, one we haven't checked isn't", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N1YES", "Starlink");
    addFleet(db, "N1YES", "confirmed", { verifiedWifi: "Starlink", verifiedAt: now });
    addFleet(db, "N2NOT", "negative", { verifiedWifi: "Panasonic", verifiedAt: now });
    addFleet(db, "N3UNK", "unknown", { verifiedAt: null });
    put(db, "UA", "UA201", "N1YES", "DEN", "ORD");
    put(db, "UA", "UA202", "N2NOT", "DEN", "ORD");
    put(db, "UA", "UA203", "N3UNK", "DEN", "ORD");
    // On no list of ours at all.
    put(db, "UA", "UA204", "N4NEW", "DEN", "ORD");
    const { plane } = boardOf(db, "UA", "DEN", "ORD");
    expect(plane("UA202").starlink).toBe("none");
    expect(plane("UA203").starlink).toBe("unknown");
    expect(plane("UA204").starlink).toBe("unknown");
    expect(assignedWords(plane("UA203"))).toBe("Not checked yet");

    const reader = createReaderFactory(db)("UA");
    for (const fn of ["UA202", "UA203", "UA204"]) {
      const { hasStarlink } = resolveTailVerdict(reader, plane(fn).tail_number, now);
      expect(plane(fn).starlink === "none").toBe(hasStarlink === false);
    }
  });

  test("a plane we haven't checked is never counted as a Starlink plane assigned", () => {
    const db = makeSyntheticDb();
    addFleet(db, "N3UNK", "unknown", { verifiedAt: null });
    put(db, "UA", "UA203", "N3UNK", "DEN", "ORD");
    const { board } = boardOf(db, "UA", "DEN", "ORD");
    expect(upcomingStarlink(board)).toEqual([]);
    expect(routeLead(AIRLINES.UA, board, now)).not.toContain("has a Starlink plane");
  });

  test("with no odds either, the page says it can't tell, not that Starlink is unlikely", () => {
    const db = makeSyntheticDb();
    addFleet(db, "N3UNK", "unknown", { verifiedAt: null });
    put(db, "UA", "UA203", "N3UNK", "DEN", "ORD");
    const alone = boardOf(db, "UA", "DEN", "ORD").board;
    expect(alone.flights[0].probability).toBeNull();
    expect(noLikelyNonstop(alone)).toBe(false);
    expect(nonstopOddsUnknown(alone)).toBe(true);

    // Beside a plane our checks settled, "not likely" speaks for that one only.
    addFleet(db, "N2NOT", "negative", { verifiedWifi: "Panasonic", verifiedAt: now });
    put(db, "UA", "UA202", "N2NOT", "DEN", "ORD");
    const { board } = boardOf(db, "UA", "DEN", "ORD");
    expect(noLikelyNonstop(board)).toBe(true);
    expect(mixedOddsSentence(board)).toStartWith("The one nonstop we can tell about");
  });

  test("Alaska: a type its chart counts planes of that we can't name isn't a no", async () => {
    const db = makeSyntheticDb();
    const roster = (type: string, tails: string[]) => {
      for (const t of tails) {
        addFleet(db, t, "unknown", { airline: "AS", aircraftType: type, verifiedAt: null });
      }
    };
    roster("Boeing 737 MAX 9", ["N901AS", "N902AS", "N903AS"]);
    roster("Boeing 737-800", ["N501AS", "N502AS"]);
    roster("Boeing 737 MAX 8", ["N801AS", "N802AS"]);
    addPlane(db, "N801AS", null, { airline: "AS", aircraft: "Boeing 737 MAX 8" });
    const chartDay = new Date(NOON - 2 * 86_400_000);
    const months = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
    const asOf = `${months[chartDay.getUTCMonth()]} ${chartDay.getUTCDate()}, ${chartDay.getUTCFullYear()}`;
    const rows = [
      ["Boeing 737-800", "-", "2"],
      ["Boeing 737-8 MAX", "1", "1"],
      ["Boeing 737-9 MAX", "1", "2"],
    ];
    const table = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
    await runAlaskaTrackerSync(
      db,
      async () =>
        `<p>This chart was last updated on ${asOf}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead><tbody>${table}</tbody></table>`
    );
    put(db, "AS", "AS901", "N901AS", "SEA", "DEN");
    put(db, "AS", "AS501", "N501AS", "SEA", "DEN");
    put(db, "AS", "AS801", "N801AS", "SEA", "DEN");
    put(db, "AS", "AS802", "N802AS", "SEA", "DEN");
    const { plane } = boardOf(db, "AS", "SEA", "DEN");
    expect(plane("AS901").starlink).toBe("unknown");
    // The chart counts no 737-800, and its one connected MAX 8 is the one we name.
    expect(plane("AS501").starlink).toBe("none");
    expect(plane("AS801").starlink).toBe("listed");
    expect(plane("AS802").starlink).toBe("none");
  });
});

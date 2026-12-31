/**
 * The assistants' route line for Qatar names flight numbers beside a count of
 * Starlink departures. Asked for Doha-London, four of four assistants passed on
 * QR3, an A380 every day, because one list held every number of the route.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { qatarEquipmentToWifi } from "../src/api/qatar-status";
import { upsertQatarEquipmentHistory, upsertQatarSchedule } from "../src/database/database";
import { createApp } from "../src/server/app";
import { makeFreshDb, mcpTool, utc } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const NOW = "2026-12-31T18:00:00Z";

/** The line, for flights given as number → one equipment code a day from January 1. */
async function routeLine(
  flights: Record<string, ReadonlyArray<string | null>>,
  tool = "predict_route_starlink",
  status: (flight: string, day: number) => string = () => "SCHEDULED",
  { to = "LHR", flown = {} }: { to?: string; flown?: Record<string, ReadonlyArray<string>> } = {}
): Promise<string> {
  setSystemTime(new Date(NOW));
  const db = makeFreshDb();
  for (const [i, [flight, codes]] of Object.entries(flights).entries()) {
    for (const [day, code] of codes.entries()) {
      const date = `2027-01-0${day + 1}`;
      const dep = utc(`${date}T06:00:00Z`) + i * 600;
      upsertQatarSchedule(db, {
        flight_number: flight,
        scheduled_date: date,
        departure_airport: "DOH",
        arrival_airport: to,
        departure_time: dep,
        arrival_time: dep + 7 * 3600,
        equipment_code: code,
        wifi_verdict: qatarEquipmentToWifi(code),
        flight_status: status(flight, day),
        last_updated: utc(NOW),
      });
    }
  }
  // Past days, each first published on an A350-900 four days ahead, and flown
  // on the code given.
  for (const [flight, codes] of Object.entries(flown)) {
    for (const [i, code] of codes.entries()) {
      const dep = utc("2026-12-30T06:00:00Z") - i * 86400;
      const date = new Date(dep * 1000).toISOString().slice(0, 10);
      const leg = {
        flight_number: flight,
        departure_airport: "DOH",
        service_date: date,
        arrival_airport: to,
        departure_time: dep,
        arrival_time: dep + 7 * 3600,
        equipment_code: "359",
        flight_status: "SCHEDULED",
        fetch_origin: "DOH",
        fetch_destination: to,
        fetch_date: date,
      };
      upsertQatarEquipmentHistory(db, leg, dep - 4 * 86400);
      const landed = { ...leg, equipment_code: code, flight_status: "ARRIVED" };
      upsertQatarEquipmentHistory(db, landed, dep + 8 * 3600);
    }
  }
  const { text } = await mcpTool(createApp(db), HUB, tool, { origin: "DOH", destination: to });
  return text.split("\n").find((l) => l.startsWith("- **Qatar Airways**")) ?? "";
}

/** What the line says between its tally and its closing advice. */
const names = (line: string) =>
  line.match(/aircraft types[^.]*\.(.*) Starlink follows the aircraft type/)?.[1].trim();

describe("the flight numbers in the assistants' Qatar route line", () => {
  afterEach(() => {
    setSystemTime();
  });

  test.each(["predict_route_starlink", "plan_starlink_itinerary"])(
    "%s tells an A380's number apart from the fitted ones",
    async (tool) => {
      const line = await routeLine(
        { QR1: ["359", "359"], QR3: ["388", "388"], QR7: ["351", "351"] },
        tool
      );
      expect(line).toContain("4 of 6 scheduled departures");
      expect(names(line)).toBe(
        "Flights on a fitted type: QR1, QR7. Without Starlink: QR3 (A380-800)."
      );
    }
  );

  test("a fitted type with aircraft held back is named with its share", async () => {
    const line = await routeLine({ QR1: ["77W", "77W"], QR7: ["351", "351"], QR5: ["359", "77W"] });
    expect(names(line)).toBe(
      "Flights on a fitted type: QR1 (777-300ER), QR7, QR5 (777-300ER on 1 of 2 departures). Most of Qatar's 777-300ERs count as fitted with Starlink; 9 second-hand aircraft aren't confirmed."
    );
  });

  test("a number fitted on some days says what its other days fly", async () => {
    const line = await routeLine({ QR5: ["359", "388", "359"], QR9: ["359", "789", null] });
    expect(names(line)).toStartWith(
      "On a fitted type only some days: QR5 (A350-900 on 2 of 3 departures; A380-800, without Starlink, on 1), QR9 (A350-900 on 1 of 3 departures; 787-9 or unknown type, not confirmed, on 2)."
    );
    expect(line).not.toContain("Flights on a fitted type:");
  });

  test("a type not confirmed or not known is neither a yes nor a no", async () => {
    const line = await routeLine({
      QR9: ["789", "789"],
      QR11: ["32Q", "388"],
      QR15: [null, "ZZZ"],
    });
    expect(line).toContain("0 of 6 scheduled departures");
    expect(names(line)).toStartWith(
      "Not confirmed: QR9 (787-9), QR11 (A321neo on 1 of 2 departures), QR15 (unknown type)."
    );
    expect(line).not.toContain("Without Starlink");
    expect(line).not.toContain("ZZZ");
  });

  test("with none on a fitted type, no number reads as one that is", async () => {
    const line = await routeLine({ QR3: ["388"] });
    expect(line).toContain("0 of 1 scheduled departures");
    expect(names(line)).toBe("Without Starlink: QR3 (A380-800).");
  });

  test("a cancelled departure decides nothing about its number", async () => {
    const line = await routeLine(
      { QR1: ["359", "388"], QR3: ["388"] },
      "predict_route_starlink",
      (flight, day) => (flight === "QR3" || day === 1 ? "CANCELLED" : "SCHEDULED")
    );
    expect(line).toContain("1 of 1 scheduled departures");
    expect(names(line)).toBe("Flights on a fitted type: QR1.");
  });

  test("a number whose aircraft Qatar often changes is never in the fitted list", async () => {
    const often = ["388", "388", "359", "359", "359", "359", "359", "359"];
    const line = await routeLine(
      { QR1: ["359", "359"], QR7: ["359", "359"], QR9: ["789", "359"] },
      undefined,
      undefined,
      { flown: { QR1: often.map(() => "359"), QR7: often, QR9: often } }
    );
    expect(names(line)).toStartWith(
      "Flights on a fitted type: QR1. Scheduled on a fitted type that Qatar often changes before departure: QR7 (A350-900; changed on 2 of its last 8 flown days), QR9 (A350-900 on 1 of 2 departures; 787-9, not confirmed, on 1; changed on 2 of its last 8 flown days)."
    );
  });

  test("such a number is a plain one where check_flight still says yes, a day ahead", async () => {
    const flown = { QR7: ["388", "388", "359", "359", "359", "359", "359", "359"] };
    // January 1 is tomorrow in Doha: two days out begins on the second.
    const line = await routeLine({ QR7: ["359"] }, undefined, undefined, { flown });
    expect(names(line)).toBe("Flights on a fitted type: QR7.");
  });

  test("a route to India says Starlink doesn't work there, unless no plane has it", async () => {
    const india = "Starlink doesn't work over India";
    const to = { to: "DEL" };
    for (const codes of [["359"], ["789"], ["388", "359"]]) {
      expect(await routeLine({ QR570: codes }, undefined, undefined, to)).toContain(india);
    }
    expect(await routeLine({ QR570: ["388"] }, undefined, undefined, to)).not.toContain(india);
    expect(await routeLine({ QR1: ["359"] })).not.toContain("Starlink doesn't work");
  });

  test("a long list says how many numbers it leaves out", async () => {
    const line = await routeLine(
      Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`QR${i + 1}`, ["359"]]))
    );
    expect(names(line)).toEndWith("QR9, QR10 and 2 more.");
  });
});

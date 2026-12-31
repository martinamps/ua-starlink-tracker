/**
 * A Qatar answer to or from a country where Starlink is switched off in
 * flight says so (src/utils/no-starlink-airspace.ts); others don't change.
 * China and Russia are among the others: the sources disagree on them.
 */
import { describe, expect, test } from "bun:test";
import { type QatarLeg, resolveQatarVerdict } from "../src/api/qatar-verdict";
import type { ScopedReader } from "../src/database/reader";
import { type FlightDateWindow, flightDateWindow } from "../src/utils/airport-tz";
import { noStarlinkAirspaceSentence } from "../src/utils/no-starlink-airspace";

describe("noStarlinkAirspaceSentence", () => {
  test("names the country of an endpoint without Starlink", () => {
    expect(noStarlinkAirspaceSentence(["DOH", "DEL"])).toBe(
      "Starlink doesn't work over India, so expect no Wi-Fi for that part of the flight."
    );
    expect(noStarlinkAirspaceSentence(["MSQ", "DOH"])).toContain("over Belarus,");
    expect(noStarlinkAirspaceSentence(["DOH", "FNJ"])).toContain("over North Korea,");
    expect(noStarlinkAirspaceSentence(["KHI", "DOH", "DOH", "DEL"])).toContain(
      "over Pakistan or India,"
    );
  });

  test("makes no claim for China or Russia, and leaves them out of a list", () => {
    for (const code of ["PEK", "PKX", "PVG", "CAN", "SVO", "LED"]) {
      expect(noStarlinkAirspaceSentence(["DOH", code])).toBe("");
      expect(noStarlinkAirspaceSentence([code, "DOH"])).toBe("");
    }
    expect(noStarlinkAirspaceSentence(["PVG", "DEL"])).toBe(
      "Starlink doesn't work over India, so expect no Wi-Fi for that part of the flight."
    );
  });

  test("says nothing for other countries, Hong Kong or an unknown code", () => {
    expect(noStarlinkAirspaceSentence(["DOH", "LHR"])).toBe("");
    expect(noStarlinkAirspaceSentence(["DOH", "HKG"])).toBe("");
    expect(noStarlinkAirspaceSentence(["DOH", null, "ZZZ"])).toBe("");
  });
});

describe("Qatar schedule answers", () => {
  const reader = {
    getFleetRoster: () => [],
    getQatarEquipmentHistory: () => [],
  } as unknown as ScopedReader;
  const date = "2027-03-06";
  const leg = (to: string): QatarLeg => ({
    flight_number: "QR570",
    departure_airport: "DOH",
    arrival_airport: to,
    departure_time: Date.parse(`${date}T05:00:00Z`) / 1000,
    arrival_time: null,
    equipment_code: "359",
    flight_status: "Scheduled",
    klass: "yes",
  });
  const answer = (to: string) => {
    const v = resolveQatarVerdict(
      reader,
      "QR570",
      date,
      flightDateWindow(date) as FlightDateWindow,
      Date.parse(`${date}T00:00:00Z`) / 1000,
      [leg(to)]
    );
    if (v.kind !== "qatar") throw new Error(v.kind);
    return v;
  };

  test("a fitted type into India keeps its yes and adds the airspace sentence", () => {
    const v = answer("DEL");
    expect(v.hasStarlink).toBe(true);
    expect(v.reason).toEndWith(
      "Starlink doesn't work over India, so expect no Wi-Fi for that part of the flight."
    );
  });

  test("a fitted type into London, Beijing, Shanghai or Moscow has no airspace sentence", () => {
    for (const to of ["LHR", "PEK", "PVG", "SVO"]) {
      const v = answer(to);
      expect(v.hasStarlink).toBe(true);
      expect(v.reason).not.toContain("doesn't work over");
      expect(v.reason).not.toMatch(/China|Russia/);
    }
  });
});

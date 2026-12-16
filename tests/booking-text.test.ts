/**
 * The paste-a-booking reader (src/airlines/booking-text.ts), on made-up
 * confirmations in the shapes airlines send: no real booking, name or
 * confirmation code. The reader is pure, so these pin exact legs; `today` is
 * fixed, which settles every date written without its year.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  TRIP_MAX_CHARS,
  TRIP_MAX_LEGS,
  type TripLeg,
  readBookingText,
  settleYear,
} from "../src/airlines/booking-text";
import { marketedRowFlightNumber } from "../src/airlines/flight-number";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { tripReadRules } from "../src/server/check-trip";
import { browserAirportCodes } from "../src/utils/airport-on-record";
import { airportReaderFrom } from "../src/utils/typed-route";

const TODAY = "2026-12-16";
const airport = airportReaderFrom(browserAirportCodes());
const UA = tripReadRules(SITES.united);
const AS = tripReadRules(SITES.alaska);
const HUB = tripReadRules(SITES.airline);

const read = (text: string, rules = UA) => readBookingText(text, rules, TODAY, airport);
const leg = (flight: string, date: string | null, route?: string): TripLeg => {
  const [origin, destination] = route?.split("-") ?? [];
  return {
    flight,
    carrier: flight.slice(0, 2),
    date,
    ...(origin ? { origin, destination } : {}),
  };
};

describe("United confirmations", () => {
  test("the email: a date heads each flight, airports in brackets, partner legs by the UA number", () => {
    const text = `Thank you for choosing United.
Confirmation number: ZZ9TST
Issued: Nov 30, 2026

Tue, Dec 22, 2026
UA 1234
San Francisco, CA, US (SFO)  6:00 AM
Newark, NJ, US (EWR)  2:28 PM
Boeing 737 MAX 9 · Economy (K)

Tue, Dec 22, 2026
UA 5678
Newark, NJ, US (EWR)  4:10 PM
Burlington, VT, US (BTV)  5:40 PM
Operated by Republic Airways DBA United Express

Sun, Jan 3, 2027
UA 5679 operated by SkyWest Airlines DBA United Express
Burlington, VT, US (BTV)  11:05 AM
Chicago, IL, US (ORD)  12:55 PM

Customer service is available 24/7.`;
    expect(read(text)).toEqual({
      legs: [
        leg("UA1234", "2026-12-22", "SFO-EWR"),
        leg("UA5678", "2026-12-22", "EWR-BTV"),
        leg("UA5679", "2027-01-03", "BTV-ORD"),
      ],
      elsewhere: [],
      over: 0,
    });
  });

  test("the app: the date follows the flight, airports with an arrow, no year", () => {
    const text = `Trip to Denver
Flight 1 of 2
UA1932
Departs Sat, Dec 26
IAD → DEN
8:15 AM – 10:20 AM
Flight 2 of 2
UA 2210
Departs Wed, Dec 30
DEN → IAD
3:05 PM – 8:40 PM`;
    expect(read(text).legs).toEqual([
      leg("UA1932", "2026-12-26", "IAD-DEN"),
      leg("UA2210", "2026-12-30", "DEN-IAD"),
    ]);
  });

  test("an agent's itinerary: padded numbers, the ICAO code, airports run together", () => {
    const text = ` 1  UA 1234 Y 23DEC SFOEWR HK1  0600  1428
 2  UA 0567 Y 23DEC EWRBOS HK1  1610  1730
 3  UAL 890 Y 02JAN BOSSFO HK1  0700  1035`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-23", "SFO-EWR"),
      leg("UA567", "2026-12-23", "EWR-BOS"),
      leg("UA890", "2027-01-02", "BOS-SFO"),
    ]);
  });

  test("a flight search's summary: airports named in full with their codes", () => {
    const text = `Departing flight · Tue, Dec 22
6:00 AM – 2:28 PM
United · UA 1234
San Francisco International Airport (SFO) – Newark Liberty International Airport (EWR)
Returning flight · Wed, Dec 30
7:30 PM – 11:05 PM
United · UA 1717
Newark Liberty International Airport (EWR) – San Francisco International Airport (SFO)`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-22", "SFO-EWR"),
      leg("UA1717", "2026-12-30", "EWR-SFO"),
    ]);
  });

  test("text copied as one line still splits into its flights", () => {
    expect(read("UA1234 Dec 23 SFO→EWR UA567 Dec 30 EWR→SFO").legs).toEqual([
      leg("UA1234", "2026-12-23", "SFO-EWR"),
      leg("UA567", "2026-12-30", "EWR-SFO"),
    ]);
  });

  test("slashed dates, month first; a leg count like 1/2 is no date", () => {
    const text = `Flight 1/2: UA 300 on 12/23 from LAX to ORD
Flight 2/2: UA 301 on 12/27/26 from ORD to LAX`;
    expect(read(text).legs).toEqual([
      leg("UA300", "2026-12-23", "LAX-ORD"),
      leg("UA301", "2026-12-27", "ORD-LAX"),
    ]);
  });

  test("a regional leg in its operating spelling lands on the UA number", () => {
    expect(read("SKW 5212 Dec 28 DEN-ASE\nOO 5213 Dec 29 ASE-DEN").legs).toEqual([
      leg("UA5212", "2026-12-28", "DEN-ASE"),
      leg("UA5213", "2026-12-29", "ASE-DEN"),
    ]);
  });

  test("on United's site a bare flight number is United's", () => {
    const text = `Flight number: 1234
Date: December 23, 2026
From San Francisco (SFO) to Newark (EWR)`;
    expect(read(text).legs).toEqual([leg("UA1234", "2026-12-23", "SFO-EWR")]);
    // The hub can't tell whose it is, so it reads none.
    expect(read(text, HUB).legs).toEqual([]);
  });

  test("another airline's flight is named apart, not answered", () => {
    const text = `Dec 23 UA 1234 SFO-EWR
Dec 28 AS 1100 EWR-SEA
Jan 2 United flight 2345 SEA-SFO`;
    expect(read(text)).toEqual({
      legs: [leg("UA1234", "2026-12-23", "SFO-EWR"), leg("UA2345", "2027-01-02", "SEA-SFO")],
      elsewhere: [leg("AS1100", "2026-12-28", "EWR-SEA")],
      over: 0,
    });
  });

  test("a flight listed twice is one leg, with the airports either copy gives", () => {
    const text = `Your trip: UA 1234 on Dec 23

Details
Wed, Dec 23
UA 1234
San Francisco (SFO) to Newark (EWR)`;
    expect(read(text).legs).toEqual([leg("UA1234", "2026-12-23", "SFO-EWR")]);
  });

  test("a flight with no date is kept, with no date", () => {
    expect(read("UA 1234 SFO → EWR").legs).toEqual([leg("UA1234", null, "SFO-EWR")]);
  });
});

describe("Alaska and the hub's other airlines", () => {
  test("Alaska's email on Alaska's site", () => {
    const text = `Flight 1 | Wed, Jan 6, 2027
Alaska Airlines 123
Seattle (SEA) 7:00am → Honolulu (HNL) 11:20am
Flight 2 | Sun, Jan 10, 2027
Alaska Airlines 456
Honolulu (HNL) 2:30pm → Seattle (SEA) 10:45pm`;
    expect(read(text, AS).legs).toEqual([
      leg("AS123", "2027-01-06", "SEA-HNL"),
      leg("AS456", "2027-01-10", "HNL-SEA"),
    ]);
  });

  test("capital letters: AS as a word is no flight", () => {
    const text = `ARRIVE AS 12 PM. SAME AS 2 BAGS.
FLIGHT AS 1234 DEC 23 SEA-ANC`;
    expect(read(text, AS).legs).toEqual([leg("AS1234", "2026-12-23", "SEA-ANC")]);
  });

  test("the hub answers every tracked airline, and a regional code only where it flies for one", () => {
    const text = `SK 925 · Thu, Jan 7 · CPH → EWR
EI 105 · Fri, Jan 15 · JFK → DUB
UA 5212 · Dec 28 · DEN → ASE
G7 4174 · Dec 29 · ORD → CLT
OO 5300 · Dec 30 · SEA → BOI`;
    expect(read(text, HUB)).toEqual({
      legs: [
        leg("SK925", "2027-01-07", "CPH-EWR"),
        leg("EI105", "2027-01-15", "JFK-DUB"),
        leg("UA5212", "2026-12-28", "DEN-ASE"),
        leg("UA4174", "2026-12-29", "ORD-CLT"),
      ],
      elsewhere: [],
      over: 0,
    });
  });
});

describe("dates", () => {
  test("each way a date is written", () => {
    const text = `UA 10 23 Dec 2026
UA 11 December 24, 2026
UA 12 2026-12-25
UA 13 Jan 5
UA 14 Dec 20`;
    expect(read(text).legs.map((l) => l.date)).toEqual([
      "2026-12-23",
      "2026-12-24",
      "2026-12-25",
      "2027-01-05",
      "2026-12-20",
    ]);
  });

  test("a year left out is the next date ahead, or the one just gone", () => {
    expect(settleYear(1, 5, null, TODAY)).toBe("2027-01-05");
    expect(settleYear(12, 20, null, TODAY)).toBe("2026-12-20");
    // A day's grace, for a flight already a day on where it leaves.
    expect(settleYear(12, 15, null, TODAY)).toBe("2026-12-15");
    // Past the booking window: a leg already flown.
    expect(settleYear(12, 10, null, TODAY)).toBe("2026-12-10");
  });

  test("a weekday picks the year it falls in", () => {
    // Dec 23 is a Wednesday in 2026 and a Tuesday in 2025.
    expect(settleYear(12, 23, 3, TODAY)).toBe("2026-12-23");
    expect(settleYear(12, 23, 2, TODAY)).toBe("2025-12-23");
    // A weekday no year has is ignored.
    expect(settleYear(12, 23, 0, TODAY)).toBe("2026-12-23");
  });

  test("no such day is no date", () => {
    expect(settleYear(2, 30, null, TODAY)).toBeNull();
    expect(read("UA 10 Feb 30").legs).toEqual([leg("UA10", null)]);
  });

  test("a booking's own dates (issued, paid, born) are not a flight's", () => {
    const text = `Issued: Dec 1, 2026
UA 1234 SFO-EWR
Date of birth: 01/02/1990`;
    expect(read(text).legs).toEqual([leg("UA1234", null, "SFO-EWR")]);
  });
});

describe("what isn't a booking", () => {
  test.each([
    ["", "empty"],
    ["   \n\n ", "blank"],
    ["Hi! Looking forward to seeing you on the 23rd. Bring 2 bags.", "a note"],
    ["you may 2 go", "a month's name as a word"],
    ["<html><body>Order #1234 shipped 12/23</body></html>", "a receipt"],
  ])("%j (%s) gives no flights and no error", (text) => {
    expect(read(text)).toEqual({ legs: [], elsewhere: [], over: 0 });
  });

  test("a long paste is read to its cap, and the legs past twelve are counted", () => {
    const lines = Array.from({ length: 15 }, (_, i) => `UA ${100 + i} Dec ${10 + i} SFO-LAX`);
    const r = read(lines.join("\n"));
    expect(r.legs).toHaveLength(TRIP_MAX_LEGS);
    expect(r.over).toBe(15 - TRIP_MAX_LEGS);
    expect(r.legs[0]).toEqual(leg("UA100", "2026-12-10", "SFO-LAX"));

    const huge = `${"x".repeat(TRIP_MAX_CHARS)}\nUA 1234 Dec 23`;
    expect(read(huge).legs).toEqual([]);
  });
});

describe("the reader's rules on each site", () => {
  test("every operating code it maps lands where flight-number.ts maps a row", () => {
    for (const rules of [UA, AS, HUB]) {
      for (const [code, iata] of Object.entries(rules.operators)) {
        const cfg = Object.values(AIRLINES).find((a) => a.iata === iata);
        expect(cfg).toBeDefined();
        if (cfg) expect(marketedRowFlightNumber(cfg, `${code}5212`)).toBe(`${iata}5212`);
      }
    }
  });

  test("an airline site answers its own airline alone; the hub answers all it reads", () => {
    expect(UA.carriers.filter((c) => c.answered).map((c) => c.iata)).toEqual(["UA"]);
    expect(AS.carriers.filter((c) => c.answered).map((c) => c.iata)).toEqual(["AS"]);
    expect(HUB.carriers.length).toBeGreaterThan(2);
    expect(HUB.carriers.every((c) => c.answered)).toBe(true);
    expect(UA.home).toBe("UA");
    expect(HUB.home).toBeUndefined();
  });

  test("SkyWest's code reads as United only on United's site", () => {
    expect(UA.operators.OO).toBe("UA");
    expect(HUB.operators.OO).toBeUndefined();
  });

  test("the reader stays parseable by older Safari: no lookbehind", () => {
    const src = readFileSync(join(import.meta.dir, "../src/airlines/booking-text.ts"), "utf8");
    expect(src).not.toMatch(/\(\?<[=!]/);
  });
});

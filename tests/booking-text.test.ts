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

describe("numbers that aren't flights", () => {
  // A real flight first, so a phantom leg would have a date and airports to
  // borrow, as it did before.
  const trip = (tail: string) => `Wed, Dec 23\nUA 1871\nSFO → EWR\n${tail}`;
  const only1871 = [leg("UA1871", "2026-12-23", "SFO-EWR")];

  test.each([
    ["Call United Airlines: 1-800-864-8331", "a toll-free number after the name"],
    ["Contact United 800-864-8331 any time", "a phone number with no 1-"],
    ["Reservations: UA 800-864-8331", "a phone number after the code"],
    ["United Airlines 233 S. Wacker Drive, Chicago", "a street address"],
    ["United 1 800 864 8331", "a phone number with spaces"],
    ["United +1 800 864 8331", "a phone number with its country code"],
    ["United Airlines (800) 864-8331", "a phone number with its area code in brackets"],
    ["United Airlines at 1-800-UNITED-1", "a phone number in letters"],
    ["UA 800.864.8331", "a phone number with dots"],
    ["United Airlines 233 South Wacker Drive", "a street address, spelled out"],
    ["United Airlines 450 USD", "a sum of money"],
    ["Total: United Airlines 1,234.56", "a sum with a thousands comma"],
    ["United 787 Dreamliner", "an aircraft type"],
    ["United 737-900", "an aircraft type with its series"],
    ["Confirmation: UA1234", "a confirmation code that looks like a flight"],
    ["Confirmation number: UA4K7Z", "a confirmation code that starts with UA"],
    ["Record locator: UA 1234", "a record locator"],
    ["MileagePlus number: UA 1234", "a loyalty number"],
    ["Ticket number: 0162345678901", "a ticket number"],
    ["Seat: UA 23", "a seat"],
    ["Gate: United 23", "a gate"],
    ["Terminal: UA 7", "a terminal"],
    ["Seat 23A · Gate C12 · Terminal 7 · Group 2", "seat, gate, terminal and boarding group"],
    ["United 12/23", "a date after the name"],
    ["Chicago, IL 60606", "a zip code"],
  ])("%j (%s) is no flight", (tail) => {
    expect(read(trip(tail)).legs).toEqual(only1871);
  });

  test("Alaska's phone number on Alaska's site is no flight", () => {
    const text = "Wed, Dec 23\nAS 1100\nSEA → ANC\nNeed help? Alaska Airlines 1-800-252-7522";
    expect(read(text, AS).legs).toEqual([leg("AS1100", "2026-12-23", "SEA-ANC")]);
  });

  test("the hub: phone numbers and an address for its other airlines are no flights", () => {
    const text = `QR 701 · Tue, 5 Jan 2027 · DOH → JFK
Call Qatar Airways 4022 6000
Qatar Airways +974 4022 6000
Hawaiian Airlines 3375 Koapaka Street, Honolulu`;
    expect(read(text, HUB).legs).toEqual([leg("QR701", "2027-01-05", "DOH-JFK")]);
  });

  test("a flight beside a phone number, or named a street's way, is still read", () => {
    expect(read("Dec 23 United flight 1234 SFO-EWR · questions? 1-800-864-8331").legs).toEqual([
      leg("UA1234", "2026-12-23", "SFO-EWR"),
    ]);
    // "St." running into a name is a place, not a street.
    expect(read("Dec 23 UA 1234 Lambert St. Louis").legs).toEqual([leg("UA1234", "2026-12-23")]);
    // An itinerary's times after the number are no phone number.
    expect(read(" 1  UA 1234 Y 23DEC SFOEWR HK1  0600  1428").legs).toEqual([
      leg("UA1234", "2026-12-23", "SFO-EWR"),
    ]);
  });
});

describe("a red-eye's date is the day it leaves", () => {
  test("one line, the landing date at its end", () => {
    expect(read("Wed, Dec 23  UA 1871  SFO 11:50 PM → EWR 7:58 AM Thu, Dec 24").legs).toEqual([
      leg("UA1871", "2026-12-23", "SFO-EWR"),
    ]);
  });

  test("a date heading the flight, the landing date in brackets after its times", () => {
    const text = `Wednesday, December 23, 2026
UA 302  SFO → DEN  9:05 PM – 12:31 AM (Thu, Dec 24)`;
    expect(read(text).legs).toEqual([leg("UA302", "2026-12-23", "SFO-DEN")]);
  });

  test("east across the date line, it lands the day before", () => {
    // Guam to Honolulu: out on the morning of Jan 1, in on the evening of Dec 31.
    expect(
      read("UA 200 GUM 7:35 AM Fri, Jan 1 → HNL 6:40 PM Thu, Dec 31\nUA 1 HNL-SFO 10:30 PM").legs
    ).toEqual([
      leg("UA200", "2027-01-01", "GUM-HNL"),
      // One after it with no date of its own leaves that evening or the next day.
      { ...leg("UA1", null, "HNL-SFO"), dates: ["2026-12-31", "2027-01-01"] },
    ]);
  });

  test("a day later above or below a flight is not the day it leaves", () => {
    const flight = "UA 532 ATL-IAH 7:00 AM - 8:20 AM Mon, Dec 28";
    const first = leg("UA532", "2026-12-28", "ATL-IAH");
    expect(read(`${flight}\nHotel check-in Tue, Dec 29`).legs).toEqual([first]);
    expect(read(`Hotel check-out Tue, Dec 29\n${flight}`).legs).toEqual([first]);
    expect(read(`${flight}\n\nTue, Dec 29\nUA 1871 IAH-SFO 9:00 AM - 11:05 AM`).legs).toEqual([
      first,
      leg("UA1871", "2026-12-29", "IAH-SFO"),
    ]);
  });

  test("an itinerary line with its arrival date after both times", () => {
    expect(read(" 1  UA 1871 Y 23DEC SFOEWR HK1  2350  0758  24DEC").legs).toEqual([
      leg("UA1871", "2026-12-23", "SFO-EWR"),
    ]);
  });

  test("departs and arrives on one line", () => {
    expect(
      read("UA 1871 SFO → EWR Departs Wed, Dec 23 11:50 PM Arrives Thu, Dec 24 7:58 AM").legs
    ).toEqual([leg("UA1871", "2026-12-23", "SFO-EWR")]);
  });

  test('a date after "arrives", and no other, is no flight\'s date', () => {
    expect(read("UA 1871 SFO → EWR 11:50 PM – 7:58 AM Arrives Thu, Dec 24").legs).toEqual([
      leg("UA1871", null, "SFO-EWR"),
    ]);
  });

  test("a trip with each date after the times: each is the day that flight leaves", () => {
    const text = `UA 1871  SFO 6:00 AM → EWR 2:28 PM  Wed, Dec 23
UA 1872  EWR 6:00 PM → SFO 9:28 PM  Wed, Dec 30`;
    expect(read(text).legs).toEqual([
      leg("UA1871", "2026-12-23", "SFO-EWR"),
      leg("UA1872", "2026-12-30", "EWR-SFO"),
    ]);
  });

  test("a return written with its date after the times keeps its own date, not the outbound's", () => {
    const text = `Trip to Newark · Wed, Dec 23, 2026
UA 1871  SFO 6:00 AM → EWR 2:28 PM  Wed, Dec 23
Return
UA 1872  EWR 6:00 PM → SFO 9:28 PM  Wed, Dec 30`;
    expect(read(text).legs).toEqual([
      leg("UA1871", "2026-12-23", "SFO-EWR"),
      leg("UA1872", "2026-12-30", "EWR-SFO"),
    ]);
    // A title naming the trip's first and last days decides neither flight.
    const titled = `Your trip · Dec 23 – Dec 30
UA 1871 SFO 6:00 AM → EWR 2:28 PM Wed, Dec 23
UA 1872 EWR 6:00 PM → SFO 9:28 PM Wed, Dec 30`;
    expect(read(titled).legs.map((l) => l.date)).toEqual(["2026-12-23", "2026-12-30"]);
  });

  test("the connection after a red-eye under one heading leaves the day it landed", () => {
    const text = `Wed, Dec 23, 2026
UA 1871  SFO 11:50 PM → EWR 7:58 AM  Thu, Dec 24
UA 4021  EWR 9:30 AM → BOS 10:52 AM`;
    expect(read(text).legs).toEqual([
      leg("UA1871", "2026-12-23", "SFO-EWR"),
      leg("UA4021", "2026-12-24", "EWR-BOS"),
    ]);
    // So too where "+1" says it lands the next day.
    const plus = `Wed, Dec 23
UA 1871 SFO 11:50 PM → EWR 7:58 AM +1
UA 4021 EWR 9:30 AM → BOS 10:52 AM`;
    expect(read(plus).legs.map((l) => l.date)).toEqual(["2026-12-23", "2026-12-24"]);
    // Its times alone only hint at it, since a flight west over the date
    // line lands the same day by a time earlier in the day: both days.
    expect(read(plus.replace(" +1", "")).legs.map((l) => l.date ?? l.dates)).toEqual([
      "2026-12-23",
      ["2026-12-23", "2026-12-24"],
    ]);
  });

  test("a date after an overnight flight's times, and no other, could be either day: both are kept", () => {
    const text = `UA 1871  SFO 11:50 PM → EWR 7:58 AM  Thu, Dec 24
UA 4021  EWR 9:30 AM → BOS 10:52 AM`;
    // Its connection leaves the day it landed: Dec 24 if that is the date
    // written, Dec 25 if the date written was the night it left.
    expect(read(text).legs).toEqual([
      { ...leg("UA1871", null, "SFO-EWR"), dates: ["2026-12-23", "2026-12-24"] },
      { ...leg("UA4021", null, "EWR-BOS"), dates: ["2026-12-24", "2026-12-25"] },
    ]);
  });

  test.each([
    [
      "Tokyo",
      "UA 838  Tokyo (NRT) 5:05 PM → San Francisco (SFO) 9:50 AM\nUA 1234  San Francisco (SFO) 12:30 PM → Denver (DEN) 4:05 PM",
      "UA1234",
    ],
    ["Sydney", "UA 870  SYD 10:30 AM → SFO 6:40 AM\nUA 5212  SFO 9:15 AM → SMF", "UA5212"],
    ["Singapore", "UA 2  SIN 9:05 AM → SFO 8:10 AM\nUA 1234  SFO 11:30 AM → DEN", "UA1234"],
  ])(
    "west over the date line from %s, the connection is checked on both days, never the next alone",
    (_from, flights, connection) => {
      const legs = read(`Sat, Jan 9, 2027\n${flights}`).legs;
      expect(legs[0].date).toBe("2027-01-09");
      expect(legs[1].flight).toBe(connection);
      expect(legs[1].date).toBeNull();
      expect(legs[1].dates).toEqual(["2027-01-09", "2027-01-10"]);
    }
  );

  test("a date on another flight's line is never this one's", () => {
    const text = `QR 701 DOH → JFK 05/01/2027
UA 1871 SFO 11:50 PM → EWR 7:58 AM Thu, Dec 24`;
    expect(read(text, HUB).legs.map((l) => [l.flight, l.date ?? l.dates])).toEqual([
      ["QR701", ["2027-01-05", "2027-05-01"]],
      ["UA1871", ["2026-12-23", "2026-12-24"]],
    ]);
  });

  test("a year beside a flight is no time, and a day flight's date carries to the next", () => {
    const text = `UA 1234 Tue, Dec 22, 2026 6:00 AM SFO → EWR 2:28 PM
UA 567 EWR → BOS 4:00 PM 5:15 PM`;
    expect(read(text).legs.map((l) => l.date)).toEqual(["2026-12-22", "2026-12-22"]);
  });

  test("a date after one flight's times that heads the next is the next one's", () => {
    expect(read("Dec 23 UA1234 6:00 AM 2:28 PM Dec 30 UA567 8:00 AM 9:00 AM").legs).toEqual([
      leg("UA1234", "2026-12-23"),
      leg("UA567", "2026-12-30"),
    ]);
  });
});

describe("a flight's airports", () => {
  // Each flight's airports on its own line, one flight with none: whichever
  // way round, it takes none of another flight's.
  test("a line with no airports, under flights with theirs, takes none of theirs", () => {
    const text = `QR701 on 2026-12-21 DOH → JFK
SK925 on 2026-12-21 CPH → EWR
UA1932 on 2026-12-21 DEN → ORD
EI105 on 2026-12-21`;
    expect(read(text, HUB).legs).toEqual([
      leg("QR701", "2026-12-21", "DOH-JFK"),
      leg("SK925", "2026-12-21", "CPH-EWR"),
      leg("UA1932", "2026-12-21", "DEN-ORD"),
      leg("EI105", "2026-12-21"),
    ]);
  });

  test("a line with no airports, above a flight with its own, takes none of them", () => {
    expect(read("EI105 on 2026-12-21\nUA1932 on 2026-12-21 DEN → ORD", HUB).legs).toEqual([
      leg("EI105", "2026-12-21"),
      leg("UA1932", "2026-12-21", "DEN-ORD"),
    ]);
  });

  test("airports on a line of their own under the flight are its", () => {
    const text = `UA1234 Dec 22
SFO → EWR
UA567 Dec 22
EWR → BOS`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-22", "SFO-EWR"),
      leg("UA567", "2026-12-22", "EWR-BOS"),
    ]);
  });

  test("airports on a line of their own above the flight are its", () => {
    const text = `SFO → EWR
UA1234 Dec 22
EWR → BOS
UA567 Dec 22`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-22", "SFO-EWR"),
      leg("UA567", "2026-12-22", "EWR-BOS"),
    ]);
  });

  test("after flights with airports on their line, the last one's own line below is still its", () => {
    const text = `UA1234 Dec 22 SFO → EWR
UA567 Dec 22 EWR → BOS
UA890 Dec 23
BOS → ORD`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-22", "SFO-EWR"),
      leg("UA567", "2026-12-22", "EWR-BOS"),
      leg("UA890", "2026-12-23", "BOS-ORD"),
    ]);
  });
  // Here only the vote that the other flights' airports used to swing put
  // BOS → ORD with UA890; read alone, the text says airports follow their
  // flight. No airports is the safe answer: a wrong pair would scope its
  // check to a leg it never flies.
  test("after flights with airports on their line, a line above the last one is not guessed", () => {
    const text = `UA1234 Dec 22 SFO → EWR
UA567 Dec 22 EWR → BOS
BOS → ORD
UA890 Dec 23`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-22", "SFO-EWR"),
      leg("UA567", "2026-12-22", "EWR-BOS"),
      leg("UA890", "2026-12-23"),
    ]);
  });

  test("a flight's airports printed twice, the next flight with none: it takes neither copy", () => {
    const text = `UA 1234  SFO → EWR  Tue, Dec 22
San Francisco (SFO) 6:00 AM
Newark (EWR) 2:28 PM
UA 567  Tue, Dec 22`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-22", "SFO-EWR"),
      leg("UA567", "2026-12-22"),
    ]);
  });

  test("a trip's two ends in a header are no flight's airports", () => {
    const text = `Your trip: San Francisco (SFO) to Boston (BOS)
UA 1234 Dec 22
UA 567 Dec 22

UA 1234 Dec 22
San Francisco (SFO) 6:00 AM
Newark (EWR) 2:28 PM
UA 567 Dec 22
Newark (EWR) 4:10 PM
Boston (BOS) 5:30 PM`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-22", "SFO-EWR"),
      leg("UA567", "2026-12-22", "EWR-BOS"),
    ]);
  });

  test("a line of airports between two flights is the one flight's, never both", () => {
    expect(read("UA1234 Dec 22\nSFO → EWR\nUA567 Dec 23").legs).toEqual([
      leg("UA1234", "2026-12-22", "SFO-EWR"),
      leg("UA567", "2026-12-23"),
    ]);
  });
});

describe("a seats line names every flight's airports, and sets no flight's route", () => {
  // The shape of United's receipt: two flights out, two home, and under the
  // last one the traveller's block with a seat for each flight of the trip.
  const flight = (date: string, fn: string, from: string, to: string) =>
    `${date}\n${fn}\n${from}  8:00 AM\n${to}  10:14 AM\nUnited Economy (K)\n`;
  const [GEG, DEN, MTJ] = ["Spokane, WA, US (GEG)", "Denver, CO, US (DEN)", "Montrose (MTJ)"];
  const out = [
    flight("Mon, Dec 28, 2026", "UA 1234", GEG, DEN),
    flight("Mon, Dec 28, 2026", "UA 1235", DEN, MTJ),
  ];
  const home = [
    flight("Sun, Jan 03, 2027", "UA 352", MTJ, DEN),
    flight("Sun, Jan 03, 2027", "UA 778", DEN, GEG),
  ];
  const trip = [...out, ...home].join("\n");
  const LEGS = [
    leg("UA1234", "2026-12-28", "GEG-DEN"),
    leg("UA1235", "2026-12-28", "DEN-MTJ"),
    leg("UA352", "2027-01-03", "MTJ-DEN"),
    leg("UA778", "2027-01-03", "DEN-GEG"),
  ];

  test("a return trip, its receipt copied as laid out: the flight home reads home", () => {
    const text = `Flight 1 of 2 UA1234                                     Class: United Economy (L)
Mon, Dec 28, 2026                                        Mon, Dec 28, 2026
07:40 AM                                                 10:21 AM
Denver, CO, US (DEN)                                     Spokane, WA, US (GEG)
Flight Operated by United Airlines.

Flight 2 of 2 UA778                                      Class: United Economy (K)
Sun, Jan 03, 2027                                        Sun, Jan 03, 2027
01:20 PM                                                 05:37 PM
Spokane, WA, US (GEG)                                    Denver, CO, US (DEN)
Flight Operated by United Airlines.

Traveler Details
TRAVELER/ONE
      eTicket number: 0160000000000                      Seats: DEN-GEG -----
      Frequent Flyer: UA-XXXXX000 Member                        GEG-DEN -----
Purchase Summary`;
    expect(read(text).legs).toEqual([
      leg("UA1234", "2026-12-28", "DEN-GEG"),
      leg("UA778", "2027-01-03", "GEG-DEN"),
    ]);
  });

  test.each([
    ["one line each", "Seats: GEG-DEN 26B\nDEN-MTJ 19A\nMTJ-DEN 12B\nDEN-GEG 26E"],
    [
      "each beside another label, as the receipt's two columns copy",
      "Seats: GEG-DEN 26B\neTicket number: 0160000000000\nFrequent Flyer: DEN-MTJ 19A\nMTJ-DEN 12B\nDEN-GEG 26E",
    ],
    ["no seat chosen", "Seats: GEG-DEN -----\nDEN-MTJ -----\nMTJ-DEN -----\nDEN-GEG -----"],
    ["run together", "Seats: GEG-DEN ----DEN-MTJ -----MTJ-DEN -----DEN-GEG -----"],
    ["one line", "Seats: GEG-DEN 26B, DEN-MTJ 19A, MTJ-DEN 12B, DEN-GEG 26E"],
    ["airports alone", "Seats: GEG-DEN, DEN-MTJ, MTJ-DEN, DEN-GEG"],
    ["a heading over the list", "Seat assignments\nGEG-DEN 26B\nDEN-MTJ 19A"],
    ["the seat first", "Seats: 26B (GEG-DEN), 19A (DEN-MTJ)"],
    ["arrows", "Seats: GEG → DEN 26B | DEN → MTJ 19A"],
    ["one flight's alone", "Seats: GEG-DEN 26B"],
  ])("a trip with a connection each way, the list under it: %s", (_, seats) => {
    expect(read(`${trip}\nTRAVELER/ONE\n${seats}\nTotal: 100.00 USD`).legs).toEqual(LEGS);
    // Above the flights, the list is as little the first one's.
    expect(read(`TRAVELER/ONE\n${seats}\n\n${trip}`).legs).toEqual(LEGS);
    // Between two flights, too, where a page prints it under each direction.
    expect(read([...out, seats, "", ...home].join("\n")).legs).toEqual(LEGS);
  });

  test("where only the seats line names airports, the flights are read with no route", () => {
    const text = `UA 1234 on Mon, Dec 28, 2026
UA 778 on Sun, Jan 3, 2027
Seats: DEN-GEG 26B
GEG-DEN 26E`;
    expect(read(text).legs).toEqual([leg("UA1234", "2026-12-28"), leg("UA778", "2027-01-03")]);
  });

  test.each([
    ["UA1234 Dec 28 GEG-DEN 26B", "GEG-DEN"],
    ["UA1234 Dec 28 GEG-DEN Seat 26B", "GEG-DEN"],
    ["UA1234 Dec 28 · Seat 26B · GEG-DEN", "GEG-DEN"],
    ["UA1234 Dec 28\nSeat 26B\nGEG to DEN", "GEG-DEN"],
    ["UA1234 Dec 28\nSeats: 26B, 26C\nGEG-DEN", "GEG-DEN"],
    ["UA1234 Dec 28\nSeat:\nGEG-DEN", "GEG-DEN"],
    ["Seats\nUA1234 Dec 28 GEG-DEN 26B", "GEG-DEN"],
  ])("one flight's own seat leaves its route: %s", (text, route) => {
    expect(read(text).legs).toEqual([leg("UA1234", "2026-12-28", route)]);
  });

  test.each([["Change seats"], ["Seats:"], ["Seats"], ["Bags\nSeats"]])(
    "a button or an empty line about seats between two flights leaves the next one's heading: %j",
    (line) => {
      const text = `GEG to DEN\nMon, Dec 28\nUA1234\n${line}\nDEN to MTJ\nMon, Dec 28\nUA1235\n${line}\n`;
      expect(read(text).legs).toEqual(LEGS.slice(0, 2));
    }
  );

  test("a seat list ends at the next flight, whose own heading stands", () => {
    const text = `UA1234 Dec 28 GEG-DEN
Seats: GEG-DEN 26B
UA1235 Dec 28
DEN-MTJ`;
    expect(read(text).legs).toEqual(LEGS.slice(0, 2));
  });

  test.each([
    ["Fare Rules: MTJ-GEG"],
    ["Baggage: DEN-MTJ 1PC"],
    ["Checked bags\nDEN-MTJ 1st bag $40\nGEG-DEN 1st bag $40"],
    ["Economy Plus Seats DEN-MTJ $40.00\nGEG-DEN $41.00"],
    ["Seats: DEN-MTJ: 19A\nGEG-DEN: 26B"],
    ["Seats:\nGEG-DEN\nDEN-MTJ"],
  ])("what a receipt says of the whole trip is no flight's route: %j", (list) => {
    const text = `GEG-DEN\nUA1234 Dec 28\n\nDEN-MTJ\nUA1235 Dec 28\n\nTRAVELER/ONE\n${list}\nTotal: 100.00 USD`;
    expect(read(text).legs).toEqual(LEGS.slice(0, 2));
  });

  test.each([[" · 1 checked bag"], ["\nChecked bags"], ["\nFare rules"]])(
    "each flight's own bags or fare rules stand above its route: %j",
    (line) => {
      const text = `UA1234 Mon, Dec 28${line}\nGEG-DEN\nUA1235 Mon, Dec 28${line}\nDEN-MTJ`;
      expect(read(text).legs).toEqual(LEGS.slice(0, 2));
    }
  );

  test.each([["Bags"], ["Checked bag"], ["Fare rules"]])(
    "a button above the last flight's route alone is no list for the trip: %j",
    (line) => {
      const text = `UA1234 Mon, Dec 28\nGEG-DEN\nUA1235 Mon, Dec 28\n${line}\nDEN-MTJ`;
      expect(read(text).legs).toEqual(LEGS.slice(0, 2));
      expect(read(`${text}\nBags GEG-DEN, DEN-MTJ`).legs).toEqual(LEGS.slice(0, 2));
    }
  );

  test("a bag said straight before each flight's route leaves both routes", () => {
    const text = "UA1234 Dec 28 1 checked bag GEG-DEN\nUA1235 Dec 28 1 checked bag DEN-MTJ";
    expect(read(text).legs).toEqual(LEGS.slice(0, 2));
  });

  test("bags listed after flights whose airports stand above them, or were not read, set no route", () => {
    const list = "Baggage\nGEG-DEN 1st bag $40.00\nDEN-MTJ 1st bag $40.00";
    const above =
      "Spokane (GEG) to Denver (DEN)\nUA 1234 · Mon, Dec 28\n\nDenver (DEN) to Montrose (MTJ)\nUA 1235 · Mon, Dec 28";
    expect(read(`${above}\n\n${list}`).legs).toEqual(LEGS.slice(0, 2));
    const unread = "UA1234 Mon, Dec 28 Seats GEG-DEN\nUA1235 Mon, Dec 28 Seats DEN-MTJ";
    expect(read(`${unread}\n${list}`).legs).toEqual([
      leg("UA1234", "2026-12-28"),
      leg("UA1235", "2026-12-28"),
    ]);
  });

  const DAY = "Mon, Dec 28";
  const routes = (text: string) =>
    read(text).legs.map((l) => (l.origin ? `${l.origin}-${l.destination}` : null));

  test.each([
    ["Spokane (GEG) to Denver (DEN)"],
    ["GEG 6:00 AM\nDEN 9:10 AM"],
    ["GEG\nDEN"],
    ["GEG → DEN"],
  ])("a button above the last route, the first one written its own way: %j", (first) => {
    expect(routes(`UA1234 ${DAY}\n${first}\nUA1235 ${DAY}\nBags\nDEN-MTJ`)).toEqual([
      "GEG-DEN",
      "DEN-MTJ",
    ]);
  });

  test.each<[string, string, string, string | null]>([
    ["brackets", "\nGEG-DEN", "\nDenver (DEN) to Montrose (MTJ)\nBaggage: GEG-MTJ 1PC", "DEN-MTJ"],
    ["brackets", "\nGEG-DEN", "\nDenver (DEN) to Montrose (MTJ)\nFare Rules: GEG-MTJ", "DEN-MTJ"],
    ["two lines", "\nGEG-DEN", "\nDEN 6:00 AM\nMTJ 9:10 AM\nBaggage: GEG-MTJ 1PC", "DEN-MTJ"],
    ["nothing", " GEG-DEN", "\nChecked bags GEG-MTJ", null],
    [
      "two lines, a bag's pair on the first",
      "\nSpokane (GEG)  6:00 AM\nDenver (DEN)  9:10 AM\nBags GEG-DEN 1PC",
      "\nDenver (DEN)  11:00 AM\nMontrose (MTJ)  12:10 PM\nBaggage allowance: GEG-MTJ 1PC",
      "DEN-MTJ",
    ],
  ])("the trip's list sets no route, the last flight's written as: %s", (_, first, last, want) => {
    expect(routes(`UA1234 ${DAY}${first}\nUA1235 ${DAY}${last}`)).toEqual(["GEG-DEN", want]);
  });

  test.each([
    ["its label on the pair's line", "Bags DEN-MTJ"],
    ["a price beside the pair", "Checked bags\nDEN-MTJ $40"],
    ["another pair under it", "Baggage\nDEN-MTJ\nGEG-DEN"],
    ["a start where the first flight did not land", "Fare rules\nGEG-MTJ"],
  ])("a last flight with no airports takes none from a list with %s", (_, list) => {
    expect(routes(`UA1234 ${DAY}\nGEG-DEN\nUA1235 ${DAY}\n${list}`)).toEqual(["GEG-DEN", null]);
  });

  test("nor from one airport beside it, nor a flight in between from the next one's route", () => {
    expect(routes(`UA1234 ${DAY} GEG-DEN\nUA1235 ${DAY} DEN 6:00 AM`)).toEqual(["GEG-DEN", null]);
    const third = `UA1234 ${DAY}\nGEG-DEN\nUA1235 ${DAY}\nUA1236 ${DAY}\nDEN-MTJ`;
    expect(routes(third)).toEqual(["GEG-DEN", null, "DEN-MTJ"]);
  });

  test("nor from a pair flown already, under a trip's heading, or after a flight with none", () => {
    const trip = `UA1234 ${DAY}\nGEG-DEN\nUA1235 ${DAY}\n`;
    expect(routes(`${trip}DEN-GEG\nUA1236 ${DAY}\nBags\nGEG-DEN`)).toEqual([
      "GEG-DEN",
      "DEN-GEG",
      null,
    ]);
    const headed = `GEG-MTJ\nUA1234 ${DAY}\nUA1235 ${DAY}\nBags\nMTJ-GEG`;
    expect(routes(headed).at(-1)).toBeNull();
    expect(routes(`UA1233 ${DAY}\n${trip}Bags\nDEN-MTJ`)).toEqual([null, "GEG-DEN", null]);
  });

  test("one flight's fare rules name its own airports", () => {
    expect(read("UA1234 Dec 28\nFare Rules: GEG-DEN").legs).toEqual(LEGS.slice(0, 1));
  });

  test("a list of the trip's flights with their seats is the flights' own lines", () => {
    const text = `Seat assignments
UA1234 Dec 28 GEG-DEN 26B
UA1235 Dec 28 DEN-MTJ 19A`;
    expect(read(text).legs).toEqual(LEGS.slice(0, 2));
    const table = `Date Route Flight Seats
GEG-DEN Dec 28 UA1234 26B
DEN-MTJ Dec 28 UA1235 19A`;
    expect(read(table).legs).toEqual(LEGS.slice(0, 2));
  });
});

describe("a slashed date that reads both ways", () => {
  test("on the hub, a Qatar booking's 05/01/2027 is not guessed: both days are kept", () => {
    expect(read("QR 701 DOH → JFK 05/01/2027", HUB).legs).toEqual([
      { ...leg("QR701", null, "DOH-JFK"), dates: ["2027-01-05", "2027-05-01"] },
    ]);
    expect(read("QR 701 DOH → JFK 10/01/2027", HUB).legs).toEqual([
      { ...leg("QR701", null, "DOH-JFK"), dates: ["2027-01-10", "2027-10-01"] },
    ]);
  });

  test("the text's other dates settle it: 23/01 is day first, 12/30 month first", () => {
    expect(read("QR 701 DOH → JFK 05/01/2027\nQR 702 JFK → DOH 23/01/2027", HUB).legs).toEqual([
      leg("QR701", "2027-01-05", "DOH-JFK"),
      leg("QR702", "2027-01-23", "JFK-DOH"),
    ]);
    expect(read("QR 701 DOH → JFK 12/30/2026\nQR 702 JFK → DOH 05/01/2027", HUB).legs).toEqual([
      leg("QR701", "2026-12-30", "DOH-JFK"),
      leg("QR702", "2027-05-01", "JFK-DOH"),
    ]);
  });

  test("dates that disagree settle nothing; the airline does", () => {
    const text = "QR 701 05/01/2027\nQR 702 23/01/2027\nQR 703 12/30/2026\nUA 1 05/01/2027";
    expect(read(text, HUB).legs.map((l) => [l.flight, l.date, l.dates ?? null])).toEqual([
      ["QR701", null, ["2027-01-05", "2027-05-01"]],
      ["QR702", "2027-01-23", null],
      ["QR703", "2026-12-30", null],
      ["UA1", "2027-05-01", null],
    ]);
  });

  test("an American airline's booking writes month first, on any site", () => {
    expect(read("UA 1871 SFO → EWR 05/01/2027").legs).toEqual([
      leg("UA1871", "2027-05-01", "SFO-EWR"),
    ]);
    expect(read("UA 1871 SFO → EWR 05/01/2027", HUB).legs).toEqual([
      leg("UA1871", "2027-05-01", "SFO-EWR"),
    ]);
  });

  test("with no year, each reading settles its own; the same day both ways is one date", () => {
    expect(read("QR 701 DOH → JFK 05/01", HUB).legs[0].dates).toEqual(["2027-01-05", "2027-05-01"]);
    expect(read("QR 701 DOH → JFK 05/05/2027", HUB).legs).toEqual([
      leg("QR701", "2027-05-05", "DOH-JFK"),
    ]);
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

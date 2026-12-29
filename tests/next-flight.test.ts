/**
 * The undated page's own look-up (src/client/next-flight.ts): what it asks
 * the API, and what it says of each answer. Every body here comes from this
 * process's own /api/check-flight, asked at the address the page would ask,
 * with a stand-in for the live schedule it reads; the clock is held.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import {
  type AnswerContext,
  type CheckFlightBody,
  renderFlightAnswer,
} from "../src/client/flight-answer";
import {
  type NextFlightAsk,
  nextFlightAnswer,
  nextFlightUrl,
  stillNext,
} from "../src/client/next-flight";
import type { UnheldDeparture } from "../src/components/check-flight/types";
import { noteLookupCancellations } from "../src/database/cancelled-departures";
import { createApp } from "../src/server/app";
import { readViewLine } from "../src/server/view-count";
import { addFleet, addFlight, addPlane, jsonIsland, jsonOf, makeSyntheticDb, req } from "./helpers";

const UA = "unitedstarlinktracker.com";
const AS = "alaskastarlinktracker.com";
const FN = "UA5763";
const HOUR = 3600;
const DAY = 86400;
const sec = (iso: string) => Date.parse(iso) / 1000;
/** Friday, December 4, 2026, 7:00 AM in Denver; the number leaves at 9. */
const NOW = sec("2026-12-04T14:00:00Z");
const TODAY = NOW + 2 * HOUR;

type Fetcher = NonNullable<Parameters<typeof setAssignmentFetcher>[0]>;
/** As Flightradar24 spells them. */
const MODEL: Record<string, string> = {
  N601UX: "Embraer E175LR",
  N602UX: "Embraer E175LR",
  N76502: "Boeing 737-824",
  N37502: "Boeing 737-824",
  N2846U: "Boeing 777-222(ER)",
  N809UA: "Airbus A319-131",
};
interface Listed {
  tail_number: string | null;
  departure_time?: number;
  origin?: string;
  destination?: string;
  cancelled?: boolean;
}

let db: Database | undefined;
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db?.close();
  db = undefined;
});

/** The live schedule's answer; one leg as the page expects it unless said otherwise. */
const listed = (legs: Listed[]) =>
  setAssignmentFetcher((async () =>
    legs.map((l) => ({
      origin: "DEN",
      destination: "EWR",
      aircraft_model: MODEL[l.tail_number ?? ""] ?? null,
      departure_time: TODAY,
      arrival_time: (l.departure_time ?? TODAY) + 3 * HOUR,
      ...l,
    }))) as unknown as Fetcher);

function plane(tail: string, type: string, wifi: string) {
  if (!db) throw new Error("no database");
  const yes = wifi === "Starlink";
  if (yes) addPlane(db, tail, "Starlink", { aircraft: type });
  addFleet(db, tail, yes ? "confirmed" : "negative", {
    aircraftType: type,
    verifiedWifi: wifi,
    verifiedAt: Math.floor(Date.now() / 1000) - DAY,
  });
  for (const daysAgo of [1, 3, 5]) {
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, 'UA900', 1, 'UA')`
    ).run(tail, Math.floor(Date.now() / 1000) - daysAgo * DAY, yes ? 1 : 0, wifi);
  }
}

/** A number whose flight tomorrow is held on a Starlink plane and today's isn't. */
function tomorrowHeld(now = NOW, next = TODAY) {
  setSystemTime(new Date(now * 1000));
  db = makeSyntheticDb();
  plane("N601UX", "ERJ-175", "Starlink");
  plane("N602UX", "ERJ-175", "Starlink");
  plane("N76502", "Boeing 737-800", "Starlink");
  plane("N37502", "Boeing 737-800", "Viasat");
  plane("N2846U", "Boeing 777-200", "Panasonic");
  plane("N809UA", "Airbus A319", "None");
  addFlight(db, "N601UX", FN, "DEN", next + DAY, {
    arrivalAirport: "EWR",
    lastUpdated: now - 1800,
  });
}

async function asks(path = `/check-flight/${FN}`, host = UA): Promise<NextFlightAsk> {
  const res = await createApp(db as Database).dispatch(req(path, host));
  return (jsonIsland(await res.text(), "check-flight-undated") as { ask: NextFlightAsk }).ask;
}

async function lookUp(ask: NextFlightAsk, now = NOW) {
  const body = (await jsonOf(createApp(db as Database), nextFlightUrl(ask), UA)) as CheckFlightBody;
  return { body, found: nextFlightAnswer(ask, body, now) };
}

const ON = "UA5763 from DEN to EWR on Friday, December 4, 2026";

describe("what the page asks", () => {
  test("the day and the leg its own link opens", async () => {
    tomorrowHeld();
    const ask = await asks();
    expect(ask).toMatchObject({ flightNumber: FN, daysOut: 0, aheadShares: true });
    expect(nextFlightUrl(ask)).toBe(
      "/api/check-flight?flight_number=UA5763&date=2026-12-04&origin=DEN&destination=EWR"
    );
  });

  test("a day named with no route is asked about whole, or by its other leg", () => {
    const next = { origin: null, destination: null, date: "2026-12-04" } as UnheldDeparture;
    const ask = { flightNumber: FN, next } as NextFlightAsk;
    expect(nextFlightUrl(ask)).toBe("/api/check-flight?flight_number=UA5763&date=2026-12-04");
    next.sameDayLeg = { origin: "YEG", destination: "DEN" };
    expect(nextFlightUrl(ask)).toEndWith("&date=2026-12-04&origin=YEG&destination=DEN");
  });

  test("nothing, where the page holds the next departure's plane or opens on odds", async () => {
    tomorrowHeld();
    addFlight(db as Database, "N602UX", FN, "DEN", TODAY, { arrivalAirport: "EWR" });
    expect(await asks()).toBeUndefined();
    expect(await asks("/check-flight/UA5763/2026-12-04").catch(() => undefined)).toBeUndefined();
  });

  test("nothing once the flight is an hour past, for a tab that waited", async () => {
    tomorrowHeld();
    const { next } = await asks();
    expect(stillNext(next, TODAY + HOUR - 1)).toBe(true);
    expect(stillNext(next, TODAY + HOUR)).toBe(false);
  });
});

describe("what it says of the answer", () => {
  const cases: [string, string, string, string, string][] = [
    [
      "a Starlink plane",
      "N602UX",
      `Yes for ${ON}`,
      ": it is assigned N602UX, an E175 with Starlink Wi-Fi.",
      "N602UX · E175 · Starlink",
    ],
    [
      "a plane with other Wi-Fi",
      "N2846U",
      `No for ${ON}`,
      ": it is assigned N2846U, a 777 with Panasonic Wi-Fi, not Starlink.",
      "N2846U · 777 · Panasonic",
    ],
    [
      "a plane with none",
      "N809UA",
      `No for ${ON}`,
      ": it is assigned N809UA, an A319 with no Wi-Fi.",
      "N809UA · A319 · no Wi-Fi",
    ],
  ];
  for (const [what, tail, verdict, why, state] of cases) {
    test(what, async () => {
      tomorrowHeld();
      listed([{ tail_number: tail, departure_time: TODAY + 600 }]);
      const { found } = await lookUp(await asks());
      expect(found).toMatchObject({ verdict, why, row: { state } });
      expect(found?.kind).toBe(verdict.startsWith("Yes") ? "yes" : "no");
      // The day's own time stands where other days' was printed.
      expect(found?.row.time).toBe("Fri, Dec 4, 9:10 AM MST");
      // Two hours ahead there is no share to give, and the plane can still change.
      expect(found?.trust).toBe("Aircraft can be swapped before departure.");
    });
  }

  test("a plane named hours ahead: how far to trust it, as its dated page says", async () => {
    // The afternoon before, with that day's own flight gone.
    const now = TODAY - 20 * HOUR;
    tomorrowHeld(now);
    listed([{ tail_number: "N37502" }]);
    const { found } = await lookUp(await asks(), now);
    expect(found?.verdict).toBe(`Not so far for ${ON}`);
    expect(found?.trust).toStartWith("This can still change");
    db?.close();
    tomorrowHeld(now);
    listed([{ tail_number: "N76502" }]);
    const yes = (await lookUp(await asks(), now)).found;
    expect(yes?.verdict).toMatch(/^(Yes|Planned) for UA5763 from DEN to EWR on Friday/);
    expect(yes?.trust).toStartWith("Aircraft can be swapped before departure");
  });

  test("a plane listed as Starlink and not yet read is a probable yes", async () => {
    tomorrowHeld();
    addPlane(db as Database, "N603UX", null, { aircraft: "ERJ-175" });
    addFleet(db as Database, "N603UX", "unknown", { aircraftType: "ERJ-175" });
    listed([{ tail_number: "N603UX" }]);
    const { found } = await lookUp(await asks());
    expect(found?.verdict).toBe(`Probably for ${ON}`);
    expect(found?.kind).toBe("yes");
  });

  test("a cancelled flight, in the words the page has for one it knew of", async () => {
    tomorrowHeld();
    listed([{ tail_number: null, cancelled: true }]);
    const ask = await asks();
    const { found } = await lookUp(ask);
    expect(found).toMatchObject({
      verdict: `${ON} is listed as cancelled`,
      why: ". Check with United Airlines.",
      kind: "unknown",
      row: { state: "Listed as cancelled" },
    });
    // No plane is named, so nothing is said of a swap.
    expect(found?.trust).toBeUndefined();
    // The next load knows it, says the same, and has nothing to ask.
    expect(await asks()).toBeUndefined();
  });

  test("a day the number isn't listed on", async () => {
    tomorrowHeld();
    const found = nextFlightAnswer(
      await asks(),
      {
        hasStarlink: null,
        flights: [],
        not_listed: { previous: "2026-12-03", next: "2026-12-05" },
      },
      NOW
    );
    expect(found).toMatchObject({
      verdict: "We find no UA5763 on Friday, December 4, 2026",
      why: ": the schedule we read has it next on Dec 5, so it may not fly that day. Check with United Airlines.",
      kind: "unknown",
    });
  });

  test("a type's count, where no list names the plane: the count's sentence", async () => {
    tomorrowHeld();
    const ask = { ...(await asks()), airlineName: "Alaska Airlines", aheadShares: undefined };
    const body = (p: number, lead: string): CheckFlightBody => ({
      hasStarlink: null,
      confidence: "type",
      flights: [],
      prediction: { probability: p },
      assignment: { tail_number: "N292AK" },
      message: `${lead} Starlink probability: the scheduled aircraft, N292AK, is a 737-900ER.`,
    });
    expect(nextFlightAnswer(ask, body(0.72, "~72%"), NOW)).toMatchObject({
      verdict: `About 72% chance of Starlink for ${ON}`,
      why: ": the scheduled aircraft, N292AK, is a 737-900ER.",
      kind: "likely",
      trust: "Aircraft can be swapped before departure.",
    });
    expect(nextFlightAnswer(ask, body(0, "~0%"), NOW)?.kind).toBe("no");
  });

  test("its caveat is the day's own page's, word for word", async () => {
    for (const tail of ["N602UX", "N37502"]) {
      tomorrowHeld();
      listed([{ tail_number: tail }]);
      const ask = await asks();
      const { body, found } = await lookUp(ask);
      const dated = renderFlightAnswer(body, {
        ...ask,
        date: ask.next.date,
        originZone: ask.next.zone,
        nowSec: NOW,
        zoneFor: () => ask.next.zone,
        liveTv: null,
        watchEnabled: false,
        routePlannerEnabled: false,
        tailPages: false,
        host: UA,
      } as AnswerContext);
      expect(found?.trust, tail).toBeTruthy();
      expect(dated.html, tail).toContain(found?.trust ?? "-");
      db?.close();
    }
    db = undefined;
  });

  test("no word it says is markup", async () => {
    tomorrowHeld();
    const found = nextFlightAnswer(
      await asks(),
      {
        hasStarlink: false,
        flights: [],
        message: "UA5763 is assigned to tail <b>N1</b>, verified as <i>X</i> WiFi — not Starlink.",
      },
      NOW
    );
    // Plain text: the page sets it as text, never as HTML.
    expect(found?.why).toContain("<b>N1</b>");
    expect(await Bun.file("src/client/entries/check-flight.ts").text()).not.toMatch(
      /(verdict|why|note|trust|time|state)\.innerHTML/
    );
  });
});

describe("a flight that only may be cancelled", () => {
  /** One plane's schedule has it cancelled; no look-up of the flight does. */
  function maybeCancelled(later = true) {
    tomorrowHeld();
    const d = db as Database;
    if (!later) {
      d.query("DELETE FROM upcoming_flights").run();
      addFlight(d, "N601UX", FN, "DEN", NOW - 3 * DAY, { arrivalAirport: "EWR" });
    }
    const leg = { origin: "DEN", destination: "EWR", departure_time: TODAY };
    noteLookupCancellations(
      d,
      ["UA"],
      FN,
      [{ ...leg, arrival_time: TODAY + 3 * HOUR, cancelled: true }],
      NOW - 600
    );
    d.query("UPDATE cancelled_departures SET confirmed_at = 0").run();
  }
  const opening = async () => {
    const res = await createApp(db as Database).dispatch(req(`/check-flight/${FN}`, UA));
    const html = (await res.text()).replace(/<!-- -->/g, "");
    const said = html.match(/id="next-flight"[^>]*>(.*?)<span id="next-flight-later"/s)?.[1] ?? "";
    return said.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");
  };

  for (const later of [true, false]) {
    const beside = later ? "a later plane assigned" : "no later plane";
    test(`${beside}: the page looks it up, and says the plane that flies it`, async () => {
      maybeCancelled(later);
      const ask = await asks();
      expect(ask.next).toMatchObject({ date: "2026-12-04", cancelled: { confirmed: false } });
      expect(await opening()).toBe(
        `${ON} may be cancelled. One plane's schedule says so, but another plane may fly it. Check with United Airlines.`
      );
      listed([{ tail_number: "N2846U" }]);
      const { found } = await lookUp(ask);
      expect(found).toMatchObject({
        verdict: `No for ${ON}`,
        why: ": it is assigned N2846U, a 777 with Panasonic Wi-Fi, not Starlink.",
      });
    });

    test(`${beside}: a look-up that has it cancelled too says so`, async () => {
      maybeCancelled(later);
      listed([{ tail_number: null, cancelled: true }]);
      const { found } = await lookUp(await asks());
      expect(found?.verdict).toBe(`${ON} is listed as cancelled`);
      expect(found?.why).toBe(". Check with United Airlines.");
    });

    test(`${beside}: a look-up that settles nothing leaves the page as it was sent`, async () => {
      for (const fetcher of [
        async () => [],
        async () => {
          throw new Fr24UnavailableError("shed: queue");
        },
      ]) {
        maybeCancelled(later);
        const ask = await asks();
        setAssignmentFetcher(fetcher as unknown as Fetcher);
        expect((await lookUp(ask)).found).toBeNull();
        db?.close();
      }
      db = undefined;
    });
  }
});

describe("where today's words stay", () => {
  test("the lookup is refused or fails: odds with a note, and no plane", async () => {
    tomorrowHeld();
    for (const why of ["shed: queue", "FR24 assignments error: 429"]) {
      setAssignmentFetcher(async () => {
        throw new Fr24UnavailableError(why);
      });
      const { body, found } = await lookUp(await asks());
      expect(body.hasStarlink, why).toBeNull();
      expect(found, why).toBeNull();
    }
  });

  test("the lookup finds no plane yet", async () => {
    tomorrowHeld();
    listed([]);
    expect((await lookUp(await asks())).found).toBeNull();
    listed([{ tail_number: null }]);
    expect((await lookUp(await asks())).found).toBeNull();
    // One on no list of ours: the API answers with odds, as on the dated page.
    listed([{ tail_number: "N12345" }]);
    expect((await lookUp(await asks())).found).toBeNull();
  });

  test("it left hours before other days' time: not the flight still to come", async () => {
    tomorrowHeld();
    listed([{ tail_number: "N602UX", departure_time: NOW - 2 * HOUR }]);
    const { body, found } = await lookUp(await asks());
    expect(body.hasStarlink).toBe(true);
    expect(found).toBeNull();
  });

  test("a late flight at the gate is still answered for", async () => {
    // Forty minutes past its time.
    const now = TODAY + 2400;
    tomorrowHeld(now);
    listed([{ tail_number: "N2846U" }]);
    expect((await lookUp(await asks(), now)).found?.verdict).toBe(`No for ${ON}`);
  });
});

describe("the next page of the number", () => {
  const opening = async () => {
    const res = await createApp(db as Database).dispatch(req(`/check-flight/${FN}`, UA));
    const html = (await res.text()).replace(/<!-- -->/g, "").replace(/<[^>]+>/g, "");
    return html.match(/(Not known yet for|Yes|No): as of [^,]*, .*? is assigned \w+/)?.[0];
  };
  for (const [word, tail] of [
    ["Yes", "N602UX"],
    ["No", "N2846U"],
  ]) {
    test(`opens on the ${word.toLowerCase()} found, and has nothing to ask`, async () => {
      tomorrowHeld();
      listed([{ tail_number: tail }]);
      expect((await lookUp(await asks())).found?.verdict).toBe(`${word} for ${ON}`);
      expect(await opening()).toBe(
        `${word}: as of Dec 4, 2026, 14:00 UTC, United Airlines flight ${ON} is assigned ${tail}`
      );
      expect(await asks()).toBeUndefined();
    });
  }
});

describe("the days and airports around it", () => {
  test("a number with two legs that day: the look-up is for the leg the page names", async () => {
    tomorrowHeld();
    const d = db as Database;
    addFlight(d, "N601UX", FN, "EWR", TODAY + 5 * HOUR + DAY, {
      arrivalAirport: "BOS",
      lastUpdated: NOW - 1800,
    });
    listed([
      { tail_number: "N2846U" },
      {
        tail_number: "N602UX",
        origin: "EWR",
        destination: "BOS",
        departure_time: TODAY + 5 * HOUR,
      },
    ]);
    const { found } = await lookUp(await asks());
    // The later leg has Starlink; the one at the gate does not.
    expect(found?.verdict).toBe(`No for ${ON}`);
    expect(found?.why).toContain("N2846U");
  });

  test("an evening flight west of UTC keeps the airport's own date", async () => {
    // 5 PM Friday in Los Angeles is 1:00 UTC on Saturday.
    const now = sec("2026-12-05T01:00:00Z");
    setSystemTime(new Date(now * 1000));
    db = makeSyntheticDb();
    plane("N601UX", "ERJ-175", "Starlink");
    plane("N2846U", "Boeing 777-200", "Panasonic");
    const leaves = now + 2 * HOUR;
    addFlight(db, "N601UX", FN, "LAX", leaves + DAY, { arrivalAirport: "SFO", lastUpdated: now });
    listed([{ tail_number: "N2846U", origin: "LAX", destination: "SFO", departure_time: leaves }]);
    const ask = await asks();
    expect(ask.next.date).toBe("2026-12-04");
    const { found } = await lookUp(ask, now);
    expect(found?.verdict).toBe("No for UA5763 from LAX to SFO on Friday, December 4, 2026");
    expect(found?.row.time).toBe("Fri, Dec 4, 7:00 PM PST");
  });

  test("a day with no route named takes the leg the look-up found", () => {
    const next: UnheldDeparture = {
      origin: null,
      destination: null,
      expected: TODAY,
      zone: "America/Denver",
      date: "2026-12-04",
      scheduled: false,
      named: false,
    };
    const ask: NextFlightAsk = {
      flightNumber: FN,
      airlineName: "United Airlines",
      daysOut: 0,
      next,
    };
    const leg = (o: string, d: string, tail: string) => ({
      tail_number: tail,
      aircraft_type: "ERJ-175",
      departure_airport: o,
      arrival_airport: d,
      departure_time: TODAY,
    });
    const one = nextFlightAnswer(
      ask,
      { hasStarlink: true, confidence: "verified", flights: [leg("ORD", "FLL", "N601UX")] },
      NOW
    );
    expect(one?.verdict).toBe("Yes for UA5763 from ORD to FLL on Friday, December 4, 2026");
    expect(one?.row.time).toBeUndefined();
    // Two legs on two planes: the dated page's headline tells them apart.
    const two = nextFlightAnswer(
      ask,
      {
        hasStarlink: true,
        confidence: "verified",
        flights: [leg("ORD", "FLL", "N601UX"), leg("FLL", "ORD", "N602UX")],
      },
      NOW
    );
    expect(two?.verdict).toContain("ORD → FLL on N601UX, FLL → ORD on N602UX");
    expect(two?.trust).toBe("Aircraft can be swapped before departure.");
  });

  describe("a day with no route named, and a leg of it that has left", () => {
    const next: UnheldDeparture = {
      origin: null,
      destination: null,
      expected: TODAY,
      zone: "America/Denver",
      date: "2026-12-04",
      scheduled: false,
      named: false,
    };
    const ask: NextFlightAsk = {
      flightNumber: FN,
      airlineName: "United Airlines",
      daysOut: 0,
      next,
    };
    const GONE = NOW - 2 * HOUR;
    const flown = (o: string, d: string, tail: string, departure_time: number) => ({
      tail_number: tail,
      aircraft_type: "ERJ-175",
      departure_airport: o,
      arrival_airport: d,
      departure_time,
    });
    const leg = (o: string, d: string, tail: string | null, yes: boolean | null, at: number) => ({
      origin: o,
      destination: d,
      scheduled: true,
      departure_time: at,
      tail_number: tail,
      hasStarlink: yes,
    });
    const segment = (o: string, d: string, tail: string, at: number) => ({
      tail_number: tail,
      aircraft_model: "Boeing 777-200",
      origin: o,
      destination: d,
      departure_time: at,
      hasStarlink: false,
      verified_wifi: "Panasonic",
    });
    const yesThenNo: CheckFlightBody = {
      hasStarlink: true,
      confidence: "verified",
      flights: [flown("LHR", "EWR", "N601UX", GONE)],
      legs: [leg("LHR", "EWR", "N601UX", true, GONE), leg("EWR", "LHR", "N2846U", false, TODAY)],
    };

    test("a yes on the leg that has left gives way to the no on the next one", () => {
      const found = nextFlightAnswer(ask, yesThenNo, NOW);
      expect(found).toMatchObject({
        verdict: "No for UA5763 from EWR to LHR on Friday, December 4, 2026",
        kind: "no",
      });
      expect(found?.why).toContain("N2846U");
      // Before it leaves, and for the hour after, both are told apart as on the day's page.
      const both = nextFlightAnswer(ask, yesThenNo, GONE + HOUR - 1);
      expect(both?.verdict).toContain("Starlink on LHR → EWR (N601UX, verified), not on EWR → LHR");
    });

    test("a no on the leg that has left gives way to the yes, which is then whole", () => {
      const found = nextFlightAnswer(
        ask,
        {
          ...yesThenNo,
          flights: [flown("EWR", "LHR", "N602UX", TODAY)],
          legs: [
            leg("LHR", "EWR", "N2846U", false, GONE),
            leg("EWR", "LHR", "N602UX", true, TODAY),
          ],
        },
        NOW
      );
      expect(found?.verdict).toBe("Yes for UA5763 from EWR to LHR on Friday, December 4, 2026");
      expect(found?.kind).toBe("yes");
    });

    test("of two noes, the one still to come is said", () => {
      const found = nextFlightAnswer(
        ask,
        {
          hasStarlink: false,
          flights: [],
          fallback: {
            segments: [
              segment("LHR", "EWR", "N2846U", GONE),
              segment("EWR", "LHR", "N2847U", TODAY),
            ],
          },
        },
        NOW
      );
      expect(found).toMatchObject({
        verdict: "No for UA5763 from EWR to LHR on Friday, December 4, 2026",
        why: ": it is assigned N2847U, a 777 with Panasonic Wi-Fi, not Starlink.",
      });
    });

    test("where nothing is held for the leg to come, the page stays as sent", () => {
      const legs = [leg("LHR", "EWR", "N601UX", true, GONE), leg("EWR", "LHR", null, null, TODAY)];
      expect(nextFlightAnswer(ask, { ...yesThenNo, legs }, NOW)).toBeNull();
      const no = {
        ...yesThenNo,
        hasStarlink: false,
        flights: [],
        legs: legs.map((l) => ({ ...l })),
      };
      no.legs[0].hasStarlink = false;
      const message = "UA5763 is assigned to tail N601UX, verified as Viasat WiFi — not Starlink.";
      expect(nextFlightAnswer(ask, { ...no, message }, NOW)).toBeNull();
    });
  });

  test("Alaska's page sends what its own words need, and no share measured on United", async () => {
    setSystemTime(new Date(NOW * 1000));
    db = makeSyntheticDb();
    addPlane(db, "N654QX", "Starlink", { aircraft: "Embraer ERJ-175LR", airline: "AS" });
    addFleet(db, "N654QX", "confirmed", {
      aircraftType: "Embraer ERJ-175LR",
      verifiedWifi: "Starlink",
      airline: "AS",
    });
    addFlight(db, "N654QX", "AS2304", "SEA", TODAY + DAY, {
      arrivalAirport: "PDX",
      airline: "AS",
      lastUpdated: NOW - 1800,
    });
    // Only E175s fly it, so today is a yes with nothing to look up.
    const sent = await createApp(db).dispatch(req("/check-flight/AS2304", AS));
    const html = await sent.text();
    expect(jsonIsland(html, "check-flight-undated")).toEqual({ kind: "yes" });
    expect(html).toMatch(
      /<strong[^>]*>Yes — every aircraft that flies AS2304 has Starlink<\/strong>/
    );
    expect(html).not.toContain('id="check-unheld-date"');
    // A mainline number's next plane can be either.
    addFleet(db, "N801XA", "negative", { aircraftType: "Boeing 737-900ER", airline: "AS" });
    addFlight(db, "N654QX", "AS304", "SEA", TODAY + DAY, {
      arrivalAirport: "PDX",
      airline: "AS",
      lastUpdated: NOW - 1800,
    });
    const ask = await asks("/check-flight/AS304", AS);
    expect(ask).toMatchObject({ flightNumber: "AS304", airlineName: "Alaska Airlines" });
    expect(ask.aheadShares).toBeUndefined();
    expect(ask.wholeTypes).toBeDefined();
    const found = nextFlightAnswer(
      ask,
      {
        hasStarlink: true,
        confidence: "verified",
        flights: [
          {
            tail_number: "N654QX",
            aircraft_type: "Embraer ERJ-175LR",
            departure_airport: "SEA",
            arrival_airport: "PDX",
            departure_time: TODAY,
          },
        ],
      },
      NOW
    );
    expect(found?.verdict).toBe("Yes for AS304 from SEA to PDX on Friday, December 4, 2026");
    expect(found?.why).not.toContain("verified");
  });

  test("a number that only Starlink aircraft fly is a yes with no plane known", async () => {
    setSystemTime(new Date(NOW * 1000));
    db = makeSyntheticDb();
    listed([]);
    const app = createApp(db);
    const ask = {
      flightNumber: "AS3491",
      daysOut: 0,
      airlineName: "Alaska Airlines",
      next: {
        origin: "SAN",
        destination: "FAT",
        date: "2026-12-04",
        zone: "America/Los_Angeles",
        expected: TODAY,
      },
    } as unknown as NextFlightAsk;
    const body = (await jsonOf(app, nextFlightUrl(ask), AS)) as CheckFlightBody;
    expect(body).toMatchObject({ confidence: "type", hasStarlink: null });
    const found = nextFlightAnswer(ask, body, NOW);
    const day = await app.dispatch(req("/check-flight/AS3491/2026-12-04", AS));
    expect(await day.text()).toContain(found?.verdict as string);
    expect(found).toMatchObject({
      verdict: "Yes — every aircraft that flies AS3491 has Starlink",
      kind: "yes",
    });
    expect(found?.trust).toBeUndefined();
  });
});

test("the server reads the look-up's word on the undated line alone", () => {
  expect(readViewLine("nodate yes looked_up")?.tags).toEqual({
    answer: "yes",
    surface: "undated",
    action: "looked_up",
  });
  for (const bad of [
    "answer yes looked_up",
    "recent yes looked_up",
    "nodate yes looked",
    "nodate looked_up",
  ]) {
    expect(readViewLine(bad), bad).toBeNull();
  }
});

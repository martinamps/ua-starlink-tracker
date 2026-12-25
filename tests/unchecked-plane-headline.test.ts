/**
 * A lookup that finds a number on several aircraft answers "Not sure yet"
 * when one of them is a tail we hold no check for. The card's headline named
 * the first aircraft in the list as the one "we haven't checked", so with a
 * checked Panasonic plane on the first leg and an unknown tail on the second
 * it called the checked plane unchecked and never named the other. The
 * headline is also the dated page's description and its share picture's
 * sentence.
 *
 * It now names every unchecked tail, with its leg, and says no only for the
 * legs whose aircraft we did check. Cases are drawn straight from an
 * /api/check-flight body, and once through the app on a fresh database: the
 * page as sent against what its script draws from the API. The live lookup is
 * stubbed; no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type CheckFlightBody,
  renderFlightAnswer,
} from "../src/client/flight-answer";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import { addFleet, makeFreshDb, readableText, req, withDay } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
// The clock is read once, here, and held at that reading while the file's
// tests run. Left running, a year's turn between this reading and a page
// parted them: one printed "Jan 1, 2027" where the other expected "Jan 1".
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);

type Segment = NonNullable<NonNullable<CheckFlightBody["fallback"]>["segments"]>[number];

/** The headline's two claims, apart: the planes it calls unchecked, and the rest. */
function claims(headline: string) {
  const m = headline.match(/^Not sure yet — (.*?), which we haven't checked(.*)$/);
  expect(m).not.toBeNull();
  return { unchecked: m?.[1] ?? "", rest: m?.[2] ?? "" };
}

/** Every unchecked tail is called unchecked, and no checked one is; every
 * checked tail is in the no that follows, and no unchecked one is. */
function expectNamedRight(headline: string, segments: Segment[]) {
  const { unchecked, rest } = claims(headline);
  for (const s of segments) {
    const tail = new RegExp(`\\b${s.tail_number}\\b`);
    if (s.hasStarlink === false) {
      expect(unchecked).not.toMatch(tail);
      expect(rest).toMatch(tail);
    } else {
      expect(unchecked).toMatch(tail);
      expect(rest).not.toMatch(tail);
    }
  }
  if (segments.some((s) => s.hasStarlink === false)) expect(rest).toMatch(/Starlink/);
  else expect(rest).toBe("");
}

describe("the card's headline, drawn from an API body", () => {
  const ctx: AnswerContext = {
    flightNumber: "UA457",
    date: new Date((now + DAY) * 1000).toISOString().slice(0, 10),
    daysOut: 1,
    origin: "LAX",
    originZone: "America/Los_Angeles",
    nowSec: now,
    airlineName: "United Airlines",
    zoneFor: () => "America/Chicago",
    liveTv: null,
    watchEnabled: false,
    routePlannerEnabled: true,
    tailPages: true,
    host: UA,
  };
  const dep = now + DAY;
  const no = (tail: string, origin?: string, destination?: string, at = dep): Segment => ({
    tail_number: tail,
    origin,
    destination,
    departure_time: at,
    hasStarlink: false,
    verified_wifi: "Panasonic",
    verified_at: now - DAY,
  });
  const unknown = (tail: string, origin?: string, destination?: string, at = dep): Segment => ({
    tail_number: tail,
    origin,
    destination,
    departure_time: at,
    hasStarlink: null,
  });
  const draw = (segments: Segment[]) =>
    renderFlightAnswer({ hasStarlink: false, flights: [], fallback: { segments } }, ctx);

  const mixes: [string, Segment[]][] = [
    [
      "a checked plane, then an unchecked one",
      [no("N3AAA", "LAX", "ORD"), unknown("N3UNK", "ORD", "CLE", dep + 4 * HOUR)],
    ],
    [
      "an unchecked plane, then a checked one",
      [unknown("N3UNK", "LAX", "ORD"), no("N3AAA", "ORD", "CLE", dep + 4 * HOUR)],
    ],
    [
      "three legs, the unchecked plane in the middle",
      [
        no("N3AAA", "LAX", "DEN"),
        unknown("N3UNK", "DEN", "ORD", dep + 4 * HOUR),
        no("N3BBB", "ORD", "CLE", dep + 8 * HOUR),
      ],
    ],
    [
      "three legs, two unchecked planes around a checked one",
      [
        unknown("N3UNK", "LAX", "DEN"),
        no("N3AAA", "DEN", "ORD", dep + 4 * HOUR),
        unknown("N4UNK", "ORD", "CLE", dep + 8 * HOUR),
      ],
    ],
    [
      "one unchecked plane on two legs",
      [
        unknown("N3UNK", "LAX", "DEN"),
        unknown("N3UNK", "DEN", "ORD", dep + 4 * HOUR),
        no("N3AAA", "ORD", "CLE", dep + 8 * HOUR),
      ],
    ],
    [
      "both planes unchecked",
      [unknown("N3UNK", "LAX", "ORD"), unknown("N4UNK", "ORD", "CLE", dep + 4 * HOUR)],
    ],
    ["no airports on the segments", [no("N3AAA"), unknown("N3UNK")]],
    ["two checked planes and no airports", [no("N3AAA"), unknown("N3UNK"), no("N3BBB")]],
    [
      "one leg held twice, on a checked and an unchecked plane",
      [no("N3AAA", "LAX", "ORD"), unknown("N3UNK", "LAX", "ORD", dep + 2 * HOUR)],
    ],
  ];

  for (const [name, segments] of mixes) {
    test(name, () => {
      const answer = draw(segments);
      expectNamedRight(answer.headline, segments);
      expect(answer.tone).toBe("unknown");
      // The card prints the same line, and one aircraft block per segment.
      expect(readableText(answer.html)).toContain(answer.headline);
      expect(answer.html.match(/Not checked yet/g)?.length).toBe(
        segments.filter((s) => s.hasStarlink !== false).length
      );
    });
  }

  test("each plane is named with its own leg", () => {
    const { unchecked, rest } = claims(
      draw([no("N3AAA", "LAX", "ORD"), unknown("N3UNK", "ORD", "CLE", dep + 4 * HOUR)]).headline
    );
    expect(unchecked).toContain("ORD → CLE");
    expect(unchecked).not.toContain("LAX → ORD");
    expect(rest).toContain("LAX → ORD");
    expect(rest).not.toContain("ORD → CLE");
  });

  test("one leg held twice tells its two planes apart by departure time", () => {
    const { unchecked, rest } = claims(
      draw([no("N3AAA", "LAX", "ORD"), unknown("N3UNK", "LAX", "ORD", dep + 2 * HOUR)]).headline
    );
    const time = /LAX → ORD \d{1,2}:\d{2}/;
    expect(unchecked).toMatch(time);
    expect(rest).toMatch(time);
    expect(unchecked.match(time)?.[0]).not.toBe(rest.match(time)?.[0]);
  });

  test("a plain no is unchanged: every plane checked", () => {
    const answer = draw([no("N3AAA", "LAX", "ORD"), no("N3BBB", "ORD", "CLE", dep + 4 * HOUR)]);
    expect(answer.headline).toMatch(
      withDay(/^No — UA457 on <day> doesn't have Starlink$/, ctx.date, now * 1000)
    );
    expect(answer.tone).toBe("no");
  });

  test("a tail number is escaped in the card like any outside value", () => {
    const answer = draw([no("N3AAA", "LAX", "ORD"), unknown("<b>N3", "ORD", "CLE")]);
    expect(answer.html).not.toContain("<b>N3");
  });
});

describe("through the app: the page as sent and what its script draws", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;

  // 08:00 in Los Angeles, at least two hours out, so a second leg hours later
  // is still that date at its own airport whatever the time of day here.
  const laHour = (sec: number) =>
    Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        hour: "numeric",
        hourCycle: "h23",
      }).format(new Date(sec * 1000))
    );
  const DEP = (() => {
    let t = now + 2 * HOUR;
    t -= t % HOUR;
    while (laHour(t) !== 8) t += HOUR;
    return t;
  })();
  const DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(
    new Date(DEP * 1000)
  );

  interface Leg {
    tail: string;
    from: string;
    to: string;
    dep: number;
  }
  const live = new Map<string, Leg[]>();

  function log(fn: string, leg: Leg, seenAt: number) {
    logFlightAssignments(
      db,
      "UA",
      leg.tail,
      [
        {
          flight_number: fn,
          departure_airport: leg.from,
          arrival_airport: leg.to,
          departure_time: leg.dep,
          arrival_time: leg.dep + 3 * HOUR,
        },
      ],
      seenAt
    );
  }

  function flight(fn: string, legs: [tail: string, from: string, to: string][]) {
    const held = legs.map(([tail, from, to], i) => ({ tail, from, to, dep: DEP + i * 4 * HOUR }));
    live.set(fn, held);
    for (const leg of held) {
      db.query(
        `INSERT OR IGNORE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES (?, ?, ?, 10800, ?, ?, 30)`
      ).run(fn, leg.from, leg.to, now - 30 * DAY, now - HOUR);
      log(fn, leg, now - 10 * 60);
    }
  }

  beforeAll(() => {
    db = makeFreshDb();
    db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
      new Date((now - HOUR) * 1000).toISOString()
    );
    for (const tail of ["N3AAA", "N3BBB", "N3OLD"]) {
      addFleet(db, tail, "negative", {
        aircraftType: "Boeing 757-200",
        verifiedWifi: "Panasonic",
        verifiedAt: now - DAY,
      });
    }
    flight("UA457", [
      ["N3AAA", "LAX", "ORD"],
      ["N3UNK", "ORD", "CLE"],
    ]);
    flight("UA459", [
      ["N3AAA", "LAX", "DEN"],
      ["N3UNK", "DEN", "ORD"],
      ["N3BBB", "ORD", "CLE"],
    ]);
    // UA463: the checked leg was first seen on another plane, so the page
    // carries its "Plane changed" note over the card.
    log("UA463", { tail: "N3OLD", from: "LAX", to: "ORD", dep: DEP }, now - 5 * HOUR);
    flight("UA463", [
      ["N3AAA", "LAX", "ORD"],
      ["N3UNK", "ORD", "CLE"],
    ]);
    setAssignmentFetcher(async (flightNumber: string) =>
      (live.get(flightNumber) ?? []).map((l) => ({
        tail_number: l.tail,
        aircraft_model: null,
        origin: l.from,
        destination: l.to,
        departure_time: l.dep,
        arrival_time: l.dep + 3 * HOUR,
      }))
    );
    app = createApp(db);
  });
  afterAll(() => setAssignmentFetcher(null));

  const decode = (s: string) =>
    s
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");

  async function sent(fn: string) {
    const res = await app.dispatch(req(`/check-flight/${fn}/${DATE}`, UA));
    expect(res.status).toBe(200);
    const html = await res.text();
    const config = html.match(
      /<script type="application\/json" id="check-flight-config">(.*?)<\/script>/s
    );
    return {
      html,
      description: decode(html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? ""),
      firstLine: readableText(
        html.match(/<div id="flight-answer"[^>]*>.*?<h2[^>]*>(.*?)<\/h2>/s)?.[1] ?? ""
      ),
      config: config ? JSON.parse(config[1]) : null,
    };
  }

  async function api(fn: string) {
    const res = await app.dispatch(req(`/api/check-flight?flight_number=${fn}&date=${DATE}`, UA));
    return (await res.json()) as CheckFlightBody;
  }

  /** What the page's script draws from the API's body, as check-flight.ts does. */
  const drawn = (body: CheckFlightBody, config: Record<string, unknown>) =>
    renderFlightAnswer(body, {
      ...(config as unknown as AnswerContext),
      seenAt: undefined,
      zoneFor: () => undefined,
      nowSec: Math.floor(Date.now() / 1000),
    });

  for (const fn of ["UA457", "UA459", "UA463"]) {
    test(`${fn}: the page as sent, its description and the script's redraw name the same planes`, async () => {
      const page = await sent(fn);
      const body = await api(fn);
      const segments = body.fallback?.segments ?? [];
      expect(segments.some((s) => s.hasStarlink === null)).toBe(true);
      expect(segments.some((s) => s.hasStarlink === false)).toBe(true);

      expectNamedRight(page.firstLine, segments);
      expect(page.description).toContain(` ${page.firstLine.slice(0, 60)}`);
      expect(drawn(body, page.config).headline).toBe(page.firstLine);
    });
  }

  test("the API's answer for such a date keeps every key, and lists its legs", async () => {
    const body = (await api("UA457")) as CheckFlightBody & Record<string, unknown>;
    expect(body.hasStarlink).toBe(false);
    expect(body.flights).toEqual([]);
    expect(Object.keys(body).sort()).toEqual(
      [
        ...["fallback", "flights", "hasStarlink", "method", "sameDayAlternatives"],
        // Added on a no that isn't for every leg (tests/part-no-answer.test.ts).
        ...["legs", "message"],
      ].sort()
    );
  });

  test("a swap note over the card names the checked leg's planes, not the unchecked one", async () => {
    const page = await sent("UA463");
    const note = readableText(
      page.html.match(/id="plane-swap"[^>]*>(.*?)<\/p>\s*<\/div>/s)?.[1] ?? ""
    );
    expect(note).toContain("N3OLD");
    expect(note).toContain("N3AAA");
    expect(note).not.toContain("N3UNK");
    expectNamedRight(page.firstLine, (await api("UA463")).fallback?.segments ?? []);
  });
});

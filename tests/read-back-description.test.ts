/**
 * A dated page whose answer is read back from the lookup's log dates the
 * sighting ("Aircraft as of …") and says the aircraft can be swapped. Both
 * stood at the end of the description, after the headline, and a description
 * is cut at 158 characters: once the headline named each unchecked plane with
 * its leg, the cut took the time and the caveat, and a link preview showed a
 * no with no time on it.
 *
 * The time now leads and the caveat closes, and the cut falls on the answer
 * between them. Each mix below is drawn from an /api/check-flight body by the
 * same function the page uses, filled into the page's template as the server
 * fills it, and read back from the finished head; nothing is fetched.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { type CheckFlightBody, renderFlightAnswer, seenNote } from "../src/client/flight-answer";
import type { DatedAnswer, FlightFacts, PlaneSwap } from "../src/components/check-flight/types";
import { datedPageLines, readBackDescription, renderHtml } from "../src/server/app";
import { printedDay, withDay } from "./helpers";

const SITE = SITES.united;
const HOUR = 3600;
const DAY = 86400;
const MAX = 158;
const CAVEAT = "Aircraft can be swapped before departure.";
// The clock is read once, here, and held at that reading while the file's
// tests run. Left running, a year's turn between this reading and a page
// parted them: one printed "Jan 1, 2027" where the other expected "Jan 1".
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);
const dep = now + DAY;
const DEP_DAY = new Date(dep * 1000).toISOString().slice(0, 10);

type Segment = NonNullable<NonNullable<CheckFlightBody["fallback"]>["segments"]>[number];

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

const facts: FlightFacts = {
  flightNumber: "UA457",
  airlineName: "United Airlines",
  observedTotal: 0,
  observedStarlink: 0,
  aircraftTypes: [],
  lastStarlink: null,
  routes: [],
  upcoming: [],
  siblings: [],
};

const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const TEMPLATE = readFileSync(join(import.meta.dir, "..", "index.html"), "utf8");

/**
 * The description on the finished page: the writer's line filled into the
 * template, and the attribute read as a browser reads it. The writer hands on
 * plain text and the template escapes it, once. Whatever a tail holds, the
 * attribute ends where the line ends and the line comes back whole: a value
 * left unescaped is cut short at its first quote, and one escaped twice
 * comes back with an entity in it.
 */
function onThePage(lines: { title: string; description: string } | null): string {
  const page = renderHtml(TEMPLATE, {
    siteTitle: lines?.title ?? "",
    siteDescription: lines?.description ?? "",
  });
  const head = page.slice(0, page.indexOf("</head>"));
  const written = head.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
  expect(written).not.toMatch(/[<>]/);
  expect(decode(written)).toBe(lines?.description ?? "");
  return decode(written);
}

function readBack(
  segments: Segment[],
  seenAt = now - 10 * 60,
  over: Partial<DatedAnswer> = {},
  flightNumber = "UA457"
) {
  const dated: DatedAnswer = {
    flightNumber,
    date: DEP_DAY,
    daysOut: 1,
    body: { hasStarlink: false, flights: [], fallback: { segments } },
    seenAt,
    ...over,
  };
  const lines = datedPageLines(SITE, { ...facts, flightNumber }, dated);
  expect(lines).not.toBeNull();
  return { description: onThePage(lines), seen: seenNote(seenAt), dated };
}

const swap: PlaneSwap = {
  from: "N3OLD",
  between: [],
  to: "N3AAA",
  seenAt: now - HOUR,
  zone: "America/Los_Angeles",
  toStarlink: false,
  fromStarlink: false,
  change: "same",
};

const mixes: [string, Segment[], Partial<DatedAnswer>?][] = [
  ["one plane, a checked no", [no("N3AAA", "LAX", "ORD")]],
  [
    "one plane, a checked no, with its type",
    [{ ...no("N3AAA", "LAX", "ORD"), aircraft_model: "Boeing 787-10 Dreamliner" }],
  ],
  [
    "a checked no beside one unchecked plane",
    [no("N3AAA", "LAX", "ORD"), unknown("N3UNK", "ORD", "CLE", dep + 4 * HOUR)],
  ],
  [
    "an unchecked plane first",
    [unknown("N3UNK", "LAX", "ORD"), no("N3AAA", "ORD", "CLE", dep + 4 * HOUR)],
  ],
  [
    "a checked no beside two unchecked planes",
    [
      unknown("N3UNK", "LAX", "DEN"),
      no("N3AAA", "DEN", "ORD", dep + 3 * HOUR),
      unknown("N4UNK", "ORD", "CLE", dep + 6 * HOUR),
    ],
  ],
  [
    "four legs, two unchecked planes",
    [
      no("N3AAA", "SFO", "LAX"),
      unknown("N3UNK", "LAX", "DEN", dep + 2 * HOUR),
      no("N3BBB", "DEN", "ORD", dep + 4 * HOUR),
      unknown("N4UNK", "ORD", "CLE", dep + 6 * HOUR),
    ],
  ],
  [
    "long tails and four-letter airports",
    [
      no("N12345AB", "KLAX", "KORD"),
      unknown("C-GHPQXY", "KORD", "CYYZ", dep + 4 * HOUR),
      unknown("XA-VLMNO", "CYYZ", "MMMX", dep + 8 * HOUR),
    ],
  ],
  ["a swap on the checked plane", [no("N3AAA", "LAX", "ORD")], { swap }],
  [
    "a swap beside an unchecked plane",
    [no("N3AAA", "LAX", "ORD"), unknown("N3UNK", "ORD", "CLE", dep + 4 * HOUR)],
    { swap: { ...swap, leg: { dep: "LAX", arr: "ORD" } } },
  ],
  [
    "markup in a tail",
    [no('N3"<b>&', "LAX", "ORD"), unknown("N3<i>&amp;", "ORD", "CLE", dep + 4 * HOUR)],
  ],
];

describe("a read-back description keeps its time and its swap caveat", () => {
  for (const [name, segments, over] of mixes) {
    test(name, () => {
      const { description, seen, dated } = readBack(segments, undefined, over);
      const headline = renderFlightAnswer(dated.body, {
        flightNumber: dated.flightNumber,
        date: dated.date,
        daysOut: dated.daysOut,
        nowSec: now,
        airlineName: "United Airlines",
        zoneFor: () => undefined,
        liveTv: null,
        watchEnabled: false,
        routePlannerEnabled: true,
        tailPages: true,
        host: SITE.canonicalHost,
      }).headline;

      expect(description.length).toBeLessThanOrEqual(MAX);
      expect(description).toStartWith(`${seen} `);
      expect(description).toEndWith(` ${CAVEAT}`);
      expect(seen).toMatch(/^Aircraft as of \w{3} \d{1,2}, \d\d:\d\d UTC\.$/);
      // The answer between them is the card's headline, whole or cut from its end.
      const answer = description.slice(seen.length + 1, -CAVEAT.length - 1);
      const kept = answer.replace(/…$/, "");
      expect(kept.length).toBeGreaterThan(40);
      expect(`${headline}.`).toStartWith(kept.slice(0, Math.min(kept.length, headline.length)));
      expect(answer).toMatch(withDay(/^(No|Not sure yet) — UA457 on <day> /, DEP_DAY));
    });
  }

  test("a plain no that fits is said whole, with its plane", () => {
    // A one-digit number, so the line fits on Dec 31 too: tomorrow is then
    // named with its year ("Jan 1, 2027"), and UA457's line ran one character
    // over the limit and was cut, as it should be.
    const { description, seen } = readBack(
      [{ ...no("N3AAA", "LAX", "ORD"), aircraft_model: "Boeing 787-9" }],
      undefined,
      {},
      "UA7"
    );
    expect(description).toMatch(
      withDay(
        /UTC\. No — UA7 on <day> doesn't have Starlink\. N3AAA \(.*\) has Panasonic Wi-Fi\. Aircraft can be swapped before departure\.$/,
        DEP_DAY
      )
    );
    expect(description).toStartWith(seen);
    expect(description).not.toContain("…");
    // Room for the year on any other day, so this fails today and not on Dec 31.
    const yearRoom = printedDay(DEP_DAY).includes(",") ? 0 : ", 2027".length;
    expect(description.length).toBeLessThanOrEqual(MAX - yearRoom);
  });

  test("every day and hour of sighting, and a five-digit flight number", () => {
    const year = Date.UTC(2026, 0, 1) / 1000;
    for (let d = 0; d < 365; d += 3) {
      const seenAt = year + d * DAY + (d % 24) * HOUR + 59 * 60;
      const { description, seen } = readBack(
        [
          unknown("N3UNK", "LAX", "DEN"),
          no("N3AAA", "DEN", "ORD", dep + 3 * HOUR),
          unknown("N4UNK", "ORD", "CLE", dep + 6 * HOUR),
        ],
        seenAt,
        {},
        "UA12345"
      );
      expect(description.length).toBeLessThanOrEqual(MAX);
      expect(description).toStartWith(`${seen} Not sure yet — UA12345 on `);
      expect(description).toEndWith(` ${CAVEAT}`);
    }
  });

  test("an answer with no sighting time is laid out as before", () => {
    const { description } = readBack([no("N3AAA", "LAX", "ORD")], 0, { seenAt: undefined });
    expect(description).toMatch(withDay(/^No — UA457 on <day> doesn't have Starlink\. /, DEP_DAY));
    expect(description).toEndWith(CAVEAT);
    expect(description).not.toContain("Aircraft as of");
  });
});

describe("the layout by itself", () => {
  const seen = "Aircraft as of Nov 29, 01:44 UTC.";

  test("never longer than its limit, whatever the answer's length", () => {
    for (let n = 1; n <= 400; n += 7) {
      const headline = `${"word ".repeat(n).trim()}.`;
      for (const plane of [null, "N3AAA (Boeing 737-800) has Panasonic Wi-Fi."]) {
        const text = readBackDescription(seen, headline, plane);
        expect(text.length).toBeLessThanOrEqual(MAX);
        expect(text).toStartWith(`${seen} word`);
        expect(text).toEndWith(` ${CAVEAT}`);
      }
    }
  });

  test("an answer with no spaces is still cut to fit", () => {
    const text = readBackDescription(seen, `${"x".repeat(300)}.`, null);
    expect(text.length).toBe(MAX);
    expect(text).toStartWith(`${seen} xxx`);
    expect(text).toEndWith(`… ${CAVEAT}`);
  });
});

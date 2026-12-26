/**
 * Two answers that are only a guess say so: a number we have never seen may be
 * mistyped, and a date more than a year ahead isn't on sale at any airline.
 * Neither line says the flight doesn't exist, and the text for search engines
 * stays the one every date and number gets.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES, type SiteConfig } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import {
  type CheckFlightBody,
  NOT_ON_SALE_NOTE,
  renderFlightAnswer,
} from "../src/client/flight-answer";
import { answerContext } from "../src/components/check-flight-page";
import { isPartnerNumber } from "../src/components/check-flight/unseen";
import { utcDay } from "../src/database/chart-bounds";
import { OWN_NUMBERS } from "../src/database/sql/sightings";
import { DAY_SEC } from "../src/database/sql/windows";
import { PROJECTION_HORIZON_DAYS } from "../src/outlook/odds-ahead";
import { createApp } from "../src/server/app";
import { bodyOf, makeFreshDb, readableText } from "./helpers";

const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const day = (n: number) => utcDay((now + n * DAY_SEC) * 1000);
const UNKNOWN = "UA2988";
const ON_RECORD = "UA2987";
const BOOKING = "If it's on your booking, the number is right. If not, check it.";
const CHECK_NUMBER = `${BOOKING} The odds are our estimate for flights like it.`;

let db: Database;
let app: ReturnType<typeof createApp>;

function seenRoute(fn: string, at: number): void {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, 'DEN', 'SBA', 9000, ?, ?, 3)`
  ).run(fn, at - 30 * DAY_SEC, at);
}

beforeAll(() => {
  setSystemTime(new Date(NOW_MS));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  for (const fn of [ON_RECORD, "AS2304", "HA11"]) seenRoute(fn, now - 3600);
  app = createApp(db);
});
afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  db.close();
});

const html = async (site: SiteConfig, path: string) => {
  const { status, text } = await bodyOf(app, path, site.canonicalHost);
  expect(status).toBe(200);
  return text;
};
const page = async (site: SiteConfig, path: string) => readableText(await html(site, path));
const description = (text: string) =>
  text.match(/<meta\s+name="description"\s+content="([^"]*)"/)?.[1] ?? "";

describe("a number we have never seen", () => {
  test("its odds ask for a look at the number, and are called an estimate", async () => {
    const text = await page(SITES.united, `/check-flight/${UNKNOWN}/${day(20)}`);
    expect(text).toContain(`We haven't seen ${UNKNOWN} yet. ${CHECK_NUMBER}`);
    expect(text).toContain("Check again then for a firm answer.");
    expect(text).not.toMatch(/doesn't exist|no such flight/i);
  });

  test("its undated page says it before the date is picked", async () => {
    const said = (fn: string) =>
      `We haven't seen ${fn} yet. ${BOOKING} Then pick your travel date.`;
    expect(await page(SITES.united, `/check-flight/${UNKNOWN}`)).toContain(said(UNKNOWN));
    expect(await page(SITES.hawaiian, "/check-flight/HA998")).toContain(said("HA998"));
    // Qatar's flights come from its schedule, which the check doesn't read.
    expect(await page(SITES.qatar, "/check-flight/QR998")).toContain(
      "Pick your travel date to check QR998."
    );
  });

  test("one we hold a route for isn't questioned", async () => {
    for (const path of [`/${ON_RECORD}`, `/${ON_RECORD}/${day(20)}`]) {
      expect(await page(SITES.united, `/check-flight${path}`)).not.toMatch(/the number is right/i);
    }
  });

  test("nor one the ADS-B sweep saw fly, which writes no route", async () => {
    db.query(
      `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen)
       VALUES ('UA2986', 'N28987', ?1, ?1)`
    ).run(now - 40 * DAY_SEC);
    expect(await page(SITES.united, "/check-flight/UA2986")).toContain(
      "Pick your travel date to check UA2986."
    );
    expect(await page(SITES.united, `/check-flight/UA2986/${day(20)}`)).not.toMatch(
      /the number is right/i
    );
  });

  test("nor one a look-up returned before its plane was named", async () => {
    db.query(
      `INSERT INTO unread_aircraft_log (airline, flight_number, dep_date, departure_airport, seen_at, cleared_at)
       VALUES ('UA', 'UA2985', ?, 'DEN', 0, ?)`
    ).run(day(1), now - 60);
    for (const path of ["/UA2985", `/UA2985/${day(1)}`, `/UA2985/${day(20)}`]) {
      expect(await page(SITES.united, `/check-flight${path}`)).not.toMatch(/the number is right/i);
    }
  });

  test("nor one a look-up has found a plane on", () => {
    const body: CheckFlightBody = {
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability: 0.4, n_observations: 0 },
    } as CheckFlightBody;
    const dated = { flightNumber: UNKNOWN, date: day(1), daysOut: 1, body };
    const ctx = { ...answerContext(SITES.united, dated as never), unseen: { lastSeen: null } };
    expect(readableText(renderFlightAnswer(body, ctx).html)).toContain(CHECK_NUMBER);
    const found = { ...body, assignment: { tail_number: "N12345" } } as CheckFlightBody;
    expect(readableText(renderFlightAnswer(found, ctx).html)).not.toContain(CHECK_NUMBER);
  });
});

describe("an unseen number above United's own", () => {
  const PARTNER = "UA8839";
  const NOTE = `We haven't seen ${PARTNER} yet. UA7000 to UA9999 are mostly flights that partner airlines fly, and our estimate is only for United's own planes.`;

  test("the range starts where United's own numbers end", () => {
    const { last } = OWN_NUMBERS.UA;
    expect(isPartnerNumber(`UA${last}`)).toBe(false);
    expect(isPartnerNumber(`UA${last + 1}`)).toBe(true);
    expect(isPartnerNumber("UA9999")).toBe(true);
    for (const fn of ["UA881", "AS8839", "HA7000", "QR8000"]) {
      expect(isPartnerNumber(fn)).toBe(false);
    }
  });

  test("both pages say whose flights these are, and don't doubt the number", async () => {
    for (const path of [`/${PARTNER}`, `/${PARTNER}/${day(20)}`]) {
      const text = await page(SITES.united, `/check-flight${path}`);
      expect(text).toContain(NOTE);
      expect(text).not.toMatch(/the number is right/i);
    }
  });

  test("its card promises no firm answer, and keeps the odds and the date's line", async () => {
    const card = async (fn: string, ahead: number) => {
      const text = await page(SITES.united, `/check-flight/${fn}/${day(ahead)}`);
      return text.slice(text.indexOf('id="flight-answer"'), text.indexOf("Share this"));
    };
    const near = await card(PARTNER, 20);
    expect(near).not.toContain("firm answer");
    expect(near).toMatch(/chance UA8839/);
    expect(await card(PARTNER, 900)).toContain(`${NOTE} ${NOT_ON_SALE_NOTE}`);
  });

  test("one of our own planes flew under it: no word of partners", async () => {
    seenRoute("UA8111", now - 3600);
    for (const path of ["/UA8111", `/UA8111/${day(20)}`]) {
      expect(await page(SITES.united, `/check-flight${path}`)).not.toContain("partner airlines");
    }
  });

  test("its calendar event promises an aircraft only if it is one of United's", async () => {
    const pending = "a yes or no once we see it assigned";
    const partner = await page(SITES.united, `/check-flight/${PARTNER}/${day(20)}`);
    expect(partner).toContain("only if we see one of United's own planes on the flight.");
    expect(partner).not.toContain(pending);
    expect(await page(SITES.united, `/check-flight/${UNKNOWN}/${day(20)}`)).toContain(pending);
  });

  test("a plane that a look-up has found is not called a partner's", () => {
    const body = {
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability: 0.4, n_observations: 0 },
      assignment: { tail_number: "N12345" },
    } as CheckFlightBody;
    const dated = { flightNumber: PARTNER, date: day(1), daysOut: 1, body };
    const ctx = answerContext(SITES.united, dated as never);
    expect(renderFlightAnswer(body, ctx).html).not.toContain("partner airlines");
  });
});

describe("a date more than a year ahead", () => {
  test("says it isn't on sale, in place of when the plane is assigned", async () => {
    for (const ahead of [367, 900]) {
      const text = await page(SITES.united, `/check-flight/${ON_RECORD}/${day(ahead)}`);
      const card = text.slice(text.indexOf('id="flight-answer"'), text.indexOf("Share this"));
      expect(card).toContain(NOT_ON_SALE_NOTE);
      expect(card).not.toContain("assigns aircraft about");
    }
  });

  test("a date some airline may already sell keeps its sentence", async () => {
    for (const ahead of [20, 337, 366]) {
      const text = await page(SITES.united, `/check-flight/${ON_RECORD}/${day(ahead)}`);
      expect(text).not.toContain(NOT_ON_SALE_NOTE);
      expect(text).toContain("Check again then for a firm answer.");
    }
  });

  test("a type's yes says it too, once, and names no airline", async () => {
    const text = await page(SITES.alaska, `/check-flight/AS2304/${day(900)}`);
    expect(text).toContain("every aircraft that flies AS2304 has Starlink");
    expect(text.split(NOT_ON_SALE_NOTE)).toHaveLength(2);
    expect(await page(SITES.alaska, `/check-flight/AS2304/${day(60)}`)).not.toContain(
      NOT_ON_SALE_NOTE
    );
    for (const { brand } of Object.values(SITES)) {
      expect(NOT_ON_SALE_NOTE).not.toContain(brand.title);
    }
    expect(NOT_ON_SALE_NOTE).not.toContain("United");
  });

  test("the odds it speaks of are for flights around now", () => {
    // "Around now" stops being true if odds are ever projected months ahead.
    expect(PROJECTION_HORIZON_DAYS).toBeLessThanOrEqual(31);
  });
});

test("the text for search engines carries neither line", async () => {
  for (const [site, path] of [
    [SITES.united, `/${UNKNOWN}`],
    [SITES.united, `/${UNKNOWN}/${day(20)}`],
    [SITES.united, "/UA8839"],
    [SITES.united, `/UA8839/${day(20)}`],
    [SITES.united, `/${ON_RECORD}/${day(900)}`],
    [SITES.alaska, `/AS2304/${day(900)}`],
  ] as const) {
    const text = description(await html(site, `/check-flight${path}`));
    expect(text).not.toBe("");
    expect(text).not.toMatch(/on sale|the number is right|partner airlines/i);
  }
  expect(description(await html(SITES.united, `/check-flight/${ON_RECORD}/${day(900)}`))).toContain(
    "Check again then for a firm answer."
  );
});

/**
 * A /fleet/{slug} page's meta description opens with the day of its count, as
 * the page itself prints it. A search snippet is read before the click, so it
 * may never name a fresher day than the page it leads to:
 *
 * - a count we checked tail by tail carries the page's held "As of" day
 *   (tests/aircraft-page-clock.test.ts holds that day);
 * - a count the airline published carries the airline's own date, which the
 *   page prints beside it ("updated Dec 1, 2026");
 * - a page that prints no day promises none.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { aircraftPagesFor, officialCountFor } from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { shortDate } from "../src/components/ui/format";
import { setMeta } from "../src/database/database";
import { checkSourceHealth, recordSourceSuccess } from "../src/database/source-health";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeSyntheticDb, openSnapshot, req } from "./helpers";

const DAY = 86400;
const NOW = Math.floor(Date.now() / 1000);
const DESCRIPTION_MAX = 158;
const UNITED = SITES.united.canonicalHost;
const ALASKA = SITES.alaska.canonicalHost;

type App = ReturnType<typeof createApp>;

interface Drawn {
  status: number;
  /** The day in the answer's "As of <day>." line; null when the page prints none. */
  day: string | null;
  /** The date beside "<Airline>'s own count"; null when the page shows no such count. */
  airlineDay: string | null;
  description: string;
  /** The day the description opens with; null when it opens with none. */
  opening: string | null;
  social: string;
  /** The description inside the page's JSON-LD. */
  structured: string | null;
}

async function draw(app: App, host: string, slug: string): Promise<Drawn> {
  const res = await app.dispatch(req(`/fleet/${slug}`, host));
  const html = (await res.text()).replace(/<!-- -->/g, "");
  const answer = html.match(/<p id="answer"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
  const meta = (attr: string) =>
    html.match(new RegExp(`<meta ${attr} content="([^"]*)"`))?.[1] ?? "";
  const description = meta('name="description"');
  return {
    status: res.status,
    day: answer.match(/ As of ([^<]+?)\.<\/span>/)?.[1] ?? null,
    airlineDay: html.match(/own count: [\s\S]{0,400}?, updated ([^<]+?)\.<\/p>/)?.[1] ?? null,
    description,
    opening: description.match(/^As of (.+?\d{4}), /)?.[1] ?? null,
    social: meta('property="og:description"'),
    structured: html.match(/"@type":"WebPage"[^}]*?"description":"([^"]*)"/)?.[1] ?? null,
  };
}

function logRow(
  db: Database,
  airline: "UA" | "AS",
  tail: string,
  checkedAt: number,
  row: { provider?: string | null; error?: string | null } = {}
) {
  const provider = row.provider === undefined ? "Starlink" : row.provider;
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error,
        tail_confirmed, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(
    tail,
    airline === "AS" ? "alaska" : "united",
    checkedAt,
    provider === null ? null : provider === "Starlink" ? 1 : 0,
    provider,
    airline === "AS" ? "QX2117" : "UA5001",
    row.error ?? null,
    airline
  );
}

/** Five United E175s, two with Starlink (none when `listed` is false);
 * united.com last answered at `goodAt`. */
function united(goodAt: number | null, listed = true): Database {
  const db = makeSyntheticDb();
  for (const tail of ["N101SY", "N102SY"]) {
    addFleet(db, tail, "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
    if (listed) addPlane(db, tail, "Starlink", { aircraft: "ERJ-175" });
  }
  addFleet(db, "N103SY", "negative", { aircraftType: "ERJ-175", verifiedWifi: "Viasat" });
  addFleet(db, "N104SY", "negative", { aircraftType: "E175SC", verifiedWifi: "Viasat" });
  addFleet(db, "N105SY", "negative", { aircraftType: "E175SC", verifiedWifi: "None" });
  if (goodAt !== null) logRow(db, "UA", "N101SY", goodAt);
  return db;
}

describe("every type page on the data snapshot", () => {
  test.each([
    ["UA", UNITED],
    ["AS", ALASKA],
  ] as const)(
    "%s: the description opens with a day the page prints for its count",
    async (code, host) => {
      const db = openSnapshot();
      try {
        const app = createApp(db);
        let dated = 0;
        for (const def of aircraftPagesFor(code)) {
          const page = await draw(app, host, def.slug);
          // A type this airline's data has no page for; anything else is a fault.
          if (page.status === 404) continue;
          expect({ slug: def.slug, status: page.status }).toEqual({ slug: def.slug, status: 200 });
          expect(page.description.length).toBeGreaterThan(0);
          expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
          // The share card keeps the undated answer.
          expect(page.social).not.toMatch(/^As of /);
          if (page.opening === null) {
            // Undated where the page prints no day, or where no whole answer
            // fits behind one: then it is the text the share card carries.
            if (page.day !== null) expect(page.description).toBe(page.social);
            continue;
          }
          dated++;
          expect([page.day, page.airlineDay]).toContain(page.opening);
          // The answer follows mid-sentence: a count, or a plain word lowered.
          expect(page.description.slice(`As of ${page.opening}, `.length)).toMatch(/^[a-z0-9]/);
          // Cut by the sentence, never inside one.
          expect(page.description).toMatch(/\.$/);
          expect(page.description).not.toContain("…");
        }
        expect(dated).toBeGreaterThan(0);
      } finally {
        db.close();
      }
    }
  );
});

describe("a count we checked carries the page's held day", () => {
  test("a failed check moves neither the page's day nor the description's", async () => {
    const answered = Date.UTC(2026, 10, 1, 12) / 1000;
    const db = united(answered);
    logRow(db, "UA", "N102SY", answered + 30 * 3600, { provider: null, error: "Timeout" });
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.day).toBe(shortDate("2026-11-01"));
    expect(page.opening).toBe(page.day);
    expect(page.description).not.toContain(shortDate("2026-11-02"));
    expect(page.description).toMatch(/ See every tail and where they fly\.$/);
    db.close();
  });

  test("a quiet source holds both at its last good read", async () => {
    const nowMs = NOW * 1000;
    const quietFrom = nowMs - 2 * DAY * 1000;
    const db = united(NOW - 3600);
    setMeta(db, "lastUpdated", new Date(nowMs).toISOString(), "UA");
    recordSourceSuccess(db, "sheet_scrape", "UA", quietFrom);
    recordSourceSuccess(db, "united_site", "UA", nowMs - 3600 * 1000);
    recordSourceSuccess(db, "flight_schedule", "ALL", nowMs);
    recordSourceSuccess(db, "fleet_roster", "UA", nowMs);
    await checkSourceHealth(db, { now: nowMs, notify: async () => true });
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.day).toBe(shortDate(quietFrom / 1000));
    expect(page.day).not.toBe(shortDate(NOW - 3600));
    expect(page.opening).toBe(page.day);
    db.close();
  });

  test("with no answered check, both take the stored last-updated day", async () => {
    const db = united(null);
    setMeta(db, "lastUpdated", "2026-10-20T08:00:00.000Z", "UA");
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.day).toBe(shortDate("2026-10-20"));
    expect(page.opening).toBe(page.day);
    db.close();
  });

  test("a page that prints no day promises none in its description", async () => {
    const db = united(null);
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.day).toBeNull();
    expect(page.opening).toBeNull();
    expect(page.description).toMatch(/^2 of United's 5 E175s have Starlink/);
    db.close();
  });
});

describe("a count the airline published carries the airline's date", () => {
  test("Alaska's own figure is dated as the page dates it, not by our newest check", async () => {
    // Two Alaska E175s on our list, far short of the fleet Alaska counts, so
    // the answer rests on Alaska's figure. Our check is seeded a week from the
    // figure's own date, whatever that date is: the two days can never be the
    // same day, on any day this runs or any day a new figure is dated.
    const figure = officialCountFor("AS", "e175");
    if (!figure) throw new Error("no hand-kept Alaska E175 count to test against");
    const figureAt = Date.parse(figure.asOf) / 1000;
    expect(Number.isFinite(figureAt)).toBe(true);
    const checkedAt = figureAt - 7 * DAY;
    const db = makeSyntheticDb();
    for (const tail of ["N600QX", "N601QX"]) {
      addFleet(db, tail, "confirmed", {
        airline: "AS",
        aircraftType: "Embraer E175LR",
        verifiedWifi: "Starlink",
      });
      addPlane(db, tail, "Starlink", { airline: "AS", aircraft: "Embraer E175LR" });
    }
    logRow(db, "AS", "N600QX", checkedAt);
    const page = await draw(createApp(db), ALASKA, "e175");
    expect(page.status).toBe(200);
    expect(page.day).toBe(shortDate(checkedAt));
    expect(page.airlineDay).toBe(formatFactDate(figure.asOf));
    expect(page.airlineDay).not.toBe(page.day);
    expect(page.description).toMatch(/Alaska reports/);
    expect(page.opening).toBe(page.airlineDay);
    db.close();
  });
});

describe("a long answer", () => {
  const sheet = (db: Database) =>
    db
      .query(
        `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
           verification_needed, sheet_updated, fetched_at)
         VALUES ('UA', 'express', 'E175', 5, 2, 11, 12, '12/3 1am', ?)`
      )
      .run(NOW - 3600);

  test("ends on a whole sentence, not on a cut invitation", async () => {
    const db = united(NOW - 3600);
    sheet(db);
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.opening).toBe(page.day);
    expect(page.description).toContain("per the United fleet progress sheet");
    expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    expect(page.description).toMatch(/\.$/);
    expect(page.description).not.toContain("…");
    // The share card and the JSON-LD are the text as it was, undated.
    expect(page.social).toMatch(/^2 of United's 5 E175s have Starlink/);
    expect(page.structured).toMatch(/^2 of United's 5 E175s have Starlink/);
    db.close();
  });

  test("stays undated when the one sentence that names the type cannot follow a day", async () => {
    // No tail verified, installs finished on the sheet: "Not verified yet."
    // and one long sentence, which already carries the sheet's own date.
    const db = united(NOW - 3600, false);
    sheet(db);
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.day).not.toBeNull();
    expect(page.opening).toBeNull();
    expect(page.description).toMatch(/^Not verified yet\. /);
    expect(page.description).toBe(page.social);
    db.close();
  });
});

/**
 * What the site says of our checks of united.com. United's site refused every
 * one from 25 December 2026, 17:48 UTC, while the pages went on saying "We
 * check each aircraft's Wi-Fi on united.com". The words now hold whether it
 * answers or not, and the methodology page dates its last answer from the
 * stored health record, apart from the day we last read the community sheet.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import {
  checkSourceHealth,
  recordSourceFailure,
  recordSourceSuccess,
} from "../src/database/source-health";
import { createApp } from "../src/server/app";
import { bodyOf, readableText, snapshotInMemory } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const LAST_ANSWER = Date.parse("2026-12-25T17:42:11Z");
const HOUR = 3600 * 1000;

const answeredOn = (day: string) => `United.com last answered one of our checks on ${day}.`;
const sheetReadOn = (day: string) => `We last read the community spreadsheet on ${day}.`;

/** A copy of the snapshot whose sheet was read a day after united.com's last
 * answer, and whose health record says so. */
function refusedDb(): Database {
  const db = snapshotInMemory();
  setMeta(db, "lastUpdated", "2026-12-26T05:00:00.000Z", "UA");
  recordSourceSuccess(db, "united_site", "UA", LAST_ANSWER);
  for (const kind of ["error", "empty"] as const) {
    recordSourceFailure(db, "united_site", "UA", kind, LAST_ANSWER + HOUR);
  }
  return db;
}

/** A page as served, its descriptions and structured data included. */
const everyWord = (html: string) =>
  readableText(html.replace(/<!--.*?-->/g, "")).replace(/\s+/g, " ");

async function freshness(db: Database, host: string = UA): Promise<string> {
  const { status, text } = await bodyOf(createApp(db), "/methodology", host);
  expect(status).toBe(200);
  const page = everyWord(text);
  const from = page.indexOf("How fresh it is");
  expect(from).toBeGreaterThan(-1);
  return page.slice(from, page.indexOf("What we can't tell you"));
}

describe("the methodology page dates united.com's last answer", () => {
  test("a refusal and a page without a reading leave the date where it was", async () => {
    const said = await freshness(refusedDb());
    expect(said).toContain(answeredOn("December 25, 2026"));
    expect(said).toContain(sheetReadOn("December 26, 2026"));
    expect(said).not.toMatch(/checks (and schedule updates )?run/i);
  });

  test("the sheet keeps its own day once the site counts as quiet", async () => {
    const db = refusedDb();
    await checkSourceHealth(db, { now: LAST_ANSWER + 12 * HOUR });
    // The pages' "last updated" is held at the last answer; the sheet was read since.
    expect(createReaderFactory(db)("UA").getLastUpdatedRaw()).toStartWith("2026-12-25");
    const said = await freshness(db);
    expect(said).toContain(answeredOn("December 25, 2026"));
    expect(said).toContain(sheetReadOn("December 26, 2026"));
  });

  test("the next answer moves it", async () => {
    const db = refusedDb();
    recordSourceSuccess(db, "united_site", "UA", LAST_ANSWER + 48 * HOUR);
    expect(await freshness(db)).toContain(answeredOn("December 27, 2026"));
  });

  test("with no answer on record it says nothing of one", async () => {
    const db = snapshotInMemory();
    db.query("DELETE FROM meta WHERE key = 'UA:source_health.united_site'").run();
    expect(await freshness(db)).not.toContain("last answered");
  });

  test("Alaska's page, whose site shows us no Wi-Fi, says nothing of one", async () => {
    const db = refusedDb();
    recordSourceSuccess(db, "alaska_site", "AS", LAST_ANSWER);
    expect(await freshness(db, AS)).not.toContain("last answered");
    expect(createReaderFactory(db)("ALL").getSiteAnsweredAt()).toBeNull();
  });
});

/** Says that a check of united.com goes on, whatever the site answers. */
const CHECK_GOES_ON =
  /We check each aircraft's Wi-Fi|We check an aircraft against|then check aircraft against|is checked on united\.com|against united\.com every|Checks and schedule updates run|so we check United's|We check each flight|still reads|check of united\.com reads|lists no Wi-Fi|verified (near departure|once the aircraft)/;

describe("no page says that a check of united.com goes on", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    db = refusedDb();
    app = createApp(db);
  });
  afterAll(() => db.close());

  const pages = [
    ...[
      "/",
      "/check-flight",
      "/check-flight/UA1",
      "/how-to-check",
      "/methodology",
      "/newly-equipped",
      "/fleet",
      "/fleet/crj-450",
      "/install-rate",
      "/chrome",
      "/llms.txt",
      "/feed.xml",
    ].map((path) => [UA, path] as const),
    ...["/", "/airlines/united", "/llms.txt"].map((path) => [HUB, path] as const),
  ];
  test.each(pages)("%s%s", async (host, path) => {
    const { status, text } = await bodyOf(app, path, host);
    expect(status).toBe(200);
    expect(everyWord(text)).not.toMatch(CHECK_GOES_ON);
  });

  test("a plane's page tells its reading in the past", async () => {
    const tails = db
      .query(
        `SELECT MIN(tail_number) AS tail FROM united_fleet
         WHERE airline = 'UA' AND starlink_status = 'negative' GROUP BY verified_wifi`
      )
      .all() as Array<{ tail: string }>;
    expect(tails.length).toBeGreaterThan(0);
    for (const { tail } of tails) {
      const { text } = await bodyOf(app, `/fleet/${tail}`, UA);
      expect(everyWord(text), tail).not.toMatch(CHECK_GOES_ON);
      expect(everyWord(text), tail).toMatch(
        /check of united\.com read |United\.com listed no Wi-Fi/
      );
    }
  });
});

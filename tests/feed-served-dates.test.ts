/**
 * The feed never dates anything after the moment it is served. A day-dated
 * entry is stamped at that day's noon, so every morning a listing found that
 * day was dated hours ahead, the feed's own <updated> with it, and it sorted
 * above a plane our checks had settled earlier that morning. Readers may hide
 * or misorder an entry dated in the future.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { bodyOf, makeSyntheticDb, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const TODAY = new Date().toISOString().slice(0, 10);
const YESTERDAY = new Date(Date.parse(`${TODAY}T00:00:00Z`) - 86_400_000)
  .toISOString()
  .slice(0, 10);
const MORNING = `${TODAY}T09:30:00Z`;
const AFTERNOON = `${TODAY}T15:00:00Z`;
const SETTLED = `${TODAY}T02:00:00Z`;

function seed(
  db: Database,
  tail: string,
  o: { verified: string | null; found: string; verifiedAt?: string; settledAt?: string }
) {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, starlink_settled_at, airline)
     VALUES ('Boeing 737 MAX 9', 'Starlink', '4', '', ?, ?, 'United Airlines', 'mainline', ?, ?, ?, 'UA')`
  ).run(
    o.found,
    tail,
    o.verified,
    o.verifiedAt ? utc(o.verifiedAt) : null,
    o.settledAt ? utc(o.settledAt) : null
  );
}

let db: Database;

beforeAll(() => {
  setSystemTime(new Date(MORNING));
  db = makeSyntheticDb();
  // Found today, each kind: reported (the sheet says Starlink, our check says
  // not), listed (counted, our checks not settled), and confirmed with no
  // settled stamp. All three are dated by today's noon.
  seed(db, "N40001", { verified: "Viasat", found: TODAY, verifiedAt: `${TODAY}T01:00:00Z` });
  seed(db, "N40002", { verified: null, found: TODAY });
  seed(db, "N40004", { verified: "Starlink", found: TODAY, verifiedAt: `${TODAY}T01:00:00Z` });
  // Settled at 02:00 today, found yesterday: dated to the second.
  seed(db, "N40003", {
    verified: "Starlink",
    found: YESTERDAY,
    verifiedAt: SETTLED,
    settledAt: SETTLED,
  });
});
afterAll(() => setSystemTime());

async function feedAt(iso: string) {
  setSystemTime(new Date(iso));
  const { status, text } = await bodyOf(createApp(db), "/feed.xml", UA);
  expect(status).toBe(200);
  return text;
}

const datesOf = (xml: string) =>
  [...xml.matchAll(/<(updated|published)>([^<]+)<\/\1>/g)].map((m) => m[2]);
const feedUpdatedOf = (xml: string) =>
  xml.match(/<\/id>\s*<updated>([^<]+)<\/updated>\s*<author>/)?.[1];
const entriesOf = (xml: string) => xml.split("<entry>").slice(1);
const entryFor = (xml: string, tail: string) =>
  entriesOf(xml).find((e) => e.includes(`#${tail}"`)) ?? "";
const updatedOf = (entry: string) => entry.match(/<updated>([^<]+)<\/updated>/)?.[1];

describe("/feed.xml served before noon on a found day", () => {
  test("no <updated> or <published> is later than the moment it is served", async () => {
    const xml = await feedAt(MORNING);
    const dates = datesOf(xml);
    // The feed's own date and one per entry, all four kinds present.
    expect(entriesOf(xml).length).toBe(4);
    expect(dates.length).toBe(5);
    for (const d of dates) {
      expect(Date.parse(d), `${d} is after ${MORNING}`).toBeLessThanOrEqual(Date.parse(MORNING));
    }
  });

  test("today's day-dated entries hold at the day's start, so a poll doesn't move them", async () => {
    const early = await feedAt(MORNING);
    const later = await feedAt(`${TODAY}T11:59:59Z`);
    for (const tail of ["N40001", "N40002", "N40004"]) {
      expect(updatedOf(entryFor(early, tail))).toBe(`${TODAY}T00:00:00Z`);
      expect(updatedOf(entryFor(later, tail))).toBe(`${TODAY}T00:00:00Z`);
    }
  });

  test("the plane settled this morning leads, and dates the feed", async () => {
    const xml = await feedAt(MORNING);
    expect(entriesOf(xml)[0]).toContain("#N40003");
    expect(updatedOf(entryFor(xml, "N40003"))).toBe(SETTLED);
    expect(feedUpdatedOf(xml)).toBe(SETTLED);
  });

  test("entry ids are the same as at any other hour", async () => {
    const idsOf = (xml: string) =>
      [...xml.matchAll(/<entry>[\s\S]*?<id>([^<]+)<\/id>/g)].map((m) => m[1]);
    const morning = idsOf(await feedAt(MORNING));
    const afternoon = idsOf(await feedAt(AFTERNOON));
    expect(new Set(morning)).toEqual(new Set(afternoon));
    expect(morning).toContain(`tag:${UA},2026:reported:N40001`);
    expect(morning).toContain(`tag:${UA},2026:listed:N40002`);
  });
});

describe("/feed.xml served after noon", () => {
  test("a found day's noon stamp, now past, is served as it always was", async () => {
    const xml = await feedAt(AFTERNOON);
    for (const tail of ["N40001", "N40002", "N40004"]) {
      expect(updatedOf(entryFor(xml, tail))).toBe(`${TODAY}T12:00:00Z`);
    }
    expect(feedUpdatedOf(xml)).toBe(`${TODAY}T12:00:00Z`);
    for (const d of datesOf(xml)) {
      expect(Date.parse(d)).toBeLessThanOrEqual(Date.parse(AFTERNOON));
    }
  });
});

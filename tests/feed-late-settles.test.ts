/**
 * The feed takes its newest entries by what they are dated by, so a plane
 * listed long before our checks settle it still reaches a subscriber as "now
 * has Starlink": N502GJ, listed 17 Nov 2026 and settled 13 Dec, never did. No
 * entry that left a feed comes back to it, and a plane that has long read
 * Starlink is not news when its verdict is cleared and set again.
 *
 * Reads the feed as each host serves it. No test opens any outside host.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { getRecentInstalls } from "../src/database/database";
import { FEED_TAKES_SETTLES_FROM, createApp } from "../src/server/app";
import { addFleet, addPlane, makeSyntheticDb, req } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const DAY = 24 * 3600;
const HOUR = 3600;
const FROM = FEED_TAKES_SETTLES_FROM;
/** The clock of the tests that hold one moment: ten days into the new take. */
const NOW = FROM + 10 * DAY + 18 * HOUR;

beforeEach(() => setSystemTime(new Date(NOW * 1000)));
afterEach(() => setSystemTime());
afterAll(() => setSystemTime());

const dayOf = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const atom = (sec: number) => `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`;
const tailAt = (i: number) => `N${20000 + i}`;

function list(db: Database, tail: string, foundAt: number, airline = "UA"): void {
  addPlane(db, tail, null, { airline });
  addFleet(db, tail, "unknown", { airline, verifiedAt: null });
  db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?").run(
    dayOf(foundAt),
    tail
  );
}

function readStarlink(db: Database, tail: string, at: number): void {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, 1, 'Starlink', 'Boeing 737-900', 'UA100', NULL, 1, 'UA')`
  ).run(tail, at);
}

function settle(db: Database, tail: string, at: number): void {
  db.query(
    "UPDATE starlink_planes SET verified_wifi = 'Starlink', verified_at = ?1, starlink_settled_at = ?1 WHERE TailNumber = ?2"
  ).run(at, tail);
}

interface Entry {
  tail: string;
  id: string;
  title: string;
  updated: string;
}

async function feed(db: Database, host = UA_HOST): Promise<Entry[]> {
  const res = await createApp(db).dispatch(req("/feed.xml", host));
  expect(res.status).toBe(200);
  const pick = (e: string, re: RegExp) => e.match(re)?.[1] ?? "";
  return (await res.text())
    .split("<entry>")
    .slice(1)
    .map((e) => ({
      tail: pick(e, /<link href="[^"#]*#([^"]+)"\/>/),
      id: pick(e, /<id>([^<]*)<\/id>/),
      title: pick(e, /<title>([^<]*)<\/title>/),
      updated: pick(e, /<updated>([^<]*)<\/updated>/),
    }));
}

/** One plane listed 40 days ago and 60 listed since, three a day. */
function behindSixty(): { db: Database; late: string } {
  const db = makeSyntheticDb();
  const late = "N502GJ";
  list(db, late, NOW - 40 * DAY);
  for (let i = 0; i < 60; i++) list(db, tailAt(i), NOW - (20 - Math.floor(i / 3)) * DAY);
  return { db, late };
}

describe("/feed.xml: a plane settled long after it was listed", () => {
  test("arrives once settled, first and dated by the settle, under its confirmed id", async () => {
    const { db, late } = behindSixty();
    const before = await feed(db);
    expect(before.length).toBe(50);
    expect(before.map((e) => e.tail)).not.toContain(late);

    const at = NOW - 2 * HOUR;
    for (const h of [26, 2]) readStarlink(db, late, NOW - h * HOUR);
    settle(db, late, at);
    const after = await feed(db);
    expect(after[0]).toEqual({
      tail: late,
      id: `https://${UA_HOST}/newly-equipped#${late}`,
      title: `United Airlines ${late} (Boeing 737-900) now has Starlink`,
      updated: atom(at),
    });
    // One in, the oldest out; every other entry is as it was.
    expect(after.length).toBe(50);
    expect(after.slice(1)).toEqual(before.slice(0, 49));
    // The page's own order and every other reader of the log stay on the found day.
    expect(getRecentInstalls(db, "UA", 50).map((r) => r.TailNumber)).not.toContain(late);
    db.close();
  });

  test("the all-airlines feed takes it too, inside United's share", async () => {
    const { db, late } = behindSixty();
    for (let i = 0; i < 3; i++) list(db, `N${800 + i}AK`, NOW - 60 * DAY, "AS");
    const before = await feed(db, HUB_HOST);
    const others = (es: Entry[]) => es.filter((e) => e.title.startsWith("Alaska")).map((e) => e.id);
    expect(others(before).length).toBe(3);
    expect(before.map((e) => e.tail)).not.toContain(late);

    readStarlink(db, late, NOW - 2 * HOUR);
    settle(db, late, NOW - 2 * HOUR);
    const after = await feed(db, HUB_HOST);
    expect(after[0].tail).toBe(late);
    expect(after.length).toBe(before.length);
    expect(others(after)).toEqual(others(before));
    db.close();
  });

  test("a settle from before the new take brings nothing back", async () => {
    const { db, late } = behindSixty();
    const before = await feed(db);
    readStarlink(db, late, FROM - 2 * DAY);
    settle(db, late, FROM - 1);
    expect(await feed(db)).toEqual(before);
    db.close();
  });

  test("a plane that read Starlink for months, cleared and settled again, is no news", async () => {
    const { db, late } = behindSixty();
    const before = await feed(db);
    for (const days of [200, 90, 31, 1]) readStarlink(db, late, NOW - days * DAY);
    settle(db, late, NOW - 12 * HOUR);
    expect(await feed(db)).toEqual(before);
    db.close();
  });
});

describe("/feed.xml over three months of listings and settles", () => {
  // Two or so listed a day, each settled after a day or two or, one in five,
  // weeks later; a third are settled before the new take begins.
  async function follow(host: string, share: number) {
    let seed = 7;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const db = makeSyntheticDb();
    const start = FROM - 45 * DAY;
    const due: Array<{ tail: string; at: number }> = [];
    const gone = new Set<string>();
    const settledSince: string[] = [];
    const announced = new Set<string>();
    let shown = new Set<string>();
    let n = 0;
    for (let d = 0; d < 90; d++) {
      const now = start + d * DAY + 18 * HOUR;
      for (let k = 0; k < 1 + Math.floor(rnd() * 3); k++) {
        const tail = tailAt(n++);
        list(db, tail, now);
        due.push({ tail, at: now + (rnd() < 0.2 ? 10 + rnd() * 30 : 1 + rnd() * 2) * DAY });
      }
      setSystemTime(new Date(now * 1000));
      for (const s of due.filter((x) => x.at > now - DAY && x.at <= now)) {
        readStarlink(db, s.tail, s.at);
        settle(db, s.tail, s.at);
        if (s.at >= FROM) settledSince.push(s.tail);
      }
      const entries = await feed(db, host);
      expect(entries.length).toBeLessThanOrEqual(share);
      const ids = new Set(entries.map((e) => e.id));
      expect([...ids].filter((id) => gone.has(id))).toEqual([]);
      for (const id of shown) if (!ids.has(id)) gone.add(id);
      for (const e of entries) if (e.title.endsWith("now has Starlink")) announced.add(e.tail);
      shown = ids;
    }
    db.close();
    return { gone, missed: settledSince.filter((t) => !announced.has(t)), settledSince };
  }

  test.each([
    [UA_HOST, 50],
    [HUB_HOST, 17],
  ])(
    "%s: every settle is announced, and no entry that left comes back",
    async (host, share) => {
      const { gone, missed, settledSince } = await follow(host, share);
      expect(settledSince.length).toBeGreaterThan(50);
      expect(gone.size).toBeGreaterThan(50);
      expect(missed).toEqual([]);
    },
    60_000
  );
});

/**
 * The United homepage's in-the-air line: /fleet's own count, linked to its
 * map, honest when nothing flies and silent on a count when the schedule has
 * gone quiet. Other sites' homepages don't carry it.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { IN_AIR_SCHEDULE_STALE_SEC } from "../src/components/fleet/in-the-air";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf as fetched, makeSyntheticDb, readableText } from "./helpers";

const H = 3600;
const UA = SITES.united.canonicalHost;

type Db = ReturnType<typeof makeSyntheticDb>;

function equipped(db: Db, tail: string, airline = "UA") {
  addPlane(db, tail, "Starlink", { airline, aircraft: "ERJ-175" });
  addFleet(db, tail, "confirmed", { airline, aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
}

function leg(db: Db, tail: string, fn: string, dep: number, arr: number, written: number) {
  db.query(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
       departure_time, arrival_time, last_updated, airline) VALUES (?, ?, 'ORD', 'IAH', ?, ?, ?, 'UA')`
  ).run(tail, fn, dep, arr, written);
}

/** Another source behind United's pages, quiet since `agoSec`: the footer
 * stamp is held back to it, the schedule's own freshness is not. */
function quietSource(db: Db, source: string, agoSec: number) {
  const since = (Math.floor(Date.now() / 1000) - agoSec) * 1000;
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    `UA:source_health.${source}`,
    JSON.stringify({
      firstSeenAt: since,
      lastSuccessAt: since,
      quietSince: since,
      failuresSinceSuccess: 9,
      alarmSent: false,
    })
  );
}

/** `aloft` equipped tails flying now, one landed, one leaving later, one without Starlink. */
function world(aloft: number, writtenAgo = 60, quiet?: string, extra?: (db: Db) => void) {
  const now = Math.floor(Date.now() / 1000);
  const db = makeSyntheticDb();
  for (let i = 0; i < aloft; i++) {
    const t = `N${100 + i}SY`;
    equipped(db, t);
    leg(db, t, `UA${5000 + i}`, now - H, now + 2 * H, now - writtenAgo);
  }
  equipped(db, "N900SY");
  leg(db, "N900SY", "UA5900", now - 5 * H, now - 2 * H, now - writtenAgo);
  equipped(db, "N901SY");
  leg(db, "N901SY", "UA5901", now + 4 * H, now + 6 * H, now - writtenAgo);
  addFleet(db, "N200XX", "negative", { aircraftType: "ERJ-175", verifiedWifi: "Panasonic" });
  leg(db, "N200XX", "UA5200", now - H, now + H, now - writtenAgo);
  if (quiet) quietSource(db, quiet, 8 * H);
  extra?.(db);
  return createApp(db);
}

const bodyOf = async (...a: Parameters<typeof fetched>) => {
  const r = await fetched(...a);
  expect(r.status).toBe(200);
  return r.text;
};

const line = (html: string) => html.match(/<p id="home-in-air"[^>]*>(.*?)<\/p>/s)?.[1] ?? null;
const words = (html: string | null) =>
  readableText((html ?? "").replace(/<[^>]+>/g, "").replace(/<!-- -->/g, ""))
    .replace(/\s+/g, " ")
    .trim();
const fleetCount = (html: string) => html.match(/class="js-air-count">([\d,]+)</)?.[1];

afterEach(() => setSystemTime());

describe("the United homepage's in-the-air line", () => {
  test("states /fleet's own count, by schedule, linked to the map", async () => {
    const app = world(3);
    const home = await bodyOf(app, "/", UA);
    const fleet = await bodyOf(app, "/fleet", UA);
    const l = line(home);
    expect(l).not.toBeNull();
    expect(fleetCount(fleet)).toBe("3");
    expect(words(l)).toStartWith(
      `${fleetCount(fleet)} Starlink planes in the air now, by their schedules.`
    );
    expect(l).toContain('href="/fleet#in-the-air"');
    expect(fleet).toContain('id="in-the-air"');
    // In the header, above the flight form.
    expect(home.indexOf('id="home-in-air"')).toBeLessThan(home.indexOf('id="home-flight-search"'));
  });

  test("one plane reads as one", async () => {
    const l = line(await bodyOf(world(1), "/", UA));
    expect(words(l)).toStartWith("1 Starlink plane in the air now");
  });

  test("with none in the air it says so, with no count", async () => {
    const l = line(await bodyOf(world(0), "/", UA));
    expect(words(l)).toStartWith("No Starlink planes in the air right now, by their schedules.");
    expect(l).not.toContain("status-dot");
  });

  test("a schedule gone quiet gives its date, and no count", async () => {
    const l = line(await bodyOf(world(3, IN_AIR_SCHEDULE_STALE_SEC + 600), "/", UA));
    const text = words(l);
    expect(text).toStartWith("Flight schedules were last refreshed");
    expect(text).toContain("no count of Starlink planes in the air right now");
    expect(text).not.toMatch(/\d+ Starlink planes? in the air/);
  });

  test("another source gone quiet doesn't hide a fresh schedule's count", async () => {
    for (const source of ["united_site", "sheet_scrape"]) {
      const app = world(3, 60, source);
      const l = line(await bodyOf(app, "/", UA));
      expect(words(l)).toStartWith("3 Starlink planes in the air now, by their schedules.");
      expect(fleetCount(await bodyOf(app, "/fleet", UA))).toBe("3");
    }
  });

  test("with no flight data at all there is no line", async () => {
    const db = makeSyntheticDb();
    equipped(db, "N100SY");
    const home = await bodyOf(createApp(db), "/", UA);
    expect(line(home)).toBeNull();
    // Nothing is left where the line would be: the strip closes the header
    // block, which on an airline home ends where the flight form's box begins.
    const header = home.slice(0, home.indexOf('<div class="max-sm:-order-1">')).trimEnd();
    expect(header).toEndWith("</div></div>");
  });

  test("home and /fleet count at the request's second, so they agree a minute on", async () => {
    const t = Math.floor(Date.now() / 1000);
    setSystemTime(t * 1000);
    const app = world(3, 60, undefined, (db) => {
      equipped(db, "N300SY");
      leg(db, "N300SY", "UA5300", t + 20, t + 2 * H, t - 60);
    });
    expect(fleetCount(await bodyOf(app, "/fleet", UA))).toBe("3");
    // 40 s on, inside the fleet memo's minute: one more plane has left since
    // the memo was taken, and both pages count it.
    setSystemTime((t + 40) * 1000);
    const fleet = await bodyOf(app, "/fleet", UA);
    const home = await bodyOf(app, "/", UA);
    expect(fleetCount(fleet)).toBe("4");
    expect(words(line(home))).toStartWith("4 Starlink planes in the air now, by their schedules.");
  });

  test("on /fleet a schedule gone quiet gives its date, and no count or map data", async () => {
    const fleet = await bodyOf(world(3, IN_AIR_SCHEDULE_STALE_SEC + 600), "/fleet", UA);
    expect(fleetCount(fleet)).toBeUndefined();
    const block = fleet.slice(fleet.indexOf('id="in-the-air"'));
    expect(words(block.slice(0, 2000))).toContain("Flight schedules were last refreshed");
    expect(fleet).not.toContain("in-the-air-data");
    expect(fleet).not.toContain("glow-accent js-air");
    // Another source gone quiet leaves /fleet's fresh count alone, as on home.
    expect(fleetCount(await bodyOf(world(3, 60, "united_site"), "/fleet", UA))).toBe("3");
  });

  test("the hub and the other airlines' homepages don't carry it", async () => {
    const app = world(3);
    for (const site of Object.values(SITES)) {
      if (site.scope === "UA") continue;
      expect(line(await bodyOf(app, "/", site.canonicalHost))).toBeNull();
    }
  });
});

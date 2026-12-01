/**
 * The sender's real load of 30 Nov and 1 Dec 2026 (tests/indexnow-replay.ts),
 * replayed through its own code: every edited hub page is told to the engine
 * within a day, and no new tail's announcement goes later than it did under
 * the rule before. No send leaves the process.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { DAILY_URL_CAP } from "../src/scripts/indexnow";
import {
  MAIN_RULE,
  REAL_NEW_PAGES,
  type ReplayResult,
  SCORE_FROM,
  type TailScore,
  WEIGHED,
  hoursLate,
  replay,
} from "./indexnow-replay";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;

let main: ReplayResult;
let now: ReplayResult;
let weighed: ReplayResult[];
let listed: ReplayResult;
let withPages: ReplayResult;
let swept: ReplayResult[];

const AS = SITES.alaska.canonicalHost;
const HOUR_MS = 3600_000;

beforeAll(async () => {
  main = await replay(MAIN_RULE);
  now = await replay();
  weighed = [];
  for (const rule of WEIGHED) weighed.push(await replay(rule));
  listed = await replay({ name: "sitemap lists read, no new page" }, { fixedPages: true });
  withPages = await replay(
    { name: "the three new pages of 30 Nov" },
    { fixedPages: true, newPages: REAL_NEW_PAGES }
  );
  // A new fixed page on United's own site and on the hub at once, at every
  // fourth hour of the scored days: the hours before and between the tails.
  swept = [];
  for (let h = 0; h <= 32; h += 4) {
    const at = SCORE_FROM + h * HOUR_MS;
    swept.push(
      await replay(
        { name: `a new page on both sites at hour ${h}` },
        {
          fixedPages: true,
          newPages: [UA, HUB].map((host) => ({ at, host, path: "/new-page" })),
        }
      )
    );
  }
}, 240_000);

const late = (r: ReplayResult, host: string) =>
  r.edits.filter((e) => e.host === host && hoursLate(e) > 24);
const announced = (r: ReplayResult, t: TailScore) =>
  r.tails.find((o) => o.tail === t.tail && o.host === t.host)?.announcedAt ?? null;
/** The tails whose announcement went later than under main's rule. */
const laterThanMain = (r: ReplayResult) =>
  main.tails.filter((t) => {
    const at = announced(r, t);
    return at === null || at > (t.announcedAt as number);
  });

describe("30 Nov and 1 Dec 2026, replayed", () => {
  test("the replay holds the days' news: four new tails and the hub's edits", () => {
    expect(new Set(main.tails.map((t) => t.tail)).size).toBe(4);
    expect(main.tails.length).toBe(8);
    for (const t of main.tails) expect(t.announcedAt, `${t.tail} ${t.host}`).not.toBeNull();
    expect(new Set(main.edits.filter((e) => e.host === HUB).map((e) => e.path)).size).toBe(28);
  });

  test("main's rule left most of the hub's edited pages untold for more than a day", () => {
    expect(late(main, HUB).length).toBeGreaterThan(20);
  });

  test("every edited hub page is told within 24 hours of its edit", () => {
    expect(late(now, HUB).map((e) => `${e.path} ${hoursLate(e).toFixed(1)} h`)).toEqual([]);
  });

  test("no new tail is announced later than under main's rule, on either site", () => {
    expect(now.tails.length).toBe(main.tails.length);
    expect(laterThanMain(now)).toEqual([]);
  });

  test("no site sends more than the cap in any 24 hours", () => {
    for (const r of [main, now, ...weighed]) {
      for (const [host, peak] of Object.entries(r.peak)) {
        expect(peak, `${r.rule} ${host}`).toBeLessThanOrEqual(DAILY_URL_CAP);
      }
    }
  });

  test("what still falls short: United's own site, where pings fill the day", () => {
    // Its tails already wait for room there under main's rule, so an edit
    // may not take more. Each late page still goes sooner than it did.
    const short = late(now, UA);
    expect(short.length).toBeLessThanOrEqual(late(main, UA).length);
    for (const e of short) {
      const before = main.edits.find(
        (o) => o.host === UA && o.path === e.path && o.editedAt === e.editedAt
      );
      expect(hoursLate(e), e.path).toBeLessThan(hoursLate(before as typeof e));
    }
    expect(now.edits.every((e) => e.sentAt !== null)).toBe(true);
  });

  test("the rules that send more edits each make a tail wait longer than main does", () => {
    for (const r of weighed.slice(0, 2)) {
      expect(laterThanMain(r).length, r.rule).toBeGreaterThan(0);
    }
    // Waiting 12 hours first spares the tails and leaves hub pages late.
    expect(late(weighed[2], HUB).length).toBeGreaterThan(0);
  });

  test("more room always left for tails misses the day; none left tells no page sooner", () => {
    const [, , , floorEight, noFloor] = weighed;
    expect(laterThanMain(floorEight)).toEqual([]);
    expect(late(floorEight, HUB).length).toBeGreaterThan(0);
    expect(laterThanMain(noFloor)).toEqual([]);
    expect(late(noFloor, HUB)).toEqual([]);
  });
});

describe("the same days with the sitemap's fixed pages read", () => {
  test("with no new page every send is the same, to the address and the minute", () => {
    expect(listed.sends.length).toBeGreaterThan(40);
    expect(listed.sends).toEqual(now.sends);
    expect(listed.tails).toEqual(now.tails);
    expect(listed.pages).toEqual([]);
  });

  test("the three pages of 30 Nov that no rule told each go once, at the pass that lists them", () => {
    expect(withPages.pages.length).toBe(3);
    for (const p of withPages.pages) expect(p.sentAt, `${p.host} ${p.path}`).toEqual([p.at]);
    expect(
      withPages.sends
        .filter((s) => s.host === AS && s.at >= SCORE_FROM)
        .map((s) => [...s.paths].sort())
    ).toEqual([["/how-to-check", "/is-starlink-free"]]);
  });

  test("on those days no new tail is announced later than under main's rule, or than without the pages", () => {
    expect(laterThanMain(withPages)).toEqual([]);
    expect(withPages.tails).toEqual(now.tails);
  });

  test("a new page at any of the swept hours makes no tail later than main, and goes once", () => {
    expect(swept.length).toBe(9);
    for (const r of swept) {
      expect(laterThanMain(r), r.rule).toEqual([]);
      for (const p of r.pages) expect(p.sentAt.length, `${r.rule} ${p.host}`).toBe(1);
    }
  });

  test("no site passes the cap with new pages either", () => {
    for (const r of [listed, withPages, ...swept]) {
      for (const [host, peak] of Object.entries(r.peak)) {
        expect(peak, `${r.rule} ${host}`).toBeLessThanOrEqual(DAILY_URL_CAP);
      }
    }
  });
});

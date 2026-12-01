/**
 * The sender's real load of 27 Nov to 1 Dec 2026 (tests/indexnow-replay.ts),
 * replayed through its own code, and days that did not happen with five to
 * eight new tails: every new tail's announcement goes at its first pass
 * while five or fewer came that day, nothing else is sent to a site a tail
 * waits for, and no site passes its cap. Then the two gaps the look at that
 * rule found: a day with a new page and five new tails, and a count that is
 * taken back while pings and edits hold their share. No send leaves the
 * process.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { DAILY_URL_CAP, OWN_SITE_TAIL_RESERVE } from "../src/scripts/indexnow";
import {
  BEFORE_GAPS,
  MAIN_RULE,
  type MadeUpOrder,
  REAL_NEW_PAGES,
  type ReplayResult,
  SCORE_FROM,
  TAKE_BACK_ANYWHERE,
  TAKE_BACK_HOME_DAILY,
  type TailScore,
  WEIGHED,
  gapDay,
  hoursLate,
  loneTakeBack,
  madeUpDay,
  replay,
  replayMadeUp,
  waitOf,
} from "./indexnow-replay";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HOUR_MS = 3600_000;
const ORDERS: MadeUpOrder[] = ["before", "among", "after"];

let main: ReplayResult;
let now: ReplayResult;
let weighed: ReplayResult[];
let listed: ReplayResult;
let withPages: ReplayResult;
let swept: ReplayResult[];
/** Five new tails, the other news before, among and after them. */
let fiveMain: ReplayResult[];
let fiveNow: ReplayResult[];
let eightNow: ReplayResult[];
/** The real days under the rule before the two gaps were closed. */
let realBefore: ReplayResult;
/** gapDay: a new page, then five tails; the same with the first tail's count
 * taken back after 90 minutes; eight tails, the first taken back when the
 * site's day is full. Each before and now. */
let pageThenFive: [ReplayResult, ReplayResult];
let fiveTakenBack: [ReplayResult, ReplayResult];
let eightTakenBack: [ReplayResult, ReplayResult];
/** Eight tails after a new page, no count taken back. */
let eightNoTakeBack: ReplayResult;
/** gapDay(5, 90) under the rule before a take-back's summary pages were kept
 * inside the share. */
let fiveTakenBackAnywhere: ReplayResult;
/** loneTakeBack(90): as the sender does, and with the home page and /fleet
 * held to once in 24 hours. */
let loneNow: ReplayResult;
let loneDaily: ReplayResult;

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
  // eighth hour of the last two days: the hours before and between the tails.
  swept = [];
  for (let h = 0; h <= 32; h += 8) {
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
  fiveMain = [];
  fiveNow = [];
  eightNow = [];
  for (const order of ORDERS) {
    fiveMain.push(await replayMadeUp(madeUpDay(5, order), MAIN_RULE));
    fiveNow.push(await replayMadeUp(madeUpDay(5, order)));
    eightNow.push(await replayMadeUp(madeUpDay(8, order)));
  }
  realBefore = await replay(BEFORE_GAPS, { fixedPages: true, newPages: REAL_NEW_PAGES });
  const both = async (day: ReturnType<typeof gapDay>): Promise<[ReplayResult, ReplayResult]> => [
    await replayMadeUp(day, BEFORE_GAPS),
    await replayMadeUp(day),
  ];
  pageThenFive = await both(gapDay(5));
  fiveTakenBack = await both(gapDay(5, 90));
  eightTakenBack = await both(gapDay(8, 200));
  eightNoTakeBack = await replayMadeUp(gapDay(8));
  fiveTakenBackAnywhere = await replayMadeUp(gapDay(5, 90), TAKE_BACK_ANYWHERE);
  loneNow = await replayMadeUp(loneTakeBack(90));
  loneDaily = await replayMadeUp(loneTakeBack(90), TAKE_BACK_HOME_DAILY);
}, 300_000);

const late = (r: ReplayResult, host: string) =>
  r.edits.filter((e) => e.host === host && hoursLate(e) > 24);
const waited = (r: ReplayResult, host?: string) =>
  r.tails.filter((t) => (!host || t.host === host) && waitOf(t) !== "at once");
const named = (tails: TailScore[]) => tails.map((t) => `${t.tail} ${t.host}`);
const announced = (r: ReplayResult, t: TailScore) =>
  r.tails.find((o) => o.tail === t.tail && o.host === t.host)?.announcedAt ?? null;
/** The tails whose announcement went later than under main's rule. */
const laterThanMain = (r: ReplayResult, before = main) =>
  before.tails.filter((t) => {
    const at = announced(r, t);
    return at === null || at > (t.announcedAt as number);
  });
const underCap = (results: ReplayResult[]) => {
  for (const r of results) {
    for (const [host, peak] of Object.entries(r.peak)) {
      expect(peak, `${r.rule} ${host}`).toBeLessThanOrEqual(DAILY_URL_CAP);
    }
  }
};

describe("27 Nov to 1 Dec 2026, replayed", () => {
  test("the replay holds the days' news: nine new tails, five of them on 1 Dec, and the hub's edits", () => {
    expect(new Set(main.tails.map((t) => t.tail)).size).toBe(9);
    expect(main.tails.length).toBe(18);
    expect(
      new Set(main.tails.filter((t) => t.noticedAt >= SCORE_FROM).map((t) => t.tail)).size
    ).toBe(5);
    for (const t of main.tails) expect(t.announcedAt, `${t.tail} ${t.host}`).not.toBeNull();
    expect(new Set(main.edits.filter((e) => e.host === HUB).map((e) => e.path)).size).toBe(28);
  });

  test("under main's rule three of 1 Dec's announcements waited on United's own site, behind pings and edits", () => {
    expect(named(waited(main))).toEqual([`N14530 ${UA}`, `N17408 ${UA}`, `N27205 ${UA}`]);
    for (const t of waited(main)) {
      expect(waitOf(t)).toBe("behind others");
      // The site's day was nearly all status pings and the day's edits.
      expect(t.othersHeld).toBeGreaterThanOrEqual(37);
      expect(t.tailsHeld).toBe(1);
      expect((t.announcedAt as number) - t.noticedAt).toBeGreaterThan(4 * HOUR_MS);
    }
  });

  test("every new tail's announcement goes at its first pass, on both sites", () => {
    expect(now.tails.length).toBe(18);
    expect(named(waited(now))).toEqual([]);
  });

  test("no new tail is announced later than under main's rule, on either site", () => {
    expect(named(laterThanMain(now))).toEqual([]);
  });

  test("every edited hub page is told within 24 hours of its edit, and to the same minute as under main", () => {
    expect(late(now, HUB).map((e) => `${e.path} ${hoursLate(e).toFixed(1)} h`)).toEqual([]);
    const hubEdits = (r: ReplayResult) => r.edits.filter((e) => e.host === HUB);
    expect(hubEdits(now)).toEqual(hubEdits(main));
  });

  test("what it costs: United's site sends fewer status pings, and no more of its edited pages miss the day", () => {
    expect(now.pings.sentAddresses).toBeLessThan(main.pings.sentAddresses);
    expect(now.pings.sent).toBeGreaterThan(0);
    expect(late(now, UA).length).toBeLessThanOrEqual(late(main, UA).length);
    expect(now.edits.every((e) => e.sentAt !== null)).toBe(true);
    // The pages that missed the day wait a few hours longer than they did.
    expect(Math.max(...now.edits.map(hoursLate))).toBeLessThan(48);
  });

  test("no site sends more than the cap in any 24 hours", () => {
    underCap([main, now, ...weighed]);
  });

  test("holding back for a waiting tail changes nothing on these days", () => {
    expect(weighed[0].sends).toEqual(now.sends);
  });

  test("the hub's twenty on United's site too still leaves a tail of 1 Dec waiting there", () => {
    expect(named(waited(weighed[1]))).toEqual([`N27205 ${UA}`]);
    expect(late(weighed[1], UA)).toEqual([]);
  });

  test("more of the hub kept for tails leaves its edited pages late and tells no tail sooner", () => {
    const lateHub = weighed.slice(2, 5).map((r) => late(r, HUB).length);
    expect(lateHub[0]).toBeGreaterThan(0);
    expect(lateHub[1]).toBeGreaterThan(lateHub[0]);
    expect(lateHub[2]).toBeGreaterThan(lateHub[1]);
    for (const r of weighed.slice(2)) expect(named(waited(r)), r.rule).toEqual([]);
    // Six kept on United's site: more than half its edited pages miss the day.
    expect(late(weighed[5], UA).length).toBeGreaterThan(late(now, UA).length);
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

  test("on those days every tail still goes at its first pass", () => {
    expect(named(waited(withPages))).toEqual([]);
    const when = (r: ReplayResult) => r.tails.map((t) => [t.tail, t.host, t.announcedAt]);
    expect(when(withPages)).toEqual(when(now));
  });

  test("a new page at any of the swept hours makes no tail wait, and goes once", () => {
    expect(swept.length).toBe(5);
    for (const r of swept) {
      expect(named(waited(r)), r.rule).toEqual([]);
      for (const p of r.pages) expect(p.sentAt.length, `${r.rule} ${p.host}`).toBe(1);
    }
  });

  test("no site passes the cap with new pages either", () => {
    underCap([listed, withPages, ...swept]);
  });
});

describe("days that did not happen: new tails with edits, pings and new pages around them", () => {
  test("five new tails: under main's rule some wait hours on United's site, in every order", () => {
    for (const r of fiveMain) {
      expect(waited(r, UA).length, r.rule).toBeGreaterThan(0);
      for (const t of waited(r)) expect(waitOf(t)).toBe("behind others");
    }
  });

  test("five new tails: each goes at its first pass on both sites, in every order", () => {
    for (const r of fiveNow) {
      expect(r.tails.length).toBe(10);
      expect(named(waited(r)), r.rule).toEqual([]);
    }
  });

  test("eight new tails: all go at their first pass on the hub unless the other news came first", () => {
    const [before, among, after] = eightNow;
    expect(named(waited(after, HUB))).toEqual([]);
    // Edits sent before a seventh tail hold what it needs: the hub keeps
    // room for five announcements, not eight.
    for (const r of [before, among]) {
      for (const t of waited(r, HUB)) {
        expect(waitOf(t)).toBe("behind others");
        expect(t.tailsHeld).toBeGreaterThanOrEqual(24);
      }
    }
  });

  test("eight new tails: on United's site the first five go at once, and a later one waits only behind what edits, pings and the day's new page may hold", () => {
    for (const r of eightNow) {
      const ua = r.tails.filter((t) => t.host === UA);
      expect(named(ua.slice(0, 5).filter((t) => waitOf(t) !== "at once")), r.rule).toEqual([]);
      for (const t of waited(r, UA)) {
        // Ten for edits and pings, and one new page that day.
        expect(t.othersHeld, r.rule).toBeLessThanOrEqual(DAILY_URL_CAP - OWN_SITE_TAIL_RESERVE + 1);
        expect(t.tailsHeld + t.othersHeld + t.needed, r.rule).toBeGreaterThan(DAILY_URL_CAP);
      }
    }
  });

  test("no made-up day makes a tail later than main's rule did", () => {
    fiveNow.forEach((r, i) => expect(named(laterThanMain(r, fiveMain[i])), r.rule).toEqual([]));
  });

  test("every tail is announced in the end, and no site passes the cap", () => {
    for (const r of [...fiveMain, ...fiveNow, ...eightNow]) {
      for (const t of r.tails) expect(t.announcedAt, `${r.rule} ${t.tail}`).not.toBeNull();
    }
    underCap([...fiveMain, ...fiveNow, ...eightNow]);
  });
});

describe("the two gaps the look at the room rule found", () => {
  const SUMMARY = ["/", "/fleet", "/newly-equipped", "/feed.xml"];
  const DAY_MS = 24 * HOUR_MS;
  const utcDay = (ms: number) => Math.floor(ms / DAY_MS);
  const sendAt = (r: ReplayResult, host: string, at: number | null) =>
    r.sends.filter((s) => s.host === host && s.at === at).flatMap((s) => s.paths);

  test("on the real days no send changes: the same addresses at the same minutes as before", () => {
    expect(realBefore.sends.length).toBeGreaterThan(40);
    expect(withPages.sends).toEqual(realBefore.sends);
    expect(withPages.tails).toEqual(realBefore.tails);
  });

  test("a new page, then five new tails: before, the fifth waited hours on United's site behind ten edits and the page", () => {
    const [before] = pageThenFive;
    expect(named(waited(before))).toEqual([`N70005 ${UA}`]);
    const fifth = waited(before)[0];
    expect(waitOf(fifth)).toBe("behind others");
    expect([fifth.tailsHeld, fifth.othersHeld, fifth.needed]).toEqual([24, 11, 6]);
    expect((fifth.announcedAt as number) - fifth.noticedAt).toBeGreaterThan(4 * HOUR_MS);
  });

  test("now each of the five goes at its first pass on both sites, the fifth without the one summary page it has no place for", () => {
    const [, now5] = pageThenFive;
    expect(now5.tails.length).toBe(10);
    expect(named(waited(now5))).toEqual([]);
    const fifth = now5.tails.find((t) => t.tail === "N70005" && t.host === UA) as TailScore;
    expect(sendAt(now5, UA, fifth.announcedAt)).toEqual([
      "/",
      "/fleet",
      "/newly-equipped",
      "/fleet/737-900",
      "/fleet/N70005",
    ]);
    // The four before it went whole.
    for (const t of now5.tails.filter((o) => o.host === UA && o.tail !== "N70005")) {
      expect(sendAt(now5, UA, t.announcedAt).length, t.tail).toBe(6);
    }
  });

  test("the new page is told at the pass that lists it, as before, and no edit goes later", () => {
    const [before, now5] = pageThenFive;
    for (const p of now5.pages) expect(p.sentAt, p.host).toEqual([p.at]);
    expect(now5.edits.length).toBe(before.edits.length);
    now5.edits.forEach((e, i) => {
      expect(e.sentAt, e.path).not.toBeNull();
      expect(e.sentAt as number, e.path).toBeLessThanOrEqual(before.edits[i].sentAt as number);
    });
  });

  test("every summary page is still told on every day a new tail is announced, on both sites", () => {
    const runs = [now, withPages, ...fiveNow, ...eightNow, pageThenFive[1], fiveTakenBack[1]];
    for (const r of runs) {
      for (const host of [UA, HUB]) {
        const days = new Set(
          r.tails.filter((t) => t.host === host).map((t) => utcDay(t.announcedAt as number))
        );
        for (const day of days) {
          const told = new Set(
            r.sends.filter((s) => s.host === host && utcDay(s.at) === day).flatMap((s) => s.paths)
          );
          for (const page of SUMMARY)
            expect(told.has(page), `${r.rule} ${host} ${page}`).toBe(true);
        }
      }
    }
  });

  test("a count taken back while edits and the page hold the share: before, its ping was shed for good and the tail's own page never told", () => {
    const [before] = fiveTakenBack;
    const [back] = before.takeBacks;
    expect(back.toldAt["/fleet/N70001"]).toBeNull();
    // The summary pages were named again only by the next tail's announcement.
    const next = before.tails.find((t) => t.tail === "N70004" && t.host === UA) as TailScore;
    for (const page of SUMMARY) expect(back.toldAt[page], page).toBe(next.announcedAt);
  });

  test("now the tail's own page is told at the minute the count is taken back; its summary pages have no place in the spent share and go with the next tail's announcement", () => {
    const [, now5] = fiveTakenBack;
    const [back] = now5.takeBacks;
    expect(back.toldAt["/fleet/N70001"]).toBe(back.at);
    expect(sendAt(now5, UA, back.at)).toEqual(["/fleet/N70001"]);
    const next = now5.tails.find((t) => t.tail === "N70004" && t.host === UA) as TailScore;
    expect(next.announcedAt).toBe(next.noticedAt);
    for (const page of SUMMARY) expect(back.toldAt[page], page).toBe(next.announcedAt);
    expect((next.announcedAt as number) - back.at).toBe(30 * 60_000);
    // Told once: no later send names the tail's page again.
    expect(now5.sends.filter((s) => s.paths.includes("/fleet/N70001")).length).toBe(2);
  });

  test("kept inside the share it takes no tail's place: the fifth tail, which waited while a take-back's summary pages took any free place, goes at its first pass", () => {
    const [, now5] = fiveTakenBack;
    expect(named(waited(pageThenFive[1]))).toEqual([]);
    // Before: all five pages at the minute of the take-back, and the fifth
    // tail then waited for a place to age out.
    const [back] = fiveTakenBackAnywhere.takeBacks;
    expect(sendAt(fiveTakenBackAnywhere, UA, back.at)).toEqual(["/fleet/N70001", ...SUMMARY]);
    expect(named(waited(fiveTakenBackAnywhere))).toEqual([`N70005 ${UA}`]);
    const fifth = waited(fiveTakenBackAnywhere)[0];
    expect((fifth.announcedAt as number) - fifth.noticedAt).toBeGreaterThan(4 * HOUR_MS);
    // Now: the take-back's one place is one the cut announcement makes up.
    expect(named(waited(now5))).toEqual([]);
    for (const t of now5.tails.filter((o) => o.tail !== "N70001")) {
      expect(t.announcedAt, `${t.tail} ${t.host}`).toBe(t.noticedAt);
    }
  });

  test("a take-back is not held to the home page and /fleet once in 24 hours: with no later tail, both go at the take-back, where that rule would keep the engine's copy wrong for most of a day", () => {
    const [back] = loneNow.takeBacks;
    for (const page of ["/fleet/N70001", ...SUMMARY]) expect(back.toldAt[page], page).toBe(back.at);
    // Weighed and not chosen: the count's own ping named both 92 minutes
    // before, so they wait for its day to pass. The other three go at once.
    const [held] = loneDaily.takeBacks;
    for (const page of ["/fleet/N70001", "/newly-equipped", "/feed.xml"]) {
      expect(held.toldAt[page], page).toBe(held.at);
    }
    for (const page of ["/", "/fleet"]) {
      const waitedMs = (held.toldAt[page] as number) - held.at;
      expect(waitedMs, page).toBeGreaterThan(22 * HOUR_MS);
      expect(waitedMs, page).toBeLessThan(23 * HOUR_MS);
    }
    underCap([loneNow, loneDaily]);
  });

  test("taken back when the site's day is full: before, never told; now it waits and is told whole at the first pass with room", () => {
    const [before, now8] = eightTakenBack;
    expect(before.takeBacks[0].toldAt["/fleet/N70001"]).toBeNull();
    const [back] = now8.takeBacks;
    const told = Object.values(back.toldAt) as number[];
    for (const at of told) expect(at).not.toBeNull();
    expect(Math.max(...told) - back.at).toBeLessThan(DAY_MS);
    // It took no place from the tails that waited with it: they went at the
    // same pass, first.
    const laterTails = (r: ReplayResult) =>
      r.tails.filter((t) => t.tail !== "N70001").map((t) => [t.tail, t.host, t.announcedAt]);
    expect(laterTails(now8)).toEqual(laterTails(eightNoTakeBack));
  });

  test("no site passes its cap and every tail still listed is announced in the end", () => {
    const runs = [...pageThenFive, ...fiveTakenBack, ...eightTakenBack, fiveTakenBackAnywhere];
    underCap(runs);
    for (const r of runs) {
      for (const t of r.tails) expect(t.announcedAt, `${r.rule} ${t.tail}`).not.toBeNull();
    }
  });
});

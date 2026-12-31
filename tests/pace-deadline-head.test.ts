/**
 * The pace page's head once a stated count's day is over: its title, its
 * description, its share picture and its cite line state the count this site
 * stored on that day against the airline's own figure, and before the day,
 * or with no row stored for it, keep their everyday strings. Every clock is
 * given, none is read, so these hold whatever day the suite runs.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { ROLLOUT_TIMELINES, type TimelineMilestone } from "../src/airlines/rollout-facts";
import { rolloutTargets } from "../src/airlines/targets";
import { paceShareAnswer, parseSharePicturePath } from "../src/api/share-picture";
import { type AirlineInstallRate, deadlineHead } from "../src/components/install-rate-page";
import { headStatesUntilMs } from "../src/components/target-words";
import { recordDayCounts } from "../src/database/day-counts";
import { createApp } from "../src/server/app";
import { SHARE_CARD_HEIGHT, SHARE_CARD_WIDTH } from "../src/share/card";
import { addFleet, bodyOf, makeFreshDb, req } from "./helpers";
import { at, unitedAt } from "./target-fixture";

const DAY = 86_400_000;
const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
/** Words a verdict would use. The head states a count and a gap, never these. */
const VERDICT = /\b(missed|miss|failed|fail|behind|fell short|on track)\b/i;
const YEAR_END = "More than 880 aircraft equipped";
/** The site's card for a picture address that has none, as served now. */
const HOUR = "public, max-age=3600";

/**
 * United's own count for the end of 2026, recorded as a later session would:
 * a fact in its timeline, dated the day United gave it, naming the target it
 * answers. Made up for the test, and taken out again after `fn`.
 */
async function withUnitedFigure<T>(date: string, fn: () => T | Promise<T>): Promise<T> {
  const milestones = ROLLOUT_TIMELINES.UA?.milestones;
  if (!milestones) throw new Error("no United timeline");
  const fact: TimelineMilestone = {
    date,
    title: "Year-end count (test)",
    fact: "United said it had Starlink on its aircraft at the end of 2026 (test).",
    source: { label: "United", url: "https://example.com/test", published: date },
    figureFor: YEAR_END,
  };
  milestones.push(fact);
  try {
    return await fn();
  } finally {
    milestones.splice(milestones.indexOf(fact), 1);
  }
}

const united = (nowMs: number, after = 2, opts: { stored?: boolean } = {}): AirlineInstallRate => ({
  code: "UA",
  name: "United Airlines",
  shortName: "United",
  accentColor: "#0b5",
  statusLabel: "Rolling out",
  phaseNote: "",
  asOfDate: "",
  noun: "United Airlines aircraft",
  stats: unitedAt(nowMs, after, opts),
});

describe("the head's words, from the page's own reading", () => {
  test("nothing changes while 31 Dec runs, to its last second UTC", () => {
    for (const iso of [
      "2026-12-04T12:00:00Z",
      "2026-12-31T06:00:00Z",
      "2026-12-31T23:30:00Z",
      "2026-12-31T23:59:59Z",
    ]) {
      expect(deadlineHead(united(at(iso))), iso).toBeNull();
    }
  });

  test("from 1 Jan 00:00 UTC, the count stored on the day against United's more than 880", () => {
    for (const iso of ["2027-01-01T00:00:00Z", "2027-01-01T00:30:00Z", "2027-01-15T12:00:00Z"]) {
      const head = deadlineHead(united(at(iso)));
      if (!head) throw new Error(`no head at ${iso}`);
      // The fixture stores 802 on 31 Dec; a read-back from a later list gives 804.
      expect(head.target.target.deadline, iso).toBe("2026-12-31");
      expect(head.titles[0], iso).toBe(
        "United Starlink Count on Dec 31, 2026: 802 vs. More Than 880"
      );
      expect(
        head.titles.some((t) => t.length <= 60),
        iso
      ).toBe(true);
      expect(head.description, iso).toStartWith(
        "Our count stood at 802 on Dec 31, 2026, 78 short of United's more than 880."
      );
      expect(head.cite, iso).toBe(
        "802 United Airlines aircraft with Starlink on Dec 31, 2026 (count stored at the end of that day, UTC), 78 short of United's more than 880"
      );
      for (const words of [...head.titles, head.description, head.cite]) {
        expect(words, iso).not.toMatch(VERDICT);
        expect(words, iso).not.toContain("804");
      }
    }
  });

  test("reached after its day: the head still gives the day's count, and the description when", () => {
    // 10 a day from 1 Jan takes the count past 880 by mid-January.
    const head = deadlineHead(united(at("2027-01-20T12:00:00Z"), 10));
    if (!head) throw new Error("no head");
    expect(head.titles[0]).toContain(": 802 vs.");
    expect(head.description).toMatch(
      /^Our count stood at 802 on Dec 31, 2026, 78 short of United's more than 880, reached (Jan \d{1,2}, 2027|since)\./
    );
  });

  test("it ends 90 days after the day: through 31 Mar 2027, never into April or 2028", () => {
    expect(new Date(headStatesUntilMs("2026-12-31")).toISOString()).toBe(
      "2027-04-01T00:00:00.000Z"
    );
    for (const iso of ["2027-02-15T12:00:00Z", "2027-03-31T23:59:59Z"]) {
      expect(deadlineHead(united(at(iso)))?.titles[0], iso).toContain(": 802 vs.");
    }
    for (const iso of ["2027-04-01T00:00:00Z", "2027-06-30T12:00:00Z", "2028-01-15T12:00:00Z"]) {
      expect(deadlineHead(united(at(iso))), iso).toBeNull();
    }
  });

  test("United's own figure, once recorded, ends it from the fact's date", async () => {
    await withUnitedFigure("2027-01-20", () => {
      // Before the fact's date it is not yet United's word.
      for (const iso of ["2027-01-01T00:05:00Z", "2027-01-19T23:59:59Z"]) {
        expect(deadlineHead(united(at(iso)))?.titles[0], iso).toContain(": 802 vs.");
      }
      for (const iso of ["2027-01-20T00:00:00Z", "2027-02-15T12:00:00Z", "2027-03-15T12:00:00Z"]) {
        expect(deadlineHead(united(at(iso))), iso).toBeNull();
      }
    });
    // Taken out again: the head is back for the rest of the suite.
    expect(deadlineHead(united(at("2027-01-20T12:00:00Z")))).not.toBeNull();
  });

  test("a fact that gives an airline's own figure names one of its stated counts, after its day", () => {
    for (const [code, timeline] of Object.entries(ROLLOUT_TIMELINES)) {
      for (const m of timeline?.milestones ?? []) {
        if (m.figureFor === undefined) continue;
        const target = rolloutTargets(code).find((t) => t.label === m.figureFor);
        expect(target?.countWords, `${code} ${m.date}`).toBeDefined();
        expect(m.date, `${code} ${m.date}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(m.date > (target?.deadline ?? "9999"), `${code} ${m.date}`).toBe(true);
      }
    }
  });

  test("no count stored for the day: the head keeps its everyday strings, no read-back is guessed", () => {
    for (const iso of ["2027-01-01T00:30:00Z", "2027-01-15T12:00:00Z"]) {
      expect(deadlineHead(united(at(iso), 2, { stored: false })), iso).toBeNull();
    }
  });

  test("the picture's words: the day's count, large, neutral, and the page's sentence", () => {
    const a = united(at("2027-01-15T12:00:00Z"));
    const head = deadlineHead(a);
    if (!head) throw new Error("no head");
    const answer = paceShareAnswer(a.shortName, head.target);
    expect(answer).toEqual({
      subject: "Dec 31, 2026",
      context: "United Starlink count",
      figure: "802",
      tone: "neutral",
      caption: "Aircraft with Starlink, count stored at end of day, UTC",
      sentence: "Our count stood at 802 on Dec 31, 2026, 78 short of United's more than 880.",
    });
  });

  test("the picture's address: one spelling, a real day", () => {
    expect(parseSharePicturePath("/share/pace/2026-12-31.png")).toEqual({
      kind: "pace",
      id: "2026-12-31",
      date: null,
    });
    for (const path of [
      "/share/pace/2026-02-30.png",
      "/share/pace/2026-12-31.png/",
      "/share/pace/2026-12-31/x.png",
      "/share/pace/20261231.png",
      "/share/pace/../2026-12-31.png",
    ]) {
      expect(parseSharePicturePath(path), path).toBeNull();
    }
  });
});

/** A listing, on the list and on the roster, as the five-minute job counts it. */
function list(db: Database, tail: string, found: string) {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
     VALUES ('Boeing 737-824', 'StrLnk', '13', 'UA-mainline', ?, ?, 'United Airlines', 'mainline', 'Starlink', 1, 'UA')`
  ).run(found, tail);
  addFleet(db, tail, "confirmed", { aircraftType: "Boeing 737-824", verifiedWifi: "Starlink" });
}

/** 807 United aircraft listed by 31 Dec 2026, over a roster of 1,639. */
function built(): Database {
  const db = makeFreshDb();
  db.query(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:totalAircraftCount', '1639')"
  ).run();
  for (let i = 0; i < 807; i++) {
    const day = new Date(at("2026-03-01T00:00:00Z") + (i % 300) * DAY).toISOString().slice(0, 10);
    list(db, `N${20000 + i}`, day);
  }
  return db;
}

const words = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;|&#39;|\\u0027/g, "'")
    .replace(/&amp;/g, "&");
const tag = (html: string, re: RegExp) => html.match(re)?.[1] ?? null;
const head = (html: string) => ({
  title: tag(html, /<title>([^<]*)<\/title>/),
  description: tag(html, /<meta name="description" content="([^"]*)"/),
  ogTitle: tag(html, /<meta property="og:title" content="([^"]*)"/),
  ogDescription: tag(html, /<meta property="og:description" content="([^"]*)"/),
  ogImage: tag(html, /<meta property="og:image" content="([^"]*)"/),
  twitterImage: tag(html, /<meta name="twitter:image" content="([^"]*)"/),
  cite: tag(html, /<p id="cite-this"[^>]*>(.*?)<\/p>/)?.replace(/<[^>]+>/g, "") ?? null,
});

describe("served, at clocks either side of the year's end", () => {
  afterEach(() => setSystemTime());

  /** The page and its picture at `iso`, with the day's row written at 23:57 UTC. */
  async function servedAt(iso: string, opts: { stored?: boolean; host?: string } = {}) {
    const db = built();
    if (opts.stored !== false) recordDayCounts(db, at("2026-12-31T23:57:00Z"));
    // Listed after the day: in today's count, never in the day's.
    list(db, "N59001", "2027-01-01");
    setSystemTime(new Date(iso));
    // The sheet's stamp, an hour old: the cite line dates itself by it.
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
      new Date(at(iso) - 3_600_000).toISOString()
    );
    const app = createApp(db);
    const page = await bodyOf(app, "/install-rate", opts.host ?? UA);
    const picture = await app.dispatch(req("/static/share/pace/2026-12-31.png", opts.host ?? UA));
    const other = await app.dispatch(req("/static/share/pace/2026-12-30.png", opts.host ?? UA));
    db.close();
    expect(page.status).toBe(200);
    return { page: words(page.text), picture, other };
  }

  test("31 Dec 23:59 UTC, the row stored: the everyday head, and no picture of the day", async () => {
    const { page, picture } = await servedAt("2026-12-31T23:59:00Z");
    const h = head(page);
    expect(h.title).toBe("Will United Hit Its Starlink Target? Install Pace");
    expect(h.ogTitle).toBe("Will United Hit Its Starlink Target?");
    expect(h.description).toBe(
      "United's Starlink installs per month and current pace, against its stated targets, with sources."
    );
    expect(h.ogImage).not.toContain("/share/pace/");
    expect(h.cite).toMatch(/^Cite this: \d[\d,]* of 1,639 United Airlines aircraft \(as of /);
    expect(picture.status).toBe(302);
    expect(picture.headers.get("location")).not.toContain("/share/pace/");
    // The same address has its own picture a minute later: the card is not kept.
    expect(picture.headers.get("cache-control")).toBe("no-store");
  });

  test("weeks before the day: the day's address answers the card, kept nowhere", async () => {
    const { page, picture, other } = await servedAt("2026-12-07T18:00:00Z", { stored: false });
    expect(head(page).ogImage).not.toContain("/share/pace/");
    expect(picture.status).toBe(302);
    expect(picture.headers.get("location")).not.toContain("/share/pace/");
    expect(picture.headers.get("cache-control")).toBe("no-store");
    // A date no stated count names keeps the card's hour.
    expect(other.status).toBe(302);
    expect(other.headers.get("cache-control")).toBe(HOUR);
  });

  for (const iso of [
    "2027-01-01T00:00:00Z",
    "2027-01-01T00:05:00Z",
    "2027-01-01T00:30:00Z",
    "2027-01-15T12:00:00Z",
    "2027-03-31T23:00:00Z",
  ]) {
    test(`${iso}: all four state the 807 stored on 31 Dec, not today's 808`, async () => {
      const { page, picture, other } = await servedAt(iso);
      const h = head(page);
      expect(h.title).toBe("United Starlink Count on Dec 31, 2026: 807 vs. More Than 880");
      expect(h.ogTitle).toBe(h.title);
      expect(h.description).toStartWith(
        "Our count stood at 807 on Dec 31, 2026, 73 short of United's more than 880."
      );
      // Whole, not cut by the 158-character clamp.
      expect(h.description).toEndWith("with sources.");
      expect(h.ogDescription).toBe(h.description);
      expect(h.ogImage).toBe(`https://${UA}/static/share/pace/2026-12-31.png?d=2026-12-31`);
      expect(h.twitterImage).toBe(h.ogImage);
      expect(page).toContain(
        'property="og:image:alt" content="Our count stood at 807 on Dec 31, 2026, 73 short of United'
      );
      expect(h.cite).toBe(
        `Cite this: 807 United Airlines aircraft with Starlink on Dec 31, 2026 (count stored at the end of that day, UTC), 73 short of United's more than 880, ${UA}`
      );
      for (const w of Object.values(h)) expect(w ?? "").not.toMatch(VERDICT);
      // The body already said it; the head now says the same.
      expect(page).toMatch(/stood at 807 (on Dec 31, 2026|that day)/);

      expect(picture.status).toBe(200);
      expect(picture.headers.get("content-type")).toContain("image/png");
      const png = new DataView(await picture.arrayBuffer());
      expect(png.getUint32(16)).toBe(SHARE_CARD_WIDTH);
      expect(png.getUint32(20)).toBe(SHARE_CARD_HEIGHT);
      // A day no stated target names gets the site's card, unread.
      expect(other.status).toBe(302);
      expect(other.headers.get("location")).not.toContain("/share/pace/");
    });
  }

  /** The everyday head of United's pace page, and the day's address back on the card. */
  function everyday(served: Awaited<ReturnType<typeof servedAt>>) {
    const h = head(served.page);
    expect(h.title).toBe("Will United Hit Its Starlink Target? Install Pace");
    expect(h.ogTitle).toBe("Will United Hit Its Starlink Target?");
    expect(h.description).toBe(
      "United's Starlink installs per month and current pace, against its stated targets, with sources."
    );
    expect(h.ogImage).not.toContain("/share/pace/");
    expect(h.cite).toMatch(/^Cite this: \d[\d,]* of 1,639 United Airlines aircraft \(as of /);
    for (const w of Object.values(h)) expect(w ?? "").not.toMatch(VERDICT);
    expect(served.picture.status).toBe(302);
    expect(served.picture.headers.get("location")).not.toContain("/share/pace/");
    expect(served.picture.headers.get("cache-control")).toBe(HOUR);
    // The body keeps the day's count as a dated record.
    expect(served.page).toMatch(/stood at 807 (on Dec 31, 2026|that day)/);
  }

  for (const iso of ["2027-04-01T00:00:00Z", "2027-04-01T00:05:00Z", "2028-01-15T12:00:00Z"]) {
    test(`${iso}, past the backstop: the everyday head again`, async () => {
      everyday(await servedAt(iso));
    });
  }

  test("United's own figure recorded: the everyday head from the fact's date", async () => {
    await withUnitedFigure("2027-01-20", async () => {
      const before = head((await servedAt("2027-01-19T12:00:00Z")).page);
      expect(before.title).toBe("United Starlink Count on Dec 31, 2026: 807 vs. More Than 880");
      everyday(await servedAt("2027-01-20T00:05:00Z"));
      everyday(await servedAt("2027-02-15T12:00:00Z"));
    });
  });

  test("mid-January with no row stored for the day: the everyday head, no picture", async () => {
    const { page, picture } = await servedAt("2027-01-15T12:00:00Z", { stored: false });
    const h = head(page);
    expect(h.title).toBe("Will United Hit Its Starlink Target? Install Pace");
    expect(h.ogImage).not.toContain("/share/pace/");
    expect(h.cite).toMatch(/\(as of /);
    expect(page).toMatch(/we stored no count for (Dec 31, 2026|that day)/);
    expect(picture.status).toBe(302);
  });

  test("the hub's pace page keeps its own head after the day", async () => {
    const { page, picture } = await servedAt("2027-01-15T12:00:00Z", { host: HUB });
    const h = head(page);
    expect(h.title).toBe("Airline Starlink Install Pace vs. Stated Targets");
    expect(h.ogImage).not.toContain("/share/pace/");
    expect(picture.status).toBe(302);
  });
});

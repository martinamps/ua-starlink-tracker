/**
 * No page scrolls sideways on a phone with text at twice its size.
 *
 * On a 320px phone with the root font at 200%, the site bar's name, buttons
 * that could not wrap, a slashed path, a status row and a plain table each
 * pushed the page wider than the screen (47 px on every page, up to 162 px on
 * /live-tv). The fixes sit mostly in layout.tsx's shared pieces, so a sample
 * of pages stands for the rest: each page here held one of those faults.
 * Every disclosure is opened first, since a closed one hides its table.
 *
 * The root font is raised the way a reader's browser setting raises it: rem
 * grows, and so does every container query written in rem.
 *
 * Each page is measured twice: with the site's web fonts, and with them
 * refused. Both are font-display: optional, so a first visit on a slow phone
 * connection keeps the fallback font for the whole page view, and the
 * fallback is wider: at 320px and 200% /fleet's aircraft-type groups fit in
 * Rajdhani and ran 33px past the screen without it.
 *
 * The hub's "All N counts" table is held tighter, at every text size: no cell
 * may be wider than its content box, or reach past the table's frame. A frame
 * that scrolled sideways once hid the end of its sources at normal text on a
 * 320px phone, where main had shown them over the panel's margin; a box
 * compare can't see that, since clipping leaves every box where it was.
 *
 * The pages are drawn from a copy of the snapshot with rows added in the live
 * site's shape (liveShaped, below): the snapshot's lists are shorter, its
 * counts narrower and its names shorter than the live site's, and on it five
 * of the faults that the live site showed at 200% never appeared.
 *
 * No address is opened: every request is answered by createApp(db).dispatch.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { SITES } from "../src/airlines/registry";
import { noteShopExit } from "../src/database/shop-exit";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, snapshotInMemory } from "./helpers";

const host = (scope: string) => {
  const site = Object.values(SITES).find((s) => s.scope === scope);
  if (!site) throw new Error(`no site for ${scope}`);
  return site.canonicalHost;
};
const UA = host("UA");
const HUB = host("ALL");
const AS = host("AS");
const HA = host("HA");
const QR = host("QR");

const cases: Array<readonly [string, string, number]> = [
  [UA, "/", 320],
  [UA, "/fleet", 320],
  [UA, "/fleet/replay", 320],
  [UA, "/fleet/e175", 320],
  [UA, "/routes", 320],
  [UA, "/timeline", 320],
  [UA, "/methodology", 320],
  [UA, "/live-tv", 320],
  [UA, "/chrome", 320],
  [UA, "/mcp", 320],
  [UA, "/install-rate", 320],
  [UA, "/route-planner/DCA/EWR", 320],
  [UA, "/no-such-page", 320],
  // These two overflowed only where the body falls back to a wide sans
  // (DejaVu Sans, on CI's runner), as did / and /chrome by a few px.
  [UA, "/how-to-check", 320],
  [HUB, "/chrome", 320],
  [HUB, "/", 320],
  [HUB, "/timeline", 320],
  [HUB, "/compare/alaska-vs-united", 320],
  [HUB, "/routes/SFO-HNL", 640],
  [HUB, "/airlines", 768],
  [AS, "/", 320],
  [AS, "/methodology", 320],
  [HA, "/", 320],
];

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Rows in the live site's shape, each for a part that ran past a 320px phone
 * at 200% text on the live site (20 Dec) and never did on the snapshot:
 * - 210 E175s listed over the last ten weeks, three a day: about 20 a week
 *   puts a two-digit count over every /fleet install-pace bar, the E175
 *   block's figure reads "2xx/2xx", and each finished month on /timeline
 *   lists dozens ("79 aircraft listed").
 * - Hangar notes for four 737-800s, at stations with long names: /fleet's
 *   "In the hangar" fold and its heading.
 * - Two departures soon from each of four airports with long names, one
 *   timezone each, so at least three rank on their local today whatever the
 *   clock: /routes' airport ranking ("Houston Bush Intercontinental").
 * - The progress sheet's express part with one E175 in the hangar: /fleet
 *   then draws its install pipeline, whose "Latest changes" list (the E175s
 *   above, one not yet verified) put its dates past the screen.
 * - Two 737 MAX 9s on a ferry out of Melbourne's fit line, one counted on
 *   its listing and one no list names yet: /fleet's "Left the fit line" and
 *   "Likely Starlink" folds, whose words squeezed into a column narrower
 *   than one letter, so each row stood thousands of pixels tall.
 */
function liveShaped(db: Database): Database {
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const listing = db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
     VALUES ('ERJ-175', 'StrLnk', '13', ?, ?, 'Skywest dba UAX', 'express', 'Starlink', ?, 'UA')`
  );
  const roster = db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, operated_by, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?, ?, 'spreadsheet', ?, ?, ?, ?, ?, ?, ?, 'UA')`
  );
  const e175s: string[] = [];
  for (let i = 0; i < 210; i++) {
    const tail = `N${600 + i}LT`;
    e175s.push(tail);
    listing.run(isoDay(now - (i % 70) * DAY_MS), tail, nowSec);
    roster.run(
      tail,
      "ERJ-175",
      nowSec,
      nowSec,
      "express",
      "Skywest dba UAX",
      "confirmed",
      "Starlink",
      nowSec
    );
  }
  // One of the newest day's, counted before our checks have settled: the list's
  // longest words for a counted plane.
  for (const sql of [
    "UPDATE starlink_planes SET verified_wifi = NULL, verified_at = NULL WHERE TailNumber = ?",
    "UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL, verified_at = NULL WHERE tail_number = ?",
  ]) {
    db.query(sql).run(e175s[0]);
  }
  const note = db.query(
    `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, due_back, unsure, holds_until, read_at, induction)
     VALUES ('UA', ?, ?, ?, ?, 0, '9999-12-31', ?, 0)`
  );
  ["SAL", "GIG", "BQN", "INT"].forEach((station, i) => {
    const tail = `N${77510 + i}`;
    roster.run(
      tail,
      "Boeing 737-824",
      nowSec,
      nowSec,
      "mainline",
      "United Airlines",
      "negative",
      "Viasat",
      nowSec
    );
    note.run(tail, station, isoDay(now - 3 * DAY_MS), isoDay(now + 10 * DAY_MS), nowSec);
  });
  const flight = db.query(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
     VALUES (?, ?, ?, 'DEN', ?, ?, ?, 'UA')`
  );
  ["IAH", "DCA", "HDN", "BGI"].forEach((origin, i) => {
    for (const k of [0, 1]) {
      const at = nowSec + (5 + 5 * k) * 60;
      flight.run(e175s[2 * i + k], `UA${1400 + 2 * i + k}`, origin, at, at + 3 * 3600, nowSec);
    }
  });
  const progress = db.query(
    `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod, verification_needed, sheet_updated, fetched_at)
     VALUES ('UA', 'express', ?, ?, ?, 1, 0, ?, ?)`
  );
  progress.run("Totals", 461, 361, isoDay(now), nowSec);
  progress.run("E175", 210, 209, isoDay(now), nowSec);
  db.query(
    `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location, sheet_updated, fetched_at)
     VALUES ('UA', 'express', 'E175', 'N850LT', 'in_mod', 'MLB', ?, ?)`
  ).run(isoDay(now), nowSec);
  const ferry = (departsAt: number) => [
    {
      flight_number: "UA3875",
      departure_airport: "KMLB",
      arrival_airport: "KIAH",
      departure_time: departsAt,
    },
  ];
  const maxJet = db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, sheet_listed_at, airline)
     VALUES (?, 'Boeing 737 MAX 9', 'test', 1, 1, 'mainline', 'United Airlines', 'negative', 'Thales', ?, ?, 'UA')`
  );
  const listedAt = nowSec - 30 * 3600;
  maxJet.run("N37601", listedAt - 20 * 86_400, listedAt);
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, verified_at, airline)
     VALUES ('Boeing 737 MAX 9', 'StrLnk', '100', ?, 'N37601', 'United Airlines', 'mainline', 'Thales', ?, 'UA')`
  ).run(isoDay(listedAt * 1000), listedAt - 20 * 86_400);
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider,
       tail_confirmed, airline)
     VALUES ('N37601', 'united', ?, 0, 'Thales', 1, 'UA')`
  ).run(listedAt - 20 * 86_400);
  noteShopExit(db, "N37601", "UA", ferry(nowSec - 20 * 3600), nowSec - 26 * 3600);
  maxJet.run("N37602", nowSec - 20 * 86_400, null);
  noteShopExit(db, "N37602", "UA", ferry(nowSec - 10 * 3600), nowSec - 10 * 3600);
  return db;
}

let browser: Browser;
let db: Database;
let app: ReturnType<typeof createApp>;

/** Opens a page answered by the app, at a width, and hands it to `read`.
 * `fonts: false` refuses the web fonts, as a slow first visit does. */
async function onPage<T>(
  host: string,
  path: string,
  width: number,
  read: (page: Page) => Promise<T>,
  { fonts = true } = {}
): Promise<T> {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    hasTouch: width < 640,
    isMobile: width < 640,
    locale: "en-US",
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  try {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.host !== host) return route.abort();
      if (!fonts && url.pathname.endsWith(".woff2")) return route.abort();
      const res = await app.dispatch(
        new Request(`http://x${url.pathname}${url.search}`, { headers: { Host: host } })
      );
      return route
        .fulfill({
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer()),
        })
        .catch(() => {});
    });
    const page = await context.newPage();
    await page.goto(`http://${host}${path}`, { waitUntil: "load" });
    return await read(page);
  } finally {
    await context.close();
  }
}

/** How far the page scrolls sideways, and what sticks out past the screen. */
function sideways(
  host: string,
  path: string,
  width: number,
  fonts: boolean
): Promise<{ over: number; past: string[] }> {
  return onPage(
    host,
    path,
    width,
    (page) =>
      page.evaluate(async () => {
        document.documentElement.style.fontSize = "200%";
        for (const d of document.querySelectorAll("details")) d.open = true;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const root = document.documentElement;
        const screen = root.clientWidth;
        const past: string[] = [];
        // The phone menu's links, or a row of cards, run on past the screen
        // inside a box that scrolls them; naming them would crowd out what
        // widens the page.
        const inScroller = (el: Element) => {
          for (let up = el.parentElement; up; up = up.parentElement) {
            if (getComputedStyle(up).overflowX !== "visible") return true;
          }
          return false;
        };
        for (const el of document.body.querySelectorAll("*")) {
          const right = el.getBoundingClientRect().right;
          const parent = el.parentElement?.getBoundingClientRect().right ?? 0;
          if (
            right > screen + 0.5 &&
            parent <= screen + 0.5 &&
            !inScroller(el) &&
            past.length < 5
          ) {
            const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
            past.push(`<${el.tagName.toLowerCase()}> "${text}" +${Math.round(right - screen)}px`);
          }
        }
        return { over: root.scrollWidth - screen, past };
      }),
    { fonts }
  );
}

/** Each cell of the hub's counts table, opened, that its text overflows, that
 * reaches past the table's frame, or that sits in a box that clips. */
function countsTableFaults(width: number, textSize: number): Promise<string[]> {
  return onPage(HUB, "/airlines", width, (page) =>
    page.evaluate(async (textSize) => {
      document.documentElement.style.fontSize = `${textSize}%`;
      const table = document.querySelector("[data-count-table] table");
      if (!table?.parentElement) return ["no counts table"];
      (table.closest("details") as HTMLDetailsElement).open = true;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const frame = table.parentElement;
      const edge = frame.getBoundingClientRect().right;
      const faults: string[] = [];
      for (let box: Element | null = frame; box && box !== document.body; box = box.parentElement) {
        if (getComputedStyle(box).overflowX !== "visible" && box.scrollWidth > box.clientWidth) {
          faults.push(
            `<${box.tagName.toLowerCase()}> clips ${box.scrollWidth - box.clientWidth}px`
          );
        }
      }
      for (const cell of table.querySelectorAll("td, th")) {
        // Stacked rows keep their headings for screen readers only, in a 1px box.
        const head = cell.closest("thead");
        if (head && getComputedStyle(head).position === "absolute") continue;
        if (getComputedStyle(cell).display === "none") continue;
        const text = (cell.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
        if (cell.scrollWidth > cell.clientWidth + 1) {
          faults.push(`"${text}" overflows its cell by ${cell.scrollWidth - cell.clientWidth}px`);
        }
        const right = cell.getBoundingClientRect().right;
        if (right > edge + 0.5)
          faults.push(`"${text}" ends ${Math.round(right - edge)}px past the frame`);
      }
      return faults;
    }, textSize)
  );
}

/**
 * Each line of words in an opened fold on the page, at 200% text, that is
 * narrower than three of its letters: a row that keeps its tail and words
 * side by side can squeeze the words into a column one letter wide, which
 * scrolls nothing sideways and so passes the check above. From 640px a row
 * holds more beside its words (a type, a second column). Also says "no
 * folds" when none drew, so the fixture can't quietly stop covering them.
 */
function squeezedFoldWords(host: string, path: string, width: number): Promise<string[]> {
  return onPage(host, path, width, (page) =>
    page.evaluate(async () => {
      document.documentElement.style.fontSize = "200%";
      for (const d of document.querySelectorAll("details")) d.open = true;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const folds = [...document.querySelectorAll("details[data-fold-narrow]")];
      if (folds.length === 0) return ["no folds"];
      const faults: string[] = [];
      for (const fold of folds) {
        const title = (fold.querySelector("summary")?.textContent ?? "").trim().slice(0, 32);
        for (const words of fold.querySelectorAll("li span")) {
          const text = (words.textContent ?? "").trim().replace(/\s+/g, " ");
          const box = words.getBoundingClientRect();
          const letter = Number.parseFloat(getComputedStyle(words).fontSize);
          if (text.length > 6 && words.checkVisibility() && box.width < 3 * letter) {
            faults.push(`${title}: "${text.slice(0, 30)}" ${Math.round(box.width)}px wide`);
          }
        }
      }
      return [...new Set(faults)].slice(0, 5);
    })
  );
}

// 320px at normal text is the case that clipped; the rest are where the
// "Whose figure" column comes and goes, and where the table stacks.
const countsTableCases: Array<readonly [number, number]> = [
  [320, 100],
  [360, 100],
  [414, 100],
  [640, 100],
  [1280, 100],
  [640, 150],
  [768, 175],
  [640, 175],
  [768, 200],
  [320, 200],
];

/** Each of the home page's aircraft filters that ends past its row. The list's
 * panel clips what runs past it, so a cut-off filter never widens the page,
 * and only its own box shows it: at 175% text on a 320px phone, EXPRESS was
 * out of sight. */
function filtersCut(host: string, width: number, textSize: number): Promise<string[]> {
  return onPage(host, "/", width, (page) =>
    page.evaluate(async (textSize) => {
      document.documentElement.style.fontSize = `${textSize}%`;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const filters = [...document.querySelectorAll("button[data-filter]")];
      if (filters.length === 0) return ["no filters"];
      return filters.flatMap((button) => {
        const row = button.parentElement?.getBoundingClientRect();
        const box = button.getBoundingClientRect();
        const text = (button.textContent ?? "").trim().replace(/\s+/g, " ");
        return row && box.right > row.right + 0.5
          ? [`"${text}" ends ${Math.round(box.right - row.right)}px past its row`]
          : [];
      });
    }, textSize)
  );
}

/** Each word of a FAQ question or an aircraft-type label that runs onto two
 * lines. A word may still break at its hyphen ("Wi-Fi"), so each side of one
 * counts as its own word. Keeping these words whole is what the fixes for
 * sideways scroll must not trade away: a question held beside its toggle broke
 * "maximize" in two with the web fonts loaded, and a type label squeezed by its
 * figure drew "E175" a letter a line. */
function wordsBroken(host: string, path: string): Promise<string[]> {
  return onPage(host, path, 320, (page) =>
    page.evaluate(async () => {
      document.documentElement.style.fontSize = "200%";
      for (const d of document.querySelectorAll("details")) d.open = true;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const broken: string[] = [];
      for (const el of document.querySelectorAll("summary h3, .share-bar-grid > :first-child")) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (const word of (node.nodeValue ?? "").matchAll(/[^\s-]+/g)) {
            const range = document.createRange();
            range.setStart(node, word.index);
            range.setEnd(node, word.index + word[0].length);
            const lines = new Set(
              [...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))
            );
            if (lines.size > 1) broken.push(word[0]);
          }
        }
      }
      return broken;
    })
  );
}

// The five home pages' FAQs, and the type bars on two fleet pages.
const wholeWordCases: Array<readonly [string, string]> = [
  [UA, "/"],
  [AS, "/"],
  [HA, "/"],
  [QR, "/"],
  [HUB, "/"],
  [UA, "/fleet"],
  [HUB, "/fleet"],
];

// Three filters on United's site, four on the hub's.
const filterCases: Array<readonly [string, number, number]> = [
  [UA, 320, 100],
  [UA, 320, 125],
  [UA, 320, 150],
  [UA, 320, 175],
  [UA, 320, 200],
  [UA, 390, 200],
  [HUB, 320, 100],
  [HUB, 390, 150],
  [HUB, 390, 200],
];

browserDescribe(import.meta.path, NO_CHROMIUM, "pages at twice the text size", () => {
  beforeAll(async () => {
    db = liveShaped(snapshotInMemory());
    app = createApp(db);
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
  }, 40_000);

  afterAll(async () => {
    await closeBrowser(browser);
    db?.close();
  }, 40_000);

  test.each(
    cases.flatMap(([host, path, width]) =>
      [true, false].map((fonts) => [host, path, width, fonts] as const)
    )
  )(
    "%s%s at %ipx, web fonts %p: nothing scrolls sideways",
    async (host, path, width, fonts) => {
      const { over, past } = await sideways(host, path, width, fonts);
      // What sticks out is in the diff, so a failure says where to look;
      // something past the screen inside a box that scrolls is no fault.
      expect({ over, past: over > 0 ? past : [] }).toEqual({ over: 0, past: [] });
    },
    30_000
  );

  test.each([
    [UA, "/fleet", 320],
    [UA, "/fleet", 640],
    [UA, "/fleet", 768],
    [UA, "/fleet/replay", 320],
  ] as const)(
    "%s%s at %ipx: every fold's words stay wider than three letters",
    async (host, path, width) => {
      expect(await squeezedFoldWords(host, path, width)).toEqual([]);
    },
    30_000
  );

  test.each(filterCases)(
    "%s/ at %ipx, text at %i percent: every aircraft filter shows whole",
    async (host, width, textSize) => {
      expect(await filtersCut(host, width, textSize)).toEqual([]);
    },
    30_000
  );

  test.each(wholeWordCases)(
    "%s%s at 320px, web fonts loaded: no question or type label breaks inside a word",
    async (host, path) => {
      expect(await wordsBroken(host, path)).toEqual([]);
    },
    30_000
  );

  test.each(countsTableCases)(
    "hub /airlines counts table at %ipx, text at %i percent: every cell shows whole",
    async (width, textSize) => {
      expect(await countsTableFaults(width, textSize)).toEqual([]);
    },
    30_000
  );
});

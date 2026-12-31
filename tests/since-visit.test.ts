/**
 * The "since your last visit" line: the day counts the server puts on the
 * homepage and /fleet (database/install-days.ts), the browser's comparison
 * (client/since-visit.ts), and that the counts are exactly the rows
 * /newly-equipped lists, on every host that serves it.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  SINCE_KEY,
  type SinceState,
  VISIT_GAP_MS,
  newSince,
  parseDays,
  readState,
  sinceWords,
  visit,
} from "../src/client/since-visit";
import { type InstallDayCount, installDaysOnPage } from "../src/database/install-days";
import { createApp } from "../src/server/app";
import { bodyOf, elementAttrs, makeFreshDb } from "./helpers";

const row = (airline: string, day: string, n: number): InstallDayCount => ({ airline, day, n });

describe("installDaysOnPage", () => {
  const today = "2026-12-16";

  test("every day the page shows whole is counted, back to the window", () => {
    const got = installDaysOnPage(
      [row("UA", "2026-12-16", 2), row("UA", "2026-12-14", 3), row("UA", "2026-09-01", 1)],
      { limit: 250, today, windowDays: 60 }
    );
    expect(got).toEqual({
      today,
      from: "2026-10-18",
      days: [
        ["2026-12-16", 2],
        ["2026-12-14", 3],
      ],
    });
  });

  test("a day the row limit cuts through starts the count the day after it", () => {
    const got = installDaysOnPage(
      [row("UA", "2026-12-15", 4), row("UA", "2026-12-12", 4), row("UA", "2026-12-10", 4)],
      { limit: 6, today }
    );
    expect(got?.from).toBe("2026-12-13");
    expect(got?.days).toEqual([["2026-12-15", 4]]);
  });

  test("a per-airline cap cuts that airline's days for every airline", () => {
    const got = installDaysOnPage(
      [
        row("UA", "2026-12-15", 2),
        row("UA", "2026-12-14", 2),
        row("AS", "2026-12-14", 1),
        row("AS", "2026-12-01", 1),
      ],
      { limit: 250, perAirlineCap: 3, today }
    );
    expect(got?.from).toBe("2026-12-15");
    expect(got?.days).toEqual([["2026-12-15", 2]]);
  });

  test("keys that name no day take rows but are never counted, nor days after today", () => {
    const got = installDaysOnPage(
      [row("UA", "unknown", 1), row("UA", "2099-01-01", 1), row("UA", "2026-12-15", 2)],
      { limit: 250, today }
    );
    expect(got?.days).toEqual([["2026-12-15", 2]]);
    expect(
      installDaysOnPage([row("UA", "unknown", 5), row("UA", "2026-12-15", 1)], { limit: 3, today })
    ).toBeNull();
  });

  test("no line when not even today is whole", () => {
    expect(installDaysOnPage([row("UA", today, 9)], { limit: 5, today })).toBeNull();
  });
});

describe("the browser's comparison", () => {
  const days = parseDays("2026-12-16:2 2026-12-14:3 2026-12-10:1 junk 2026-13:4 2026-12-09:0");
  const t0 = Date.parse("2026-12-14T09:00:00Z");

  test("parseDays keeps well-formed pairs only", () => {
    expect([...days.entries()]).toEqual([
      ["2026-12-16", 2],
      ["2026-12-14", 3],
      ["2026-12-10", 1],
    ]);
  });

  test("a first visit has nothing to compare with", () => {
    const { next, compare } = visit(null, t0, "2026-12-14", days);
    expect(compare).toBeNull();
    expect(next.prev).toBeUndefined();
    expect(next.cur).toEqual({ day: "2026-12-14", n: 3, at: t0 });
  });

  test("a later visit compares with the one before; views within the gap stay one visit", () => {
    const first = visit(null, t0, "2026-12-14", parseDays("2026-12-14:1")).next;
    const back = t0 + 2 * 86_400_000;
    const second = visit(first, back, "2026-12-16", days);
    expect(second.compare).toEqual(first.cur);
    // The homepage, then /fleet ten minutes on: still this visit, same comparison.
    const third = visit(second.next, back + 10 * 60_000, "2026-12-16", days);
    expect(third.compare).toEqual(first.cur);
    // After the gap, this visit is the one to compare with.
    const fourth = visit(third.next, back + 10 * 60_000 + VISIT_GAP_MS, "2026-12-16", days);
    expect(fourth.compare?.at).toBe(back + 10 * 60_000);
  });

  test("a cached older page never moves the mark back", () => {
    const state: SinceState = { cur: { day: "2026-12-16", n: 2, at: t0 }, last: t0 };
    const { next } = visit(state, t0 + 60_000, "2026-12-15", days);
    expect(next.cur.day).toBe("2026-12-16");
    expect(next.cur.n).toBe(2);
  });

  test("new since a visit: later days whole, and what its own day gained", () => {
    expect(newSince({ day: "2026-12-14", n: 1, at: t0 }, days, "2026-11-01")).toBe(2 + 2);
    expect(newSince({ day: "2026-12-16", n: 2, at: t0 }, days, "2026-11-01")).toBe(0);
    // A day that lost a row never makes the count negative.
    expect(newSince({ day: "2026-12-16", n: 5, at: t0 }, days, "2026-11-01")).toBe(0);
    // Older than the counts reach: no number rather than a short one.
    expect(newSince({ day: "2026-10-01", n: 0, at: t0 }, days, "2026-11-01")).toBeNull();
  });

  test("stored state that isn't ours reads as a first visit", () => {
    expect(readState(null)).toBeNull();
    expect(readState("{")).toBeNull();
    expect(readState(JSON.stringify({ cur: { day: "x", n: 1, at: 1 }, last: 1 }))).toBeNull();
    const ok = { cur: { day: "2026-12-14", n: 1, at: 1 }, last: 1, prev: { day: "bad" } };
    expect(readState(JSON.stringify(ok))).toEqual({ cur: ok.cur, last: 1 });
  });

  test("the words: one plane or several, a date or earlier today", () => {
    const now = Date.parse("2026-12-16T18:00:00Z");
    const one = sinceWords(1, Date.parse("2026-12-12T18:00:00Z"), now, "America/Chicago");
    expect(one.count).toMatch(/^1 more plane got Starlink$/);
    expect(one.when).toMatch(/^ since your last visit on [A-Z][a-z]{2}\s\d{1,2}\.$/);
    const same = sinceWords(3, now - 3 * 3_600_000, now, "America/Chicago");
    expect(same.count).toMatch(/^\d+ more planes got Starlink$/);
    expect(same.when).toBe(" since your last visit earlier today.");
  });

  test("the storage key is versioned", () => {
    expect(SINCE_KEY).toMatch(/_v\d+$/);
  });
});

/** "Dec 14, 2026" → "2026-12-14". */
function isoOf(printed: string): string {
  return new Date(Date.parse(`${printed} 12:00 UTC`)).toISOString().slice(0, 10);
}

/** The log's rows per "Found" day, as the page prints them. */
function pageDays(html: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of html.matchAll(/>Found (?:<!-- -->)?([A-Z][a-z]{2} \d{1,2}, \d{4})</g)) {
    const day = isoOf(m[1]);
    out.set(day, (out.get(day) ?? 0) + 1);
  }
  return out;
}

describe("the line's counts are /newly-equipped's rows", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    db = makeFreshDb();
    const insert = db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy,
         fleet, verified_wifi, verified_at, airline)
       VALUES ('Boeing 737 MAX 9', 'StrLnk', '100', date('now', ?), ?, ?, 'mainline', 'Starlink', 1, ?)`
    );
    // More United rows than the log's page holds, so its limit cuts a day.
    for (let i = 0; i < 300; i++) {
      insert.run(`-${Math.floor(i / 7)} day`, `N${String(10000 + i)}`, "United Airlines", "UA");
    }
    for (let i = 0; i < 12; i++) {
      insert.run(`-${i * 3} day`, `N${String(600 + i)}AS`, "Alaska Airlines", "AS");
    }
    app = createApp(db);
  });

  afterAll(() => db.close());

  for (const key of ["united", "airline", "alaska"] as const) {
    const host = SITES[key].canonicalHost;

    test(`${key}: the homepage and /fleet carry the line exactly where the log is served`, async () => {
      const log = await bodyOf(app, "/newly-equipped", host);
      for (const path of ["/", "/fleet"]) {
        const page = await bodyOf(app, path, host);
        expect(page.status).toBe(200);
        const has = page.text.includes('id="since-visit"');
        expect(has).toBe(log.status === 200);
        if (!has) continue;
        const attrs = elementAttrs(page.text, "since-visit");
        expect(attrs).toHaveProperty("hidden");
        expect(attrs["data-today"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(attrs["data-from"] <= attrs["data-today"]).toBe(true);
        expect(page.text).toMatch(/id="since-visit"[^>]*>.*?href="\/newly-equipped#since"/s);

        const counted = parseDays(attrs["data-found"]);
        const listed = pageDays(log.text);
        for (const [day, n] of listed) {
          if (day >= attrs["data-from"] && day <= attrs["data-today"]) {
            expect([day, counted.get(day) ?? 0]).toEqual([day, n]);
          }
        }
        for (const [day, n] of counted) expect([day, listed.get(day) ?? 0]).toEqual([day, n]);
      }
    });
  }

  test("the homepage's line adds no cookie", async () => {
    const r = await app.dispatch(
      new Request("http://x/", { headers: { Host: SITES.united.canonicalHost } })
    );
    expect(r.headers.get("set-cookie")).toBeNull();
  });
});

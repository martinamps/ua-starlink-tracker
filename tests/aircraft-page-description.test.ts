/**
 * A /fleet/{slug} page's meta description opens with the day of its count, as
 * the page itself prints it. A search snippet is read before the click, so it
 * may never name a fresher day than the page it leads to:
 *
 * - a count we made ourselves carries the page's "As of" day, the day the
 *   count is from (tests/count-date.test.ts);
 * - a count the airline published carries the airline's own date, which the
 *   page prints beside it ("updated Dec 1, 2026");
 * - a page that prints no day promises none.
 *
 * The day costs a long answer its last words. A caveat on the count and the
 * install news then take a short form before they are left off, and the
 * invitation never stands in their place.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { aircraftPagesFor, officialCountFor } from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { lowerFirst, shortDate } from "../src/components/ui/format";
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

/**
 * Whether the sentence that names the type can follow `day` whole, within the
 * limit, with every sentence before it. A dated description needs it to, and
 * an undated one on a page that prints a day must be a page where it cannot.
 * `undated` is the answer as the JSON-LD or the share card carries it; where
 * only the clamped card is there, a name past the clamp is past the limit too.
 */
function namedBehind(day: string, undated: string, typeName: string): boolean {
  let text = "";
  for (const sentence of `As of ${day}, ${lowerFirst(undated)}`.split(
    /(?<=[.!?])\s+(?=[A-Z0-9])/
  )) {
    text = text ? `${text} ${sentence}` : sentence;
    if (sentence.includes(typeName)) return text.length <= DESCRIPTION_MAX;
  }
  return false;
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
 * united.com last answered at `goodAt`, and the sheet was last read then and
 * named the two that day, or on `listedOn` where no check has answered. */
function united(goodAt: number | null, listed = true, listedOn = "2026-01-01"): Database {
  const db = makeSyntheticDb();
  for (const tail of ["N101SY", "N102SY"]) {
    addFleet(db, tail, "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
    if (listed) addPlane(db, tail, "Starlink", { aircraft: "ERJ-175" });
  }
  db.query("UPDATE starlink_planes SET DateFound = ?").run(
    goodAt === null ? listedOn : new Date(goodAt * 1000).toISOString().slice(0, 10)
  );
  addFleet(db, "N103SY", "negative", { aircraftType: "ERJ-175", verifiedWifi: "Viasat" });
  addFleet(db, "N104SY", "negative", { aircraftType: "E175SC", verifiedWifi: "Viasat" });
  addFleet(db, "N105SY", "negative", { aircraftType: "E175SC", verifiedWifi: "None" });
  if (goodAt !== null) {
    logRow(db, "UA", "N101SY", goodAt);
    recordSourceSuccess(db, "united_site", "UA", goodAt * 1000);
    setMeta(db, "lastUpdated", new Date(goodAt * 1000).toISOString(), "UA");
  }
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
          const undated = page.structured ?? page.social;
          if (page.opening === null) {
            // Undated only where the page prints no day for its count, or
            // where the sentence that names the type cannot follow the day.
            // A page left undated with room for that sentence is a fault.
            const days = [page.day, page.airlineDay].filter((d) => d !== null);
            if (page.day !== null) {
              // Undated, it is the share card's text.
              expect(page.description).toBe(page.social);
              expect(
                days.map((d) => namedBehind(d, undated, def.short)),
                `${def.slug}: undated, though "${undated}" can follow its day`
              ).toContain(false);
            }
            continue;
          }
          dated++;
          expect([page.day, page.airlineDay]).toContain(page.opening);
          expect(page.description).toContain(def.short);
          expect(namedBehind(page.opening, undated, def.short), def.slug).toBe(true);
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

describe("a count we made carries the page's own day", () => {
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

  test("with one source quiet, both take the day of the last read of the other", async () => {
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
    expect(page.day).toBe(shortDate(NOW - 3600));
    expect(page.day).not.toBe(shortDate(quietFrom / 1000));
    expect(page.opening).toBe(page.day);
    db.close();
  });

  test("with no answered check, both take the stored last-updated day", async () => {
    const db = united(null, true, "2026-10-20");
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
    setMeta(db, "lastUpdated", new Date(checkedAt * 1000).toISOString(), "AS");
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
  /** The sheet's "Updated" cell as it types it: month/day, no year. */
  const stampOf = (sec: number) => {
    const d = new Date(sec * 1000);
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()} 1am`;
  };
  const sheet = (
    db: Database,
    complete = 2,
    inMod = 11,
    awaiting = 12,
    fetchedAt = NOW - 3600,
    stamp: string | null = stampOf(fetchedAt)
  ) =>
    db
      .query(
        `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
           verification_needed, sheet_updated, fetched_at)
         VALUES ('UA', 'express', 'E175', 5, ?, ?, ?, ?, ?)`
      )
      .run(complete, inMod, awaiting, stamp, fetchedAt);
  /** The day `sheet` stamps its tab with by default, as a page prints it. */
  const stampDay = (fetchedAt = NOW - 3600) => shortDate(new Date(fetchedAt * 1000).toISOString());
  const INVITATION = / See every tail and where they fly\.$/;
  /** Every tail checked, none with Starlink: "Not yet". */
  const noneYet = () => {
    const db = makeSyntheticDb();
    for (const tail of ["N101SY", "N102SY", "N103SY", "N104SY", "N105SY"]) {
      addFleet(db, tail, "negative", { aircraftType: "ERJ-175", verifiedWifi: "Viasat" });
    }
    logRow(db, "UA", "N101SY", NOW - 3600, { provider: "Viasat" });
    setMeta(db, "lastUpdated", new Date((NOW - 3600) * 1000).toISOString(), "UA");
    return db;
  };

  test("ends on a whole sentence, not on a cut invitation", async () => {
    const db = united(NOW - 3600);
    sheet(db);
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.opening).toBe(page.day);
    // The sheet is stamped on the page's own day, which the snippet opens with.
    expect(page.description).toEndWith(
      "11 more being installed and 12 awaiting verification per the United fleet progress sheet."
    );
    expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    expect(page.description).toMatch(/\.$/);
    expect(page.description).not.toContain("…");
    // The share card and the JSON-LD are the text as it was, undated.
    expect(page.social).toMatch(/^2 of United's 5 E175s have Starlink/);
    expect(page.structured).toMatch(/^2 of United's 5 E175s have Starlink/);
    db.close();
  });

  test("keeps a short caveat, leaves the install clause off whole, and stays dated", async () => {
    // Two verified, one more only listed, and a busy install sheet: the count
    // includes a tail we have not verified, and the long sentence that says
    // so cannot follow a day. Its short form can; the sheet's clause cannot
    // in any form, and the invitation does not take its place.
    const db = united(NOW - 3600);
    addFleet(db, "N106SY", "unknown", { aircraftType: "ERJ-175", verifiedWifi: null });
    addPlane(db, "N106SY", null, { aircraft: "ERJ-175" });
    sheet(db);
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.day).not.toBeNull();
    expect(page.opening).toBe(page.day);
    expect(page.description).toBe(
      `As of ${page.day}, 3 of United's 6 E175s have Starlink (50%). 2 of them are verified against united.com. One more is listed, not yet verified.`
    );
    expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    // Everywhere else the answer is whole, in its long wording, and undated.
    const long = `3 of United's 6 E175s have Starlink (50%). 2 of them are verified against united.com. One is listed by the fleet sheet, not yet verified on united.com. 11 more being installed and 12 awaiting verification per the United fleet progress sheet (updated ${stampDay()}).`;
    expect(page.structured).toBe(`${long} See every tail and where they fly.`);
    expect(page.social).not.toMatch(/^As of /);
    expect(long.startsWith(page.social.replace(/…$/, ""))).toBe(true);
    db.close();
  });

  test('names the install sheet in a label where "per the progress sheet" does not fit', async () => {
    // A count, a tail not checked yet, and two figures from the sheet. "Per
    // the progress sheet" puts the clause a character or two past the limit
    // on every day of the year; the label fits on every one, and the figures
    // stay the sheet's, not ours. (Where the label does not fit either, the
    // clause stands bare: tests/aircraft-pages.test.ts, the 737 MAX 9's line.)
    const db = united(NOW - 3600);
    addFleet(db, "N106SY", "unknown", { aircraftType: "ERJ-175", verifiedWifi: null });
    sheet(db);
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.opening).toBe(page.day);
    expect(page.description).toBe(
      `As of ${page.day}, 2 of United's 6 E175s have Starlink (33%). 1 tail not checked yet. Progress sheet: 11 more being installed, 12 awaiting verification.`
    );
    expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    const perTheSheet = page.description.replace(
      /Progress sheet: (.*), (.*)\.$/,
      "$1 and $2 per the progress sheet."
    );
    expect(perTheSheet).toEndWith("awaiting verification per the progress sheet.");
    expect(perTheSheet.length).toBeGreaterThan(DESCRIPTION_MAX);
    expect(page.structured).toBe(
      `2 of United's 6 E175s have Starlink (33%). 1 tail not checked yet. 11 more being installed and 12 awaiting verification per the United fleet progress sheet (updated ${stampDay()}). See every tail and where they fly.`
    );
    db.close();
  });

  test("dates the sheet's figures behind a count by the tab's own stamp", async () => {
    // 19 Dec 2026: the 787's snippet opened "As of Dec 19, 2026" and gave the
    // widebody tab's "2 more being installed", stamped "12/10 1am". The
    // figures now carry the tab's day wherever they follow another one.
    const stampedAt = NOW - 9 * DAY;
    const updated = stampDay(stampedAt);
    const db = united(NOW - 3600);
    sheet(db, 2, 2, 0, NOW - 3600, stampOf(stampedAt));
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.opening).toBe(page.day);
    expect(page.day).not.toBe(updated);
    expect(page.description).toBe(
      `As of ${page.day}, 2 of United's 5 E175s have Starlink (40%). 2 more being installed per the United fleet progress sheet (updated ${updated}).`
    );
    expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    expect(page.structured).toBe(
      `2 of United's 5 E175s have Starlink (40%). 2 more being installed per the United fleet progress sheet (updated ${updated}). See every tail and where they fly.`
    );
    // With more to say, a shorter form keeps the day, never the snippet's alone.
    const busy = united(NOW - 3600);
    addFleet(busy, "N106SY", "unknown", { aircraftType: "ERJ-175", verifiedWifi: null });
    sheet(busy, 2, 3, 4, NOW - 3600, stampOf(stampedAt));
    const cut = await draw(createApp(busy), UNITED, "e175");
    expect(cut.opening).toBe(cut.day);
    expect(cut.description).toContain(`as of ${updated}`);
    expect(cut.description).not.toMatch(/awaiting verification( per the progress sheet)?\.$/);
    expect(cut.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    db.close();
    busy.close();
  });

  test("keeps the install news in a short form, by the sheet's word, before the invitation", async () => {
    // Every tail checked, none with Starlink, one in the hangar: "Not yet",
    // and the install is the news the page's title promises.
    const db = noneYet();
    sheet(db, 0, 1, 0);
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.opening).toBe(page.day);
    expect(page.description).toBe(
      `As of ${page.day}, not yet: 0 of 5. None of United's 5 E175s has Starlink yet (each checked on united.com). One is being installed per the progress sheet.`
    );
    expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    expect(page.description).not.toMatch(INVITATION);
    expect(page.structured).toMatch(
      /\(each checked on united\.com\)\. The first install is under way per the United fleet progress sheet \(updated [^)]+\)\. See every tail and where they fly\.$/
    );
    db.close();
  });

  test("the share card shortens the install news rather than drop it", async () => {
    // United's 757 on 19 Dec 2026: 61 tails checked, none with Starlink, and
    // the first install on the narrowbody tab stamped Dec 18. Its long
    // description runs past the limit, so the card takes the news's short
    // form, which names the tab's day, as a card with no day of its own must.
    const stampedAt = NOW - 86400;
    const updated = stampDay(stampedAt);
    const db = makeSyntheticDb();
    for (let i = 0; i < 61; i++) {
      const tail = `N${500 + i}UA`;
      addFleet(db, tail, "negative", { aircraftType: "Boeing 757-224", verifiedWifi: "Viasat" });
    }
    logRow(db, "UA", "N500UA", NOW - 3600, { provider: "Viasat" });
    db.query(
      `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
         verification_needed, sheet_updated, fetched_at)
       VALUES ('UA', 'narrowbody', '752', 61, 0, 1, 0, ?, ?)`
    ).run(stampOf(stampedAt), NOW - 3600);
    const page = await draw(createApp(db), UNITED, "757");
    expect(page.status).toBe(200);
    expect(page.structured).toContain(
      `The first install is under way per the United fleet progress sheet (updated ${updated}).`
    );
    expect(page.structured.length).toBeGreaterThan(DESCRIPTION_MAX);
    expect(page.social).toBe(
      `Not yet: 0 of 61. None of the 61 United 757s has Starlink yet (each checked on united.com). One was being installed as of ${updated} per the progress sheet.`
    );
    expect(page.social.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    db.close();
  });

  test("dates the install news by its sheet's own stamp, not the day we fetched it", async () => {
    // A tab can sit unstamped for days while we fetch it hourly (the widebody
    // tab read "12/10 1am" on 19 Dec 2026). The long sentence and the short
    // one behind the page's day both carry the stamp's day.
    const stampedAt = NOW - 9 * 86400;
    const updated = shortDate(new Date(stampedAt * 1000).toISOString());
    const db = noneYet();
    sheet(db, 0, 1, 0, NOW - 3600, stampOf(stampedAt));
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.opening).toBe(page.day);
    expect(page.day).not.toBe(updated);
    expect(page.structured).toContain(`progress sheet (updated ${updated}).`);
    expect(page.structured).not.toContain("fetched");
    expect(page.description).toBe(
      `As of ${page.day}, not yet: 0 of 5. None of United's 5 E175s has Starlink yet (each checked on united.com). One was being installed as of ${updated}.`
    );
    db.close();
  });

  test("dates the install news by its sheet's fetch when its stamp doesn't read", async () => {
    // The sheet is kept for two weeks after its last fetch, and the page's
    // day moves on without it. With no stamp to go by, the long sentence says
    // when the sheet was read; a short one behind the page's day says so too.
    const fetchedAt = NOW - 3 * 86400;
    const fetched = shortDate(new Date(fetchedAt * 1000).toISOString());
    const db = noneYet();
    sheet(db, 0, 1, 0, fetchedAt, "see tab");
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.opening).toBe(page.day);
    expect(page.day).not.toBe(fetched);
    expect(page.structured).toContain(`progress sheet (fetched ${fetched}).`);
    expect(page.description).toBe(
      `As of ${page.day}, not yet: 0 of 5. None of United's 5 E175s has Starlink yet (each checked on united.com). One was being installed as of ${fetched}.`
    );
    expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    db.close();
  });

  test("stays undated when the one sentence that names the type cannot follow a day", async () => {
    // No tail verified, installs finished on the sheet: "Not verified yet."
    // and one long sentence, which already carries the sheet's own date.
    // Its tab stamped a week before the page's day, so the day stays in it.
    const db = united(NOW - 3600, false);
    sheet(db, 2, 11, 12, NOW - 3600, stampOf(NOW - 7 * DAY));
    const page = await draw(createApp(db), UNITED, "e175");
    expect(page.status).toBe(200);
    expect(page.day).not.toBeNull();
    expect(page.opening).toBeNull();
    expect(page.description).toMatch(/^Not verified yet\. /);
    expect(page.description).toBe(page.social);
    // The seeded page is of that kind: behind its day, the sentence that
    // names the type runs past the limit. Were it not, the page above would
    // have to be dated.
    const undated = page.structured ?? page.social;
    expect(undated).toContain("E175");
    expect(namedBehind(page.day as string, undated, "E175")).toBe(false);
    db.close();
  });
});

describe("a count the airline published, with none we can name", () => {
  // The hand-kept count is typed in the facts file. Once Alaska reports the
  // whole type connected the answer is "every one", with no such sentence,
  // and there is nothing here to draw.
  const figure = officialCountFor("AS", "737-max-9");
  test.skipIf(!figure || figure.all)("says so whole, behind the airline's date", async () => {
    // Alaska's count for a type we list in full and can name none of. The
    // sentence that said so ran past the limit on the live page of
    // 4 Dec 2026 and was left off.
    if (!figure) throw new Error("no hand-kept Alaska 737 MAX 9 count to test against");
    // The longest list a hand-kept count is likely to meet.
    const total = 180;
    expect(figure.count).toBeLessThan(total);
    const db = makeSyntheticDb();
    for (let i = 0; i < total; i++) {
      addFleet(db, `N9${String(i).padStart(2, "0")}AK`, "unknown", {
        airline: "AS",
        aircraftType: "Boeing 737 MAX 9",
        verifiedWifi: null,
      });
    }
    const page = await draw(createApp(db), ALASKA, "737-max-9");
    expect(page.status).toBe(200);
    expect(page.airlineDay).toBe(formatFactDate(figure.asOf));
    expect(page.opening).toBe(page.airlineDay);
    const long = (page.structured as string).replace(/ See every tail and where they fly\.$/, "");
    expect(long).toContain(`${figure.count} of ${figure.total} Boeing 737 MAX 9s connected.`);
    // How many we list, beside the airline's own total, is what a description
    // has no room for.
    const whole = long.replace(` We list ${total} Boeing 737 MAX 9s.`, "");
    expect(whole).not.toBe(long);
    expect(whole).toEndWith(" We can name none of them.");
    expect(page.description).toBe(`As of ${page.opening}, ${whole}`);
    expect(page.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    db.close();
  });
});

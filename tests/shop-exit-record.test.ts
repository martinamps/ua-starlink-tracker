/**
 * The fit lines' record (SHOP_EXIT_LINES, SHOP_EXIT_RECORD), held to the
 * planes it counts, one by one, and the words the pages put around it.
 *
 * Fixed history, not a snapshot: every listed United tail our flight data saw
 * leave one of these lines on a ferry number from 8 Nov to 25 Dec 2026 while
 * united.com still named the old provider. A plane the site already showed
 * with Starlink at its exit says nothing of the rule and is left out (N17428,
 * N77584, N17301, N17309, N76533, N27205, N14228). Times are UTC, and are our
 * own flight lookups and reads: when a lookup first showed the ferry, the last
 * read of the old provider before any Starlink read, the first Starlink read.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { LikelyShopExitNote } from "../src/components/shop-exit-timeline";
import { shopExitRecordTotal, shopExitRecordsPhrase } from "../src/database/shop-exit";
import {
  OPEN_SHOP_EXIT_LINES,
  SHOP_EXIT_LINES,
  SHOP_EXIT_RECORD,
} from "../src/database/sql/equipped";
import { createApp } from "../src/server/app";
import { makeFreshDb, readableText, req } from "./helpers";

type Exit = [line: string, tail: string, seen: string, lastOld: string, starlink: string | null];
const EXITS: Exit[] = [
  ["MLB B737-MAX9", "N77571", "2026-11-10 06:15", "2026-11-10 06:15", "2026-11-17 07:46"],
  ["MLB B737-MAX9", "N17596", "2026-11-21 04:53", "2026-11-23 19:09", "2026-11-24 20:12"],
  ["MLB B737-MAX9", "N77426", "2026-11-23 15:53", "2026-11-23 15:53", "2026-11-24 16:07"],
  ["MLB B737-MAX9", "N37536", "2026-11-26 00:53", "2026-11-27 22:26", "2026-11-28 21:12"],
  ["MLB B737-MAX9", "N17425", "2026-11-28 07:19", "2026-11-30 12:15", "2026-12-01 10:28"],
  ["MLB B737-MAX9", "N77579", "2026-11-29 23:44", "2026-11-30 16:01", "2026-12-01 18:08"],
  ["MLB B737-MAX9", "N17429", "2026-12-01 03:00", "2026-12-02 13:15", "2026-12-04 09:49"],
  ["MLB B737-MAX9", "N37534", "2026-12-03 13:55", "2026-12-03 13:55", "2026-12-04 14:26"],
  ["MLB B737-MAX9", "N37541", "2026-12-03 14:04", "2026-12-03 15:42", "2026-12-04 14:54"],
  ["MLB B737-MAX9", "N17402", "2026-12-04 06:49", "2026-12-04 06:49", "2026-12-05 04:00"],
  ["MLB B737-MAX9", "N17430", "2026-12-04 06:50", "2026-12-04 06:50", "2026-12-05 05:28"],
  ["MLB B737-MAX9", "N57409", "2026-12-06 02:48", "2026-12-08 00:04", "2026-12-08 22:42"],
  ["MLB B737-MAX9", "N37542", "2026-12-07 05:11", "2026-12-07 05:11", "2026-12-09 17:24"],
  ["MLB B737-MAX9", "N47412", "2026-12-08 17:06", "2026-12-08 17:06", "2026-12-09 05:21"],
  ["MLB B737-MAX9", "N77588", "2026-12-09 05:48", "2026-12-11 10:59", "2026-12-12 05:03"],
  ["MLB B737-MAX9", "N37551", "2026-12-10 02:50", "2026-12-11 02:31", "2026-12-12 02:11"],
  ["MLB B737-MAX9", "N17413", "2026-12-12 01:30", "2026-12-14 11:38", "2026-12-15 09:20"],
  ["MLB B737-MAX9", "N37510", "2026-12-15 17:14", "2026-12-15 17:14", "2026-12-16 03:20"],
  ["MLB B737-MAX9", "N17414", "2026-12-16 02:02", "2026-12-17 04:24", "2026-12-18 02:08"],
  ["MLB B737-MAX9", "N27586", "2026-12-17 01:10", "2026-12-17 20:59", "2026-12-18 11:44"],
  ["MLB B737-MAX9", "N27511", "2026-12-20 03:24", "2026-12-24 16:21", null],
  ["IAB B737-MAX8", "N17306", "2026-11-20 18:10", "2026-11-23 07:28", "2026-11-25 00:00"],
  ["IAB B737-MAX8", "N47343", "2026-12-01 17:40", "2026-12-02 05:02", "2026-12-02 21:54"],
  ["IAB B737-MAX8", "N57286", "2026-12-07 19:09", "2026-12-08 19:41", "2026-12-09 23:26"],
  ["IAB B737-MAX8", "N17329", "2026-12-11 05:00", "2026-12-11 05:00", "2026-12-12 03:54"],
  ["IAB B737-MAX8", "N17322", "2026-12-17 22:00", "2026-12-17 22:01", "2026-12-21 00:57"],
  ["IAB B737-MAX8", "N37295", "2026-12-22 04:40", "2026-12-25 08:19", null],
  ["IAB B737-800", "N11206", "2026-11-23 03:53", "2026-11-23 03:53", "2026-11-25 06:38"],
  ["IAB B737-800", "N76532", "2026-11-26 00:52", "2026-11-27 04:13", "2026-11-28 07:34"],
  ["IAB B737-800", "N76529", "2026-12-04 05:47", "2026-12-04 06:49", "2026-12-05 09:47"],
  ["IAB B737-800", "N12221", "2026-12-14 11:28", "2026-12-24 14:12", null],
  ["IAB B737-800", "N12238", "2026-12-20 02:30", "2026-12-25 14:31", null],
];

const day = (utc: string) => utc.slice(0, 10);
const ofLine = (l: { station: string; family: string }) =>
  EXITS.filter(([line]) => line === `${l.station} ${l.family}`);

describe("the record", () => {
  test("each line's figures are its planes, counted", () => {
    for (const l of SHOP_EXIT_LINES) {
      const planes = ofLine(l);
      expect(l.record, `${l.station} ${l.family}`).toEqual({
        starlink: planes.filter(([, , , , starlink]) => starlink !== null).length,
        of: planes.length,
      });
    }
    expect(SHOP_EXIT_LINES.reduce((n, l) => n + l.record.of, 0)).toBe(EXITS.length);
    expect(new Set(EXITS.map(([, tail]) => tail)).size).toBe(EXITS.length);
  });

  test("every plane left, and was last scored, within the days the pages give", () => {
    for (const [, tail, seen, lastOld, starlink] of EXITS) {
      expect(day(seen) >= SHOP_EXIT_RECORD.from, tail).toBe(true);
      expect(lastOld >= seen, tail).toBe(true);
      expect(day(starlink ?? lastOld) <= SHOP_EXIT_RECORD.to, tail).toBe(true);
      if (starlink) expect(starlink > lastOld, tail).toBe(true);
    }
  });

  // The method page says "nearly every" of the open lines. A record that
  // falls below this needs other words there, or a closed line.
  test("an open line's record bears out the page's words", () => {
    for (const l of OPEN_SHOP_EXIT_LINES) {
      expect(l.record.starlink / l.record.of, `${l.station} ${l.family}`).toBeGreaterThan(0.8);
    }
  });
});

describe("the words", () => {
  const UA = SITES.united.canonicalHost;
  const words = (html: string) =>
    readableText(html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");

  test("the method page gives the record with its last day", async () => {
    const res = await createApp(makeFreshDb()).dispatch(req("/methodology", UA));
    expect(words(await res.text())).toContain(
      `from a line where nearly every such departure we had checked by December 25, 2026 turned out to have Starlink (${shopExitRecordsPhrase()})`
    );
  });

  test("the likely list's note gives its days, its misses and why it ends", () => {
    const open = OPEN_SHOP_EXIT_LINES.flatMap(ofLine);
    expect(shopExitRecordTotal()).toEqual({
      starlink: open.filter(([, , , , starlink]) => starlink).length,
      of: open.length,
    });
    expect(words(renderToStaticMarkup(createElement(LikelyShopExitNote)))).toContain(
      `How earlier planes turned out: from Nov 8 to Dec 25, 2026, we saw 27 planes that the community sheet also listed leave these lines while united.com still showed their old Wi-Fi. Our later checks read Starlink on 25 of them (${shopExitRecordsPhrase()}). Then united.com stopped answering our checks, before we had read Starlink on the other 2. Later planes are not in these figures.`
    );
  });
});

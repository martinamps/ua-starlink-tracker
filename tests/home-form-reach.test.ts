/**
 * An airline home's flight form says, under its heading and before the
 * fields, what the check answers: any date, and when the answer firms up.
 * Only a site whose verifier reads the airline's own Wi-Fi listing says when
 * the aircraft is assigned (the rule how-to-check-page.tsx keeps), and only a
 * site whose check gives a number before the aircraft is known says "Odds".
 * Shapes, not counts.
 */
import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES, siteAirline, verifierReadsWifi } from "../src/airlines/registry";
import { homeFormReach } from "../src/components/page";
import { createApp } from "../src/server/app";
import { bodyOf, jsonOf, openSnapshot, snapshotInMemory } from "./helpers";

let app: ReturnType<typeof createApp>;
let rostered: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
  rostered = createApp(withRosterCopies(snapshotInMemory()));
});

/**
 * Each non-UA airline's stored roster, four times over under new tail numbers.
 * A model that answers from the roster then has the sample it needs, so a check
 * that still gives no odds gives none by its code, not for want of data (the
 * snapshot holds a handful of tails, under the per-band minimum).
 */
function withRosterCopies(db: Database): Database {
  const cols = (db.query("PRAGMA table_info(united_fleet)").all() as { name: string }[])
    .map((c) => c.name)
    .filter((c) => c !== "tail_number" && c !== "id");
  for (const copy of [1, 2, 3, 4]) {
    db.run(
      `INSERT INTO united_fleet (tail_number, ${cols.join(", ")})
       SELECT tail_number || '-C${copy}', ${cols.join(", ")} FROM united_fleet
       WHERE airline != 'UA' AND tail_number NOT LIKE '%-C_'`
    );
  }
  return db;
}

const isoDaysOut = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
// Numbers a traveller books in each common band (mainline low and high,
// regional), none of them in the snapshot's history, asked weeks and months
// out: before any aircraft is known. Alaska's regional numbers end at 3499:
// its 5876 is a partner's flight, which gets no odds (partner-numbers.ts).
const unseenNumbers = (iata: string) => ["307", "1876", iata === "AS" ? "2588" : "5876"];
const DAYS_OUT = [30, 180];

const airlineSites = Object.values(SITES).filter((s) => s.features.checkFlightPage);
const REACH = /<p id="home-flight-form-reach"[^>]*>([\s\S]*?)<\/p>/;
// What one row of the form's small text holds in a 360px phone's panel.
const ONE_PHONE_ROW = 51;

describe("the home form's line on what it answers", () => {
  test.each(airlineSites.map((s) => [s.key]))(
    "%s: between the form's heading and its fields",
    async (key) => {
      const site = SITES[key];
      const { status, text } = await bodyOf(app, "/", site.canonicalHost);
      expect(status).toBe(200);
      const line = text.match(REACH);
      expect(line).not.toBeNull();
      expect(line?.[1]).toBe(homeFormReach(siteAirline(site)));

      const at = text.indexOf('id="home-flight-form-reach"');
      const heading = text.lastIndexOf("Does your flight have Starlink?", at);
      expect(heading).toBeGreaterThan(-1);
      expect(text.slice(heading, at)).not.toContain("<form");
      expect(text.indexOf('id="home-flight-search"', at)).toBeGreaterThan(at);
      expect(text.split('id="home-flight-form-reach"').length).toBe(2);
    }
  );

  test.each(airlineSites.map((s) => [s.key]))(
    "%s: any date, and the plane only where the airline's own listing is read",
    (key) => {
      const cfg = siteAirline(SITES[key]);
      const line = homeFormReach(cfg);
      expect(line).toMatch(/any date/i);
      expect(line.length).toBeLessThanOrEqual(ONE_PHONE_ROW);
      if (verifierReadsWifi(cfg)) {
        expect(line).toMatch(/your plane about 2 days out/);
        expect(line).toMatch(/\b2 days\b/);
      } else {
        expect(line).not.toMatch(/\bdays?\b/);
        expect(line).not.toMatch(/your plane/);
      }
    }
  );

  test.each(airlineSites.map((s) => [s.key]))(
    "%s: says odds only where its check gives them before the aircraft is known",
    async (key) => {
      const site = SITES[key];
      const cfg = siteAirline(site);
      const withoutOdds: string[] = [];
      for (const n of unseenNumbers(cfg.iata)) {
        for (const days of DAYS_OUT) {
          const date = isoDaysOut(days);
          const j = await jsonOf(
            rostered,
            `/api/check-flight?flight_number=${cfg.iata}${n}&date=${date}`,
            site.canonicalHost
          );
          if (typeof j.prediction?.probability !== "number")
            withoutOdds.push(`${cfg.iata}${n} ${date}`);
        }
      }
      if (/\bodds\b/i.test(homeFormReach(cfg))) expect(withoutOdds).toEqual([]);
      else expect(withoutOdds.length).toBeGreaterThan(0);
    }
  );

  test("both kinds of site are covered", () => {
    const kinds = new Set(airlineSites.map((s) => verifierReadsWifi(siteAirline(s))));
    expect(kinds).toEqual(new Set([true, false]));
  });

  test("the hub's home, which has no flight form, has no such line", async () => {
    const hub = Object.values(SITES).find((s) => !s.features.checkFlightPage && s.live);
    expect(hub).toBeDefined();
    const { text } = await bodyOf(app, "/", hub?.canonicalHost ?? "");
    expect(text).not.toContain("home-flight-form-reach");
  });
});

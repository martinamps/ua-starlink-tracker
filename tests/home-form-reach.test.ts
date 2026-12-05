/**
 * An airline home's flight form says, under its heading and before the
 * fields, what the check answers: any date, and when the answer firms up.
 * Only a site whose verifier reads the airline's own Wi-Fi listing says when
 * the aircraft is assigned (the rule how-to-check-page.tsx keeps). Shapes,
 * not counts.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES, siteAirline, verifierReadsWifi } from "../src/airlines/registry";
import { homeFormReach } from "../src/components/page";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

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
    "%s: any date, and a firm time only where the airline's own listing is read",
    (key) => {
      const cfg = siteAirline(SITES[key]);
      const line = homeFormReach(cfg);
      expect(line).toMatch(/any date/i);
      expect(line.length).toBeLessThanOrEqual(ONE_PHONE_ROW);
      if (verifierReadsWifi(cfg)) {
        expect(line).toMatch(/firm yes or no/);
        expect(line).toMatch(/\b2 days\b/);
      } else {
        expect(line).not.toMatch(/\bdays?\b/);
        expect(line).not.toMatch(/firm yes/);
      }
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

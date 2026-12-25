/**
 * Each site's llms.txt says when a flight's answer can name its aircraft by
 * the rule the flight pages use (aircraft-timing.ts): United's words as they
 * always were, no firm promise for an airline whose check reads no Wi-Fi,
 * Qatar's schedule days, and on the hub no one airline's rule for all.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { answerFromLine } from "../src/airlines/aircraft-timing";
import {
  type AirlineConfig,
  SITES,
  type SiteConfig,
  hubLookupAirlines,
  siteAirline,
  verifierReadsWifi,
} from "../src/airlines/registry";
import { aircraftTiming } from "../src/api/check-flight-core";
import { QATAR_PUBLISHED_DAYS_FORWARD } from "../src/api/qatar-status";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const guide = async (site: SiteConfig) => {
  const { status, text } = await bodyOf(app, "/llms.txt", site.canonicalHost);
  expect(status).toBe(200);
  return text;
};

/** The key-facts line on when the aircraft is known. */
const factLine = (text: string) =>
  text.split("\n").find((l) => l.includes("Whether a *specific flight* has it")) ?? "";

/** The how-to line for a dated flight, where the site has a flight page. */
const datedLine = (text: string) =>
  text.split("\n").find((l) => l.startsWith('**"Does flight ')) ?? null;

/** A firm time, or the airline named as the one assigning the aircraft. */
function firmClaim(line: string, cfg: AirlineConfig): string | null {
  for (const name of [cfg.name, cfg.shortName]) {
    if (line.includes(`${name} assigns`)) return `${name} assigns`;
  }
  return line.match(/\bfirm[^.]*|~48h|~1-2 days|~2 days/)?.[0] ?? null;
}

describe("llms.txt says when the answer firms, per airline", () => {
  test("United's guide keeps its words", async () => {
    const text = await guide(SITES.united);
    expect(factLine(text)).toEndWith(
      "Assignments are published ~1-2 days before departure; before that, only a probability estimate is possible."
    );
    expect(datedLine(text)).toContain(
      "usually has a firm answer based on the assigned aircraft. Further out, give the probability and note it firms up ~48h before departure."
    );
  });

  for (const site of [SITES.alaska, SITES.hawaiian, SITES.qatar]) {
    test(`${site.scope}: the guide gives its airline's timing and no firm promise`, async () => {
      const cfg = siteAirline(site);
      expect(verifierReadsWifi(cfg)).toBe(false);
      const text = await guide(site);
      const lines = [factLine(text), datedLine(text)].filter((l): l is string => l !== null);
      expect(lines[0]).toContain(answerFromLine(aircraftTiming(cfg), cfg.name));
      if (site.features.checkFlightPage) expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect({ site: site.scope, claim: firmClaim(line, cfg) }).toEqual({
          site: site.scope,
          claim: null,
        });
        if (cfg.code === "QR") {
          expect(line).toContain(`about ${QATAR_PUBLISHED_DAYS_FORWARD} days before departure`);
          expect(line).not.toMatch(/\b2 days\b/);
        }
      }
    });
  }

  test("the hub names each airline's timing and states no one airline's rule", async () => {
    const line = factLine(await guide(SITES.airline));
    expect(line).not.toContain("Assignments are published");
    expect(line).not.toMatch(/\bfirm|~48h/);
    for (const cfg of hubLookupAirlines().filter((a) => !a.statementRule)) {
      expect(line).toContain(cfg.name);
    }
    expect(line).toContain(
      `the aircraft type about ${QATAR_PUBLISHED_DAYS_FORWARD} days before departure for Qatar Airways`
    );
  });
});

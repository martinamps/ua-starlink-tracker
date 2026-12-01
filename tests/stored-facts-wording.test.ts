/**
 * Lines an assistant repeats say only what a stored, dated fact says: an
 * airline's summary on login, the hub home's answer on free Wi-Fi (and its
 * JSON-LD twin), and the two places get_airline_starlink_status says which
 * codes and names it understands.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { freeLineLimit, freeTermsFlying } from "../src/airlines/free-terms";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { NOT_HELD_TEXT, hubTracksAircraft, resolveAirline } from "../src/api/airline-status";
import type { Scope } from "../src/database/reader";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { bodyOf, mcpDirect, openSnapshot, toolText } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const TOOL = "get_airline_starlink_status";
const NO_LOGIN =
  /\bno[ -]([\w ]+ )?log-?in\b|\bwithout (a |an )?(log-?in|account)\b|\bno account\b/i;

let app: ReturnType<typeof createApp>;
let factory: ReturnType<typeof createReaderFactory>;

beforeAll(() => {
  const db = openSnapshot();
  app = createApp(db);
  factory = createReaderFactory(db);
});

const ask = async (airline?: unknown, scope: Scope = "ALL") =>
  toolText(await mcpDirect(scope, factory, "tools/call", { name: TOOL, arguments: { airline } }));

describe("an airline's summary", () => {
  test("says no login only where one of its current facts says so in words", () => {
    let said = 0;
    for (const entry of AIRLINE_FACTS) {
      if (!NO_LOGIN.test(entry.summary)) continue;
      said++;
      const held = entry.facts.filter((f) => !f.superseded).map((f) => f.fact);
      expect(
        held.some((f) => NO_LOGIN.test(f)),
        `${entry.slug}: "${entry.summary}"`
      ).toBe(true);
    }
    expect(said).toBeGreaterThan(0);
  });
});

describe("the hub home's answer on free Wi-Fi", () => {
  const QUESTION = "Is Starlink Wi-Fi free on every airline?";

  test("carries the limit of each airline whose free claim a stored limit narrows, in the page and its JSON-LD", async () => {
    const html = (await bodyOf(app, "/", HUB)).text;
    const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
      .map((m) => JSON.parse(m[1]))
      .find((j) => j["@type"] === "FAQPage");
    const twin = ld.mainEntity.find((q: { name: string }) => q.name === QUESTION).acceptedAnswer
      .text as string;
    const shown = html
      .slice(html.indexOf(QUESTION))
      .replace(/<!--.*?-->/g, "")
      .replace(/<[^>]+>/g, "")
      .replace(/&#x27;/g, "'")
      .slice(0, 1200);

    let narrowed = 0;
    for (const row of freeTermsFlying()) {
      const limit = freeLineLimit(row.slug);
      const entry = AIRLINE_FACTS.find((e) => e.slug === row.slug);
      if (!limit || !entry) continue;
      const named = new RegExp(`\\b${entry.shortName.split(" ")[0]}'s\\b`);
      if (!named.test(twin)) continue;
      narrowed++;
      const words = limit.charAt(0).toLowerCase() + limit.slice(1);
      expect(twin, row.slug).toContain(words);
      expect(shown, row.slug).toContain(words);
    }
    expect(narrowed).toBeGreaterThan(0);
  });
});

describe("get_airline_starlink_status on the hub", () => {
  test("names the ICAO codes it understands, the same ones wherever it says so, and each resolves", async () => {
    const { result } = await mcpDirect("ALL", factory, "tools/list");
    const tool = result.tools.find((t: { name: string }) => t.name === TOOL);
    const described = tool.inputSchema.properties.airline.description as string;
    // The registry is the only place an ICAO code is stored.
    const held = Object.values(AIRLINES)
      .map((cfg) => cfg.icao)
      .filter((icao) => resolveAirline(icao) !== null);
    expect(held.length).toBeGreaterThan(AIRLINE_FACTS.filter((e) => e.trackedCode).length);

    for (const said of [described, NOT_HELD_TEXT, (await ask("ZZZ")).text]) {
      expect(said).not.toContain("whose aircraft we track");
      const codes = said.match(/\b[A-Z]{3}\b/g) ?? [];
      expect([...codes].sort()).toEqual([...held].sort());
    }
    for (const code of held) expect((await ask(code)).isError, code).toBe(false);
  });

  test("the list's closing sentence says we track, never count, exactly the airlines its own rule passes", async () => {
    const closing = (await ask()).text.split("\n\n").at(-1) as string;
    // get_fleet_stats counts fewer airlines than the hub tracks
    // (hubCountsFleet), so "count" would claim a figure it doesn't hold.
    expect(closing).not.toContain("we count their aircraft ourselves");
    const named = closing.match(/except for ([^:]+): we track their aircraft ourselves/)?.[1];
    expect(named).toBeDefined();

    const stat = (code: string) => factory(code as Scope).getPerAirlineStats()[0];
    const tracked = AIRLINE_FACTS.filter((e) => hubTracksAircraft(e, stat));
    expect((named as string).split(/, | and /).sort()).toEqual(
      tracked.map((e) => e.shortName).sort()
    );
  });

  test("an entry's short name answers as its IATA code and slug do", async () => {
    let groups = 0;
    for (const entry of AIRLINE_FACTS) {
      const bySlug = (await ask(entry.slug)).text;
      expect((await ask(entry.iata)).text, entry.iata).toBe(bySlug);
      expect((await ask(entry.shortName)).text, entry.shortName).toBe(bySlug);
      if (entry.brandCodes || /[,&]/.test(entry.name)) groups++;
    }
    expect(groups).toBeGreaterThan(0);
    const british = AIRLINE_FACTS.find((e) => e.shortName === "British Airways");
    if (british) {
      expect((await ask("British Airways")).text).toBe((await ask("BA")).text);
      expect((await ask("british-airways")).text).toBe((await ask("BA")).text);
    }
  });
});

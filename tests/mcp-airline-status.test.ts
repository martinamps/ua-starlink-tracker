/**
 * get_airline_starlink_status answers "does this airline have Starlink?" and
 * "which airlines have Starlink?" from the dated statements held, and from
 * nothing else. It must never disagree with the hub pages that print the same
 * statements, so every check here renders the page and the tool side by side:
 * the headline, stage, summary, statements and tally are compared as a reader
 * would see them. Shapes only: whatever the facts file holds, the two agree.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freeTermsAnnounced, freeTermsFlying } from "../src/airlines/free-terms";
import { AIRLINES, SITES, mcpScopeAirlines } from "../src/airlines/registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  factStamp,
  factsForCode,
  factsStamp,
  replacingFact,
  rolloutTally,
} from "../src/airlines/rollout-facts";
import { resolveAirline } from "../src/api/airline-status";
import { longSourceDate } from "../src/components/ui/format";
import type { Scope } from "../src/database/reader";
import { createReaderFactory } from "../src/database/reader";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { mcpDirect, mcpTool, openSnapshot, postMcp, readableText, req, toolText } from "./helpers";

const TOOL = "get_airline_starlink_status";
const hub = SITES.airline;
const HUB_URL = `https://${hub.canonicalHost}`;

let app: ReturnType<typeof createApp>;
let factory: ReturnType<typeof createReaderFactory>;
const calls: Array<Record<string, string>> = [];
const originalIncrement = metrics.increment;

beforeAll(() => {
  const db = openSnapshot();
  app = createApp(db);
  factory = createReaderFactory(db);
  metrics.increment = (name, tags) => {
    if (name === COUNTERS.MCP_TOOL_CALL) calls.push({ ...(tags as Record<string, string>) });
    originalIncrement(name, tags);
  };
});

afterAll(() => {
  metrics.increment = originalIncrement;
});

// The handler directly: the app's /mcp limiter would refuse a loop this long.
const askScope = async (scope: Scope, args: Record<string, unknown> = {}) =>
  toolText(await mcpDirect(scope, factory, "tools/call", { name: TOOL, arguments: args }));
const ask = (airline?: unknown) => askScope("ALL", { airline });

/** A hub page as its reader sees the text. */
async function page(path: string): Promise<string> {
  const res = await app.dispatch(
    req(path, hub.canonicalHost, { headers: { Accept: "text/html" } })
  );
  expect(res.status, path).toBe(200);
  return readableText((await res.text()).replace(/<!-- -->/g, ""));
}

const tagless = (html: string) => html.replace(/<[^>]+>/g, "");
const lineFor = (text: string, entry: AirlineFactsEntry) =>
  text.split("\n").filter((l) => l.endsWith(`${HUB_URL}/airlines/${entry.slug}`));

describe("tools/list", () => {
  test("every host lists the tool, after the seven it already had", async () => {
    for (const site of Object.values(SITES)) {
      const { result } = await postMcp(app, site.canonicalHost, "tools/list", {});
      const names = result.tools.map((t: { name: string }) => t.name);
      expect(names, site.key).toEqual([
        "check_flight",
        "get_fleet_stats",
        "list_starlink_aircraft",
        "predict_flight_starlink",
        "plan_starlink_itinerary",
        "predict_route_starlink",
        "search_starlink_flights",
        TOOL,
      ]);
      const tool = result.tools.at(-1);
      expect(Object.keys(tool.inputSchema.properties)).toEqual(["airline"]);
      expect(tool.inputSchema.required).toBeUndefined();
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.annotations.openWorldHint).toBe(false);
    }
  });

  test("a single-airline server's description names its own airline and no other", async () => {
    for (const cfg of mcpScopeAirlines()) {
      const { result } = await mcpDirect(cfg.code as Scope, factory, "tools/list");
      const tool = result.tools.find((t: { name: string }) => t.name === TOOL);
      const said = JSON.stringify(tool);
      expect(said).toContain(cfg.name);
      for (const other of AIRLINE_FACTS) {
        if (other.trackedCode === cfg.code) continue;
        if (cfg.name.includes(other.shortName)) continue;
        expect(said, `${cfg.code} names ${other.shortName}`).not.toContain(other.shortName);
      }
    }
  });

  test("no host's definition writes a possessive after a name that ends in s", async () => {
    for (const scope of ["ALL", ...mcpScopeAirlines().map((cfg) => cfg.code)]) {
      const { result } = await mcpDirect(scope as Scope, factory, "tools/list");
      const tool = result.tools.find((t: { name: string }) => t.name === TOOL);
      expect(JSON.stringify(tool), scope).not.toMatch(/s's\b/);
    }
  });

  test("the metric tag budget's comment counts the tools that are listed", async () => {
    const { result } = await mcpDirect("ALL", factory, "tools/list");
    const source = await Bun.file(
      new URL("../src/observability/metrics.ts", import.meta.url)
    ).text();
    const counted = source.match(/(\d+) MCP tool names \(TOOL_NAMES\)/)?.[1];
    expect(Number(counted)).toBe(result.tools.length);
  });
});

describe("the list of airlines (hub, no airline given)", () => {
  test("opens with the tally /timeline prints, which begins as the hub home's does", async () => {
    const { text, isError } = await ask();
    expect(isError).toBe(false);
    const opening = text.split("\n")[0];
    expect(opening).toMatch(/^As of .+ \d+ of the \d+ airlines we follow/);
    expect(tagless(await page("/timeline"))).toContain(opening);

    const t = rolloutTally(AIRLINE_FACTS);
    const homeSentence = `${t.flying} of the ${t.total} airlines we follow fly Starlink Wi-Fi or are installing it`;
    expect(opening).toContain(homeSentence);
    expect(tagless(await page("/"))).toContain(`${opening.split(homeSentence)[0]}${homeSentence}.`);
  });

  test("lists every airline held once, and the first group is the tally's flying count", async () => {
    const { text } = await ask();
    for (const entry of AIRLINE_FACTS) {
      expect(lineFor(text, entry), entry.slug).toHaveLength(1);
    }
    const rows = text.split("\n").filter((l) => l.startsWith("• "));
    expect(rows).toHaveLength(AIRLINE_FACTS.length);

    const sections = text.split("\n\n").filter((s) => s.includes("\n• "));
    const flying = sections[0].split("\n");
    const t = rolloutTally(AIRLINE_FACTS);
    expect(flying[0]).toBe(`Flying or installing Starlink (${t.flying}):`);
    expect(flying.slice(1)).toHaveLength(t.flying);
    for (const section of sections) {
      const [heading, ...members] = section.split("\n");
      expect(heading).toMatch(new RegExp(`\\(${members.length}\\):$`));
    }
  });

  test("each airline's stage is the one its /airlines row shows", async () => {
    const { text } = await ask();
    const body = await page("/airlines");
    let compared = 0;
    for (const row of body.split("<tr").slice(1)) {
      const slug = row.match(/href="\/airlines\/([^"/]+)"/)?.[1];
      const pill = row.match(
        /<span class="(?:shrink-0 whitespace-nowrap rounded-full|max-w-full shrink-0 rounded-2xl|inline-block max-w-full rounded-xl)[^"]*" style="[^"]+">([^<]+)<\/span>/
      )?.[1];
      const entry = AIRLINE_FACTS.find((e) => e.slug === slug);
      if (!entry || !pill) continue;
      expect(lineFor(text, entry)[0], slug).toContain(`(${entry.iata}): ${pill}; `);
      compared++;
    }
    expect(compared).toBe(AIRLINE_FACTS.length);
  });

  test("every page it links is one the hub serves", async () => {
    const { text } = await ask();
    const links = [...text.matchAll(/https:\/\/[^\s;]+\/airlines\/[a-z0-9-]+/g)].map((m) => m[0]);
    expect(links).toHaveLength(AIRLINE_FACTS.length);
    for (const link of links) {
      const res = await app.dispatch(req(new URL(link).pathname, hub.canonicalHost));
      expect(res.status, link).toBe(200);
    }
  });

  test("dates each airline by its newest source, and an undated source as checked", async () => {
    const { text } = await ask();
    let checked = 0;
    for (const entry of AIRLINE_FACTS) {
      // The newest fact dates the line, whichever kind it is: one read from an
      // undated page after the last dated source reads "checked", on its day.
      const stamp = factsStamp(entry);
      const line = lineFor(text, entry)[0];
      const words = stamp.label === "updated" ? "newest dated source" : "undated source, checked";
      expect(line, entry.slug).toContain(`${words} ${longSourceDate(stamp.date)};`);
      if (stamp.label === "checked" && entry.facts.some((f) => f.asOf)) checked++;
    }
    expect(checked, "no entry with a read newer than its dated sources").toBeGreaterThan(0);
  });

  test("writes every date one way, the opening sentence's", async () => {
    const { text } = await ask();
    const months =
      "January|February|March|April|May|June|July|August|September|October|November|December";
    expect(text.split("\n")[0]).toMatch(new RegExp(`^As of (${months}) \\d{1,2}, \\d{4},`));
    const rows = text.split("\n").filter((l) => l.startsWith("• "));
    for (const row of rows) {
      expect(row).toMatch(new RegExp(`source(, checked)? (${months}) (\\d{1,2}, )?\\d{4};`));
    }
    expect(text).not.toMatch(/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec) \d/);
  });

  test("its closing sentence says where a stage comes from, the tracked airlines' too", async () => {
    const { text } = await ask();
    const closing = text.split("\n\n").at(-1) as string;
    expect(closing).not.toContain("Each stage and date comes from statements held with a source.");
    expect(closing).toContain("Each date is that of a statement held with a source.");
    const sentence = closing.match(/except for ([^:]+): we track their aircraft ourselves/)?.[1];
    expect(sentence).toBeDefined();
    const named = (sentence as string).split(/, | and /);
    const tracked = AIRLINE_FACTS.filter((e) => e.trackedCode);
    expect(named).toHaveLength(tracked.length);
    for (const entry of tracked) {
      expect(
        named.some(
          (n) => n === entry.shortName || n === AIRLINES[entry.trackedCode as string].shortName
        ),
        entry.slug
      ).toBe(true);
    }
  });
});

describe("one airline (hub)", () => {
  test("says what its hub page says: headline, stage pill and summary", async () => {
    for (const entry of AIRLINE_FACTS) {
      const { text, isError } = await ask(entry.slug);
      expect(isError, entry.slug).toBe(false);
      const body = await page(`/airlines/${entry.slug}`);
      const [headline, stageLine] = text.split("\n\n");

      const h1 = tagless(body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "");
      expect(headline, `${entry.slug} headline`).toBe(h1);

      const pill = body.match(
        /<span class="max-w-full shrink-0 rounded-2xl[^"]*" style="[^"]+"[^>]*>([^<]+)<\/span>/
      )?.[1];
      expect(pill, `${entry.slug} has a pill`).toBeDefined();
      expect(stageLine, entry.slug).toBe(`${entry.name} (${entry.iata}). Stage: ${pill}.`);

      expect(text).toContain(entry.summary);
      expect(tagless(body)).toContain(entry.summary);
      expect(text).toContain(`Page: ${HUB_URL}/airlines/${entry.slug}`);
    }
  });

  test("gives every statement held, with its date and source, and adds none", async () => {
    for (const entry of AIRLINE_FACTS) {
      const { text } = await ask(entry.iata);
      const numbered = text.split("\n").filter((l) => /^\d+\. /.test(l));
      const replaced = text.split("\n").filter((l) => l.startsWith("- "));
      const current = entry.facts.filter((f) => !f.superseded);
      expect(numbered, entry.slug).toHaveLength(current.length);
      expect(replaced, entry.slug).toHaveLength(entry.facts.length - current.length);

      for (const fact of entry.facts) {
        const stamp = factStamp(fact);
        const lines = (fact.superseded ? replaced : numbered).filter(
          (l) => l.includes(fact.fact) && l.includes(fact.source.url)
        );
        expect(lines.length, `${entry.slug}: ${fact.fact.slice(0, 40)}`).toBeGreaterThan(0);
        expect(lines[0]).toContain(
          `${stamp.label === "as of" ? "As of" : "Checked"} ${longSourceDate(stamp.date)}`
        );
        expect(lines[0]).toContain(`Source: ${fact.source.label}`);
      }
    }
  });

  test("the statements on its page are the current ones the tool gives", async () => {
    for (const entry of AIRLINE_FACTS.filter((e) => !e.trackedCode)) {
      const body = tagless(await page(`/airlines/${entry.slug}`));
      const { text } = await ask(entry.slug);
      for (const fact of entry.facts) {
        const onPage = body.includes(fact.fact);
        const current = text.split("\n").some((l) => /^\d+\. /.test(l) && l.includes(fact.fact));
        expect(current, `${entry.slug}: ${fact.fact.slice(0, 40)}`).toBe(onPage);
      }
    }
  });

  test("a replaced statement is kept apart, and names the statement that replaced it", async () => {
    let seen = 0;
    for (const entry of AIRLINE_FACTS) {
      const old = entry.facts.filter((f) => f.superseded);
      if (old.length === 0) continue;
      const { text } = await ask(entry.slug);
      const [, after] = text.split("Earlier statements that a later one replaced");
      expect(after, entry.slug).toBeDefined();
      for (const fact of old) {
        const by = replacingFact(entry, fact);
        expect(by?.asOf, `${entry.slug} names its replacement`).toBeDefined();
        const line = after.split("\n").find((l) => l.includes(fact.fact)) ?? "";
        expect(line).toContain(
          `Replaced by the statement dated ${longSourceDate(by?.asOf as string)} that opens "${fact.replacedBy?.opens}".`
        );
        // The replacement is given too: current, or itself replaced since.
        const where = by?.superseded ? after : text.split("Earlier statements")[0];
        expect(where).toContain(by?.fact as string);
        seen++;
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  test("free terms appear only where a row is held, with each of its sources", async () => {
    const rows = [...freeTermsFlying(), ...freeTermsAnnounced()];
    expect(rows.length).toBeGreaterThan(0);
    for (const entry of AIRLINE_FACTS) {
      const { text } = await ask(entry.slug);
      const held = rows.filter((r) => r.slug === entry.slug);
      const said = text.split("\n").filter((l) => l.startsWith("Who Starlink is free for"));
      expect(said, entry.slug).toHaveLength(held.length);
      for (const row of held) {
        const line = said.find((l) => l.includes(`(${row.name})`)) ?? "";
        expect(line).toContain(row.freeFor);
        for (const s of row.sources) expect(line).toContain(s.url);
        if (row.need) expect(line).toContain(row.need);
        else expect(line).toContain("doesn't say");
      }
    }
  });

  test("an airline we found no deal from is never given as a no", async () => {
    const silent = AIRLINE_FACTS.filter(
      (e) => e.status === "not_starlink" && e.negative === "unannounced"
    );
    expect(silent.length).toBeGreaterThan(0);
    for (const entry of silent) {
      const { text } = await ask(entry.slug);
      expect(text).toContain("Finding no announced deal is not proof there is none.");
      expect(text.split("\n")[0]).not.toMatch(/\? No$/);
    }
  });
});

describe("how an airline is named", () => {
  const first = (entry: AirlineFactsEntry) => `${entry.name} (${entry.iata}). Stage: `;

  test("by slug, IATA code, name, short name, alias and brand, in any case", async () => {
    for (const entry of AIRLINE_FACTS) {
      const cfg = entry.trackedCode ? AIRLINES[entry.trackedCode] : undefined;
      const names = [
        entry.slug,
        entry.slug.toUpperCase(),
        entry.iata,
        entry.iata.toLowerCase(),
        `  ${entry.name}  `,
        entry.name.toUpperCase(),
        entry.shortName,
        entry.titleName,
        cfg?.name,
        ...(entry.aliases ?? []),
        ...Object.keys(entry.brandCodes ?? {}),
        ...Object.values(entry.brandCodes ?? {}).map((b) => b.name),
      ].filter((n): n is string => Boolean(n));
      for (const name of names) {
        expect(resolveAirline(name)?.entry.slug, `"${name}"`).toBe(entry.slug);
      }
      expect((await ask(entry.name)).text, entry.name).toContain(first(entry));
    }
  });

  test("the hub's own address forms resolve to the page the hub sends them to", async () => {
    for (const entry of AIRLINE_FACTS) {
      for (const seg of [entry.iata.toLowerCase(), ...(entry.aliases ?? [])]) {
        const res = await app.dispatch(req(`/airlines/${seg}`, hub.canonicalHost));
        const to = res.status === 200 ? `/airlines/${seg}` : res.headers.get("location");
        expect(to, seg).toContain(`/airlines/${resolveAirline(seg)?.entry.slug}`);
      }
    }
  });

  test("a group's brand opens with the brand, then the entry that covers it, by code or by name", async () => {
    const groups = AIRLINE_FACTS.filter((e) => e.brandCodes);
    expect(groups.length).toBeGreaterThan(0);
    for (const entry of groups) {
      const headline = (await ask(entry.slug)).text.split("\n\n")[0];
      for (const [code, brand] of Object.entries(entry.brandCodes ?? {})) {
        const opening = `${brand.name} (${code}) is covered by our ${entry.name} entry.`;
        const byCode = await ask(code);
        const byName = await ask(brand.name);
        expect(byName.text, brand.name).toBe(byCode.text);
        const [lead, second] = byCode.text.split("\n\n");
        expect(lead).toStartWith(opening);
        expect(lead).toContain(`not for ${brand.name} alone.`);
        expect(lead).not.toMatch(/s's\b/);
        expect(second).toBe(headline);
        expect(byCode.text).toContain(first(entry));
        if (brand.standing) {
          expect(lead).toContain(
            `The stage of ${brand.name} itself: ${brand.standing.statusLabel}.`
          );
        }
      }
    }
  });

  test("an alias that names one brand of an entry of several opens with that brand", async () => {
    let seen = 0;
    for (const entry of AIRLINE_FACTS) {
      const headline = (await ask(entry.slug)).text.split("\n\n")[0];
      for (const alias of entry.aliases ?? []) {
        const brand = resolveAirline(alias)?.brand;
        const { text } = await ask(alias);
        if (!brand) {
          expect(text.split("\n\n")[0], alias).toBe(headline);
          continue;
        }
        expect(text, alias).toStartWith(`${brand.name}`);
        expect(text.split("\n\n")[0], alias).toContain(`is covered by our ${entry.name} entry.`);
        expect(text.split("\n\n")[1], alias).toBe(headline);
        seen++;
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  test("an ICAO code of an airline we track resolves, on the hub and on its own server", async () => {
    let seen = 0;
    for (const cfg of Object.values(AIRLINES)) {
      const entry = factsForCode(cfg.code);
      if (!entry) continue;
      const bySlug = (await ask(entry.slug)).text;
      for (const code of [cfg.icao, cfg.icao.toLowerCase()]) {
        const answer = await ask(code);
        expect(answer.isError, code).toBe(false);
        expect(answer.text, code).toBe(bySlug);
      }
      if (mcpScopeAirlines().some((s) => s.code === cfg.code)) {
        const own = await askScope(cfg.code as Scope);
        expect((await askScope(cfg.code as Scope, { airline: cfg.icao })).text).toBe(own.text);
      }
      seen++;
    }
    expect(seen).toBeGreaterThan(1);
    const unknown = await ask("ZZZ");
    expect(unknown.isError).toBe(false);
    expect(unknown.text).toContain("We hold no dated statement from an airline matching");
    expect(unknown.text).toContain('That is not a "no"');
    for (const scope of ["ALL", ...mcpScopeAirlines().map((cfg) => cfg.code)]) {
      const { result } = await mcpDirect(scope as Scope, factory, "tools/list");
      const tool = result.tools.find((t: { name: string }) => t.name === TOOL);
      expect(tool.inputSchema.properties.airline.description, scope).toContain("ICAO");
    }
  });

  test("the usual word for 'airline' may differ: Delta Airlines, Qatar", () => {
    expect(resolveAirline("Delta Airlines")?.entry.slug).toBe("delta");
    expect(resolveAirline("delta air lines")?.entry.slug).toBe("delta");
    expect(resolveAirline("Qatar")?.entry.slug).toBe("qatar");
    expect(resolveAirline("Air New-Zealand")?.entry.slug).toBe("air-new-zealand");
  });
});

describe("an ask that names no airline held", () => {
  const ODD: unknown[] = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "x".repeat(50_000),
    `United ${"x".repeat(200)}`,
    "ZZ",
    "Ryanair",
    "'; DROP TABLE starlink_planes; --",
    "__proto__",
    "constructor",
    "../../etc/passwd",
    "🛰️",
    "\u0000\u0001",
    "---",
    42,
    true,
    ["UA"],
    { airline: "UA" },
  ];

  test("is answered, not refused, and never as a no", async () => {
    for (const odd of ODD) {
      const { text, isError } = await ask(odd);
      expect(isError, String(odd).slice(0, 30)).toBe(false);
      expect(text).toContain("We hold no dated statement from an airline matching");
      expect(text).toContain('That is not a "no"');
      expect(text).not.toContain("<");
      expect(text.length).toBeLessThan(600);
      if (typeof odd === "string" && odd.trim().length > 2) expect(text).not.toContain(odd);
    }
  });

  test("an empty or missing airline is the list", async () => {
    const list = (await ask()).text;
    for (const empty of ["", "   ", null]) {
      expect((await ask(empty)).text).toBe(list);
    }
    const bare = toolText(await mcpDirect("ALL", factory, "tools/call", { name: TOOL }));
    expect(bare.text).toBe(list);
    const overHttp = await mcpTool(app, hub.canonicalHost, TOOL);
    expect(overHttp.text).toBe(list);
  });
});

describe("a single-airline server", () => {
  const scopes = mcpScopeAirlines().filter((cfg) => factsForCode(cfg.code));
  const other = (code: string) =>
    AIRLINE_FACTS.find((e) => !e.trackedCode && !e.name.includes(AIRLINES[code].shortName));

  test("answers for its own airline, asked or not, as the hub does", async () => {
    expect(scopes.length).toBeGreaterThan(1);
    for (const cfg of scopes) {
      const entry = factsForCode(cfg.code) as AirlineFactsEntry;
      const own = await askScope(cfg.code as Scope);
      expect(own.isError, cfg.code).toBe(false);
      expect(own.text).toContain(`${entry.name} (${entry.iata}). Stage: `);
      for (const fact of entry.facts) expect(own.text).toContain(fact.fact);
      for (const name of [cfg.name, cfg.iata, entry.slug]) {
        expect((await askScope(cfg.code as Scope, { airline: name })).text, name).toBe(own.text);
      }
      const hubAnswer = await askScope("ALL", { airline: entry.slug });
      expect(own.text.split("\n\n").slice(0, 4)).toEqual(hubAnswer.text.split("\n\n").slice(0, 4));
    }
  });

  test("names no other airline: another one is pointed to the hub", async () => {
    for (const cfg of scopes) {
      const entry = other(cfg.code) as AirlineFactsEntry;
      calls.length = 0;
      const refused = await askScope(cfg.code as Scope, { airline: entry.name });
      expect(refused.isError, cfg.code).toBe(true);
      expect(refused.text).toStartWith(`This server covers ${cfg.name} only.`);
      expect(refused.text).toContain(`${HUB_URL}/airlines`);
      expect(refused.text).not.toContain(entry.shortName);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ tool: TOOL, outcome: "error", reason: "not_tracked" });
    }
  });

  test("odd input is answered with the same pointer, and is no error", async () => {
    for (const cfg of scopes) {
      for (const odd of ["<script>x</script>", "x".repeat(10_000), "ZZ", 7, ["UA"]]) {
        const { text, isError } = await askScope(cfg.code as Scope, { airline: odd });
        expect(isError).toBe(false);
        expect(text).toStartWith(`This server covers ${cfg.name} only.`);
        expect(text).not.toContain("<");
        expect(text.length).toBeLessThan(400);
      }
    }
  });
});

describe("the call counter", () => {
  test("counts the tool under its own name, with the scope as airline", async () => {
    calls.length = 0;
    await askScope("ALL");
    await askScope("ALL", { airline: "zz-no-such" });
    await askScope("UA");
    // An ask that names nothing held is still answered (success), but reads
    // apart from a held airline's answer.
    expect(calls.map((c) => `${c.tool}:${c.airline}:${c.outcome}:${c.reason}`)).toEqual([
      `${TOOL}:all:success:none`,
      `${TOOL}:all:success:not_held`,
      `${TOOL}:united:success:none`,
    ]);
  });
});

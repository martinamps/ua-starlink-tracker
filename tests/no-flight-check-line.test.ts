// The Emirates page sent people to a flight check that we don't have. Every
// page of an airline that flies or installs Starlink and whose flights the
// hub's lookup doesn't answer now says so, under its summary: on the page
// alone, not in the text search results and assistants are given.

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS, type AirlineFactsEntry } from "../src/airlines/rollout-facts";
import { noFlightCheckLine } from "../src/components/airlines-page";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const flies = (e: AirlineFactsEntry) => e.status === "installing" || e.status === "complete";
const SAYS =
  /We can't check single [^.]+ flights\.|We can check [^.]+, but no other [^.]+ flight\./;

const words = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

/** Whether the hub's own lookup takes the airline's flight number. */
async function answers(iata: string, number: number): Promise<boolean> {
  const { text } = await bodyOf(
    app,
    `/api/check-any-flight?flight_number=${iata}${number}&date=2026-01-01`,
    HUB
  );
  return !/not tracked/i.test(String(JSON.parse(text).error ?? ""));
}

describe("airlines whose flights we can't check", () => {
  test("the line is on exactly the flying airlines the lookup turns away", async () => {
    let said = 0;
    for (const e of AIRLINE_FACTS) {
      const line = noFlightCheckLine(e);
      if (!flies(e)) {
        expect(line, e.slug).toBeNull();
        continue;
      }
      expect(line !== null, e.slug).toBe(!(await answers(e.iata, 500)));
      if (line) said++;
    }
    expect(said).toBeGreaterThan(0);
  });

  test("the page states it under the summary, and nothing for search or assistants does", async () => {
    const llms = words((await bodyOf(app, "/llms.txt", HUB)).text);
    expect(llms).not.toMatch(SAYS);
    for (const e of AIRLINE_FACTS.filter((x) => !x.trackedCode)) {
      const { status, text } = await bodyOf(app, `/airlines/${e.slug}`, HUB);
      expect(status, e.slug).toBe(200);
      const html = words(text);
      const line = noFlightCheckLine(e);
      const head = html.slice(0, html.indexOf("</head>"));
      expect(head, e.slug).not.toMatch(SAYS);
      const body = html.slice(html.indexOf("</head>")).replace(/<script[\s\S]*?<\/script>/g, "");
      if (line) expect(body.replace(/<[^>]+>/g, ""), e.slug).toContain(`${e.summary} ${line}`);
      else expect(body, e.slug).not.toMatch(SAYS);
      for (const ld of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g))
        expect(ld[1], e.slug).not.toMatch(SAYS);
      expect(e.summary, e.slug).not.toMatch(SAYS);
    }
  });

  // Qatar Airways flies VA1 to VA29, and the lookup answers those.
  test("Virgin Australia's page names the flights we do check", async () => {
    const va = AIRLINE_FACTS.find((e) => e.iata === "VA");
    if (!va) throw new Error("no Virgin Australia entry");
    const line = noFlightCheckLine(va) ?? "";
    const [, first, last] = line.match(/We can check VA(\d+) to VA(\d+), but no other/) ?? [];
    for (const n of [first, last]) expect(await answers("VA", Number(n)), `VA${n}`).toBe(true);
    expect(await answers("VA", Number(last) + 1)).toBe(false);
  });

  test("a group's line names its airlines, not one of them", () => {
    for (const e of AIRLINE_FACTS.filter((x) => x.brandCodes && noFlightCheckLine(x))) {
      const line = noFlightCheckLine(e) ?? "";
      expect(line).not.toMatch(/[()]/);
      expect(line).toContain(e.name.replace(/ \(.*\)$/, ""));
    }
  });
});

test("a group with one airline we check is not called unchecked", () => {
  const group = AIRLINE_FACTS.find((x) => x.brandCodes && noFlightCheckLine(x));
  if (!group) throw new Error("no group left whose flights we can't check");
  const joined = { ...group, brandCodes: { ...group.brandCodes, HA: { name: "Hawaiian" } } };
  expect(noFlightCheckLine(joined as AirlineFactsEntry)).toBeNull();
});

describe("the Emirates page's first screen", () => {
  // Under a heading of 84, a reader met "on 65 aircraft" with no date on it
  // and could not tell which was right.
  test("an older count opens with its month, before its number", () => {
    const ek = AIRLINE_FACTS.find((e) => e.iata === "EK");
    const older = ek?.facts.filter((f) => /\b65 aircraft\b/.test(f.fact)) ?? [];
    expect(older.length).toBeGreaterThan(0);
    for (const f of older) expect(f.fact).toMatch(/^In [A-Z][a-z]+ \d{4}, .*\b65 aircraft\b/);
  });
});

/**
 * llms.txt prints one line per MCP tool, cut from the tool's own description.
 * The cut must never end mid-sentence, at any length, and must not drop a
 * limit that a short description states after its first sentence.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import * as mcp from "../src/api/mcp-server";
import { createApp } from "../src/server/app";
import { openSnapshot, postMcp, req } from "./helpers";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = createApp(openSnapshot());
});

const LONG_TAIL = ` ${"Returns the rows it holds, newest first. ".repeat(12).trim()}`;

/** A summary is the description whole, or whole sentences from its start. */
function expectWholeSentences(description: string, summary: string, label: string) {
  expect(description.startsWith(summary), `${label}: not the description's start`).toBe(true);
  if (summary === description) return;
  const rest = description.slice(summary.length);
  expect(summary.endsWith("."), `${label}: no full stop at the cut`).toBe(true);
  expect(rest, `${label}: cut inside a word`).toMatch(/^\s+\S/);
  expect(rest.trimStart(), `${label}: cut before a lower-case word`).not.toMatch(/^\p{Ll}/u);
  expect(summary, `${label}: cut after an abbreviation`).not.toMatch(
    /(?:\b(?:e\.g|i\.e|etc|vs|approx|incl|U\.S|[A-Za-z])|\.)\.$/
  );
}

describe("toolSummary", () => {
  test("a long description is cut to its opening sentence", () => {
    const opening = 'Use when the user asks "which flights have Starlink?" or wants a list.';
    expect(mcp.toolSummary(opening + LONG_TAIL)).toBe(opening);
  });

  test("an abbreviation never ends the summary, however far in it sits", () => {
    for (const abbreviation of ["e.g.", "i.e.", "etc.", "vs.", "approx.", "U.S."]) {
      for (const lead of ["", "Use when the user wants a route compared across airlines, "]) {
        const opening = `${lead}${abbreviation} United against Alaska on one route.`;
        expect(mcp.toolSummary(opening + LONG_TAIL), `${lead}${abbreviation}`).toBe(opening);
      }
    }
  });

  test("a full stop before a lower-case word is not a sentence end", () => {
    const opening = "Returns odds for the approx. window, min. two days out, per flight.";
    expect(mcp.toolSummary(opening + LONG_TAIL)).toBe(opening);
  });

  test("a description with no sentence end is returned whole, not cut", () => {
    const description = "word ".repeat(100).trim();
    expect(mcp.toolSummary(description)).toBe(description);
  });
});

describe("every served tool's llms.txt summary", () => {
  test("is whole sentences of its description, on every scope", () => {
    for (const scope of mcp.VALID_SCOPES) {
      const index = mcp.mcpToolIndex(scope);
      expect(index.length).toBeGreaterThan(0);
      for (const t of index) {
        expect(t.summary.length, `${scope} ${t.name}`).toBeGreaterThan(20);
      }
    }
    // Held against the served descriptions, not buildTools' own copy.
    return Promise.all(
      Object.values(SITES).map(async (site) => {
        const served = (await postMcp(app, site.canonicalHost, "tools/list")).result.tools as {
          name: string;
          description: string;
        }[];
        const index = mcp.mcpToolIndex(site.scope);
        expect(index.map((t) => t.name)).toEqual(served.map((t) => t.name));
        for (const t of served) {
          const summary = index.find((i) => i.name === t.name)?.summary as string;
          expectWholeSentences(t.description, summary, `${site.key} ${t.name}`);
        }
      })
    );
  });

  test("the hub's planner line carries the limit its description states", async () => {
    const host = SITES.airline.canonicalHost;
    const tools = (await postMcp(app, host, "tools/list")).result.tools as {
      name: string;
      description: string;
    }[];
    const planner = tools.find((t) => t.name === "plan_starlink_itinerary");
    expect(planner).toBeDefined();
    const llms = await (await app.dispatch(req("/llms.txt", host))).text();
    const line = llms.split("\n").find((l) => l.startsWith("- `plan_starlink_itinerary`: "));
    // The whole description, so no later sentence of it can be lost.
    expect(line).toBe(`- \`plan_starlink_itinerary\`: ${planner?.description}`);
  });
});

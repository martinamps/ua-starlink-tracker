/**
 * llms.txt tells assistants which MCP tools a host serves. The statement is
 * held against that host's own tools/list answer, so a tool added or renamed
 * in src/api/mcp-server.ts can't leave either file naming an old set.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { VALID_SCOPES } from "../src/api/mcp-server";
import { createApp } from "../src/server/app";
import { openSnapshot, postMcp, req } from "./helpers";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = createApp(openSnapshot());
});

async function llms(host: string): Promise<string> {
  const res = await app.dispatch(req("/llms.txt", host));
  expect(res.status).toBe(200);
  return res.text();
}

async function servedTools(host: string): Promise<{ name: string; description: string }[]> {
  const body = await postMcp(app, host, "tools/list");
  const tools = body.result.tools as { name: string; description: string }[];
  expect(tools.length).toBeGreaterThan(0);
  return tools;
}

/** The text from a "## " heading to the next one. */
function section(text: string, heading: string): string {
  const start = text.indexOf(`## ${heading}\n`);
  expect(start, `no "## ${heading}" section`).toBeGreaterThanOrEqual(0);
  const next = text.indexOf("\n## ", start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

const namedTools = (text: string) => [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]);

describe("hub llms.txt: MCP connector section", () => {
  const host = SITES.airline.canonicalHost;

  test("gives the hub's own endpoint, and it answers there", async () => {
    const mcp = section(await llms(host), "MCP connector");
    expect(mcp).toContain(`\`https://${host}/mcp\``);
    // Every link is the hub's own. (The planner's line may name United's
    // connector for multi-stop routings: that is its description's own text.)
    for (const url of mcp.match(/https?:\/\/[^\s`)]+/g) ?? []) {
      expect(new URL(url).host).toBe(host);
    }
  });

  test("lists exactly the tools the hub's server serves, each with its description's opening", async () => {
    const mcp = section(await llms(host), "MCP connector");
    const tools = await servedTools(host);
    const lines = mcp.split("\n").filter((l) => /^- `[a-z_]+`: /.test(l));
    expect(lines.map((l) => l.match(/^- `([a-z_]+)`/)?.[1])).toEqual(tools.map((t) => t.name));
    for (const t of tools) {
      const line = lines.find((l) => l.startsWith(`- \`${t.name}\`: `)) as string;
      const said = line.slice(`- \`${t.name}\`: `.length);
      expect(said.length, `${t.name} has no summary`).toBeGreaterThan(20);
      expect(said.endsWith("."), `${t.name} summary is cut mid-sentence`).toBe(true);
      expect(t.description.startsWith(said), `${t.name} summary is not its description`).toBe(true);
      expect(said.length, `${t.name} summary is the whole description`).toBeLessThanOrEqual(300);
    }
  });

  test("offers every scope the server accepts, and no other", async () => {
    const mcp = section(await llms(host), "MCP connector");
    const scopeLine = mcp.split("\n").find((l) => l.includes("?scope=")) as string;
    expect(scopeLine).toBeDefined();
    const offered = [...scopeLine.matchAll(/`([A-Z]{2,3})`/g)].map((m) => m[1]);
    expect(offered).toEqual(VALID_SCOPES.filter((s) => s !== "ALL"));
  });
});

describe("airline llms.txt: MCP tools line", () => {
  for (const site of Object.values(SITES).filter((s) => s.scope !== "ALL" && s.features.mcpPage)) {
    test(`${site.key} names exactly the tools its server serves`, async () => {
      const text = await llms(site.canonicalHost);
      const toolsLine = text.split("\n").find((l) => l.startsWith("- **Tools:**")) as string;
      expect(toolsLine, `${site.key} llms.txt has no Tools line`).toBeDefined();
      const served = (await servedTools(site.canonicalHost)).map((t) => t.name);
      expect(namedTools(toolsLine).sort()).toEqual([...served].sort());
    });
  }
});

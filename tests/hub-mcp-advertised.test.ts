/**
 * A host says one thing about its MCP connector. Where llms.txt gives an
 * assistant the /mcp address, robots.txt must not disallow that path, and the
 * setup page a browser gets there is indexable, in the sitemap and linked from
 * the site, as on United's. A host that hides the page names it nowhere.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES, hubLookupAirlines, mcpScopeAirlines } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { openSnapshot, readableText, req } from "./helpers";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = createApp(openSnapshot());
});

const HUB = SITES.airline.canonicalHost;

async function get(path: string, host: string): Promise<string> {
  const res = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
  expect(res.status, `${host}${path}`).toBe(200);
  return res.text();
}

/** What each surface of one host says about /mcp. */
async function stance(host: string) {
  const [robots, page, sitemap, llms, home] = await Promise.all([
    get("/robots.txt", host),
    get("/mcp", host),
    get("/sitemap.xml", host),
    get("/llms.txt", host),
    get("/", host),
  ]);
  return {
    robotsAllows: !/^Disallow: \/mcp\s*$/m.test(robots),
    pageIndexable: !/<meta name="robots" content="[^"]*noindex/.test(page),
    inSitemap: sitemap.includes(`<loc>https://${host}/mcp</loc>`),
    llmsNamesIt: llms.includes(`https://${host}/mcp`),
    linkedFromHome: home.includes('<a href="/mcp"'),
  };
}

describe("every host says one thing about its MCP connector", () => {
  test("robots.txt, the setup page, the sitemap, llms.txt and the site's links agree", async () => {
    for (const site of Object.values(SITES)) {
      const s = await stance(site.canonicalHost);
      expect(new Set(Object.values(s)).size, `${site.key} ${JSON.stringify(s)}`).toBe(1);
    }
  });
});

describe("the hub advertises its MCP setup page", () => {
  test("robots.txt lets /mcp be fetched and the page can be indexed", async () => {
    const s = await stance(HUB);
    expect(s.robotsAllows).toBe(true);
    expect(s.pageIndexable).toBe(true);
    expect(s.inSitemap).toBe(true);
  });

  test("llms.txt links the setup page from its connector section, and the link serves that page", async () => {
    const llms = await get("/llms.txt", HUB);
    const start = llms.indexOf("## MCP connector\n");
    expect(start).toBeGreaterThanOrEqual(0);
    const section = llms.slice(start, llms.indexOf("\n## ", start + 1));
    const setup = section.split("\n").find((l) => l.startsWith("- **Setup page:**")) as string;
    expect(setup, "no setup line").toBeDefined();
    const url = new URL(setup.match(/https:\/\/\S+/)?.[0] as string);
    expect(url.host).toBe(HUB);
    const page = await get(url.pathname, HUB);
    expect(page).toContain(`https://${HUB}/mcp`);
    expect(page).not.toContain("noindex");
  });

  test("the page's description is the hub's own copy, not a planner airline's", async () => {
    const page = await get("/mcp", HUB);
    expect(page).not.toContain("noindex");
    const description = page.match(/<meta name="description" content="([^"]*)"/)?.[1] as string;
    expect(description).toContain(`${hubLookupAirlines().length} airlines`);
    expect(description).not.toMatch(/plan routes|routing/i);
  });

  test("the home card states what the hub's connector does", async () => {
    const home = readableText(await get("/", HUB));
    const start = home.indexOf('id="mcp"');
    expect(start, "no MCP card on the hub's home page").toBeGreaterThanOrEqual(0);
    const card = home.slice(start, home.indexOf("</a>", start));
    expect(card).toContain(`${hubLookupAirlines().length} airlines`);
    expect(card).toContain(`compare ${mcpScopeAirlines().length} of them on a route`);
    expect(card).not.toContain("plan a route");
  });
});

/**
 * Sentences our pages, /llms.txt and the API document say about themselves,
 * held to what the code does. Each stood here untrue on 31 Dec 2026.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { listed } from "../src/airlines/published-count";
import { SITES, hubLookupAirlines } from "../src/airlines/registry";
import { OPENAPI_PATH } from "../src/api/openapi";
import { createApp } from "../src/server/app";
import { openSnapshot, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

let db: Database;
let app: ReturnType<typeof createApp>;
const body = async (path: string, host: string) => {
  const res = await app.dispatch(req(path, host));
  expect(res.status, `${host}${path}`).toBe(200);
  return res.text();
};

beforeAll(() => {
  db = openSnapshot();
  app = createApp(db);
});
afterAll(() => db.close());

describe("what we say of ourselves", () => {
  test("the hub names the airlines its flight check answers for", async () => {
    expect(readableText(await body("/", HUB)).replaceAll("<!-- -->", "")).toContain(
      `it covers ${listed(hubLookupAirlines().map((a) => a.shortName))}. For`
    );
  });

  test("/llms.txt speaks of a fleet line only where it has one", async () => {
    for (const host of [UA, AS, HUB]) {
      const text = await body("/llms.txt", host);
      expect(text.includes("The homepage and fleet lines are"), host).toBe(
        text.includes(`- [Fleet](https://${host}/fleet): `)
      );
    }
  });

  test("the API document says plan-route's list is empty where it always is", async () => {
    const said = async (host: string) =>
      JSON.parse(await body(OPENAPI_PATH, host)).paths["/api/plan-route"].get.description as string;
    expect(await said(UA)).not.toContain("always empty");
    expect(await said(AS)).toContain("`itineraries` is always empty");
    const plan = JSON.parse(await body("/api/plan-route?origin=SEA&destination=SFO", AS));
    expect(plan.itineraries).toEqual([]);
    expect(plan.message).toBeString();
  });
});

/** A tool call is read in the same time whatever its length, and a body the
 * tools can't use is refused, never a 500. */
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { mcpReq, openSnapshot, req } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const HOSTS = [SITES.united.canonicalHost, SITES.airline.canonicalHost];
const LONG = 60_000;

async function timed(host: string, name: string, args: Record<string, unknown>) {
  const from = performance.now();
  const res = await app.dispatch(mcpReq(host, "tools/call", { name, arguments: args }));
  const body = await res.text();
  return { ms: performance.now() - from, status: res.status, body };
}

describe("a tool argument as long as a body allows", () => {
  test("a flight number of digits that ends in a letter is refused at once", async () => {
    for (const host of HOSTS) {
      for (const name of ["check_flight", "predict_flight_starlink"]) {
        const args = { flight_number: `${"1".repeat(LONG)}x`, date: "2026-12-28" };
        await timed(host, name, { flight_number: "1x", date: "2026-12-28" });
        const { ms, status } = await timed(host, name, args);
        expect(status).toBe(200);
        expect(ms, `${host} ${name}`).toBeLessThan(300);
      }
    }
  });

  test("the number an operator's code names is still read back whole", async () => {
    const { body } = await timed(SITES.airline.canonicalHost, "check_flight", {
      flight_number: "OO5212",
      date: "2026-12-28",
    });
    expect(body).toContain("operating-carrier code");
    expect(body).toMatch(/e\.g\. [A-Z0-9]{2}5212 if/);
  });

  test("a tool name of that length names no tool", async () => {
    const { ms, body } = await timed(SITES.united.canonicalHost, "x".repeat(LONG), {});
    expect(body).toContain("Unknown tool");
    expect(body).not.toContain("Did you mean");
    expect(ms).toBeLessThan(300);
  });
});

describe("a body the tools can't use", () => {
  test("JSON that is no object is an invalid request", async () => {
    for (const body of ["null", "0", '"a"', "[]", "[null]", "{}"]) {
      const res = await app.dispatch(
        req("/mcp", SITES.united.canonicalHost, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        })
      );
      expect(res.status, body).toBe(400);
      expect((await res.json()).error.code).toBe(-32600);
    }
  });

  test("a limit under one is no limit, not an internal error", async () => {
    for (const limit of [0.5, 0, -1]) {
      const { body } = await timed(SITES.united.canonicalHost, "predict_route_starlink", {
        origin: "SFO",
        limit,
      });
      expect(body).not.toContain("-32603");
    }
  });
});

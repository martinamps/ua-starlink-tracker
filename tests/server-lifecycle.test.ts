import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DRAIN_MS,
  HEALTH_PATH,
  STOP_GRACE_MS,
  createLifecycle,
  drainAndStop,
} from "../src/server/lifecycle";
import { sleep } from "../src/utils/sleep";

const root = join(import.meta.dir, "..");

describe("health path", () => {
  test("ok while serving, 503 once draining, no other path answered", () => {
    const lc = createLifecycle();
    const at = (path: string, method = "GET") =>
      lc.health(new Request(`http://localhost${path}`, { method }));
    expect(at(HEALTH_PATH)?.status).toBe(200);
    expect(at(HEALTH_PATH, "HEAD")?.status).toBe(200);
    expect(at(HEALTH_PATH, "POST")?.status).toBe(405);
    expect(at("/")).toBeNull();
    expect(at(`${HEALTH_PATH}/x`)).toBeNull();
    lc.beginDrain();
    expect(lc.draining).toBe(true);
    expect(at(HEALTH_PATH)?.status).toBe(503);
    expect(at("/")).toBeNull();
  });
});

// A real listener, so this is Bun's own stop() on the pinned runtime, not a fake.
function serveWithSlowRoute(lc = createLifecycle(), hold?: Promise<void>) {
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const health = lc.health(req);
      if (health) return health;
      if (new URL(req.url).pathname === "/slow") {
        await (hold ?? sleep(600));
        return new Response("slow done");
      }
      return new Response("fast");
    },
  });
  return { server, lc, base: `http://127.0.0.1:${server.port}` };
}

describe("drainAndStop", () => {
  test("keeps serving through the drain, and finishes in-flight work before resolving", async () => {
    const { server, lc, base } = serveWithSlowRoute();
    const slow = fetch(`${base}/slow`).then(async (r) => [r.status, await r.text()]);
    await sleep(50);

    const stopped = drainAndStop({
      lifecycle: lc,
      server,
      release: async () => {},
      drainMs: 300,
      graceMs: 2000,
      sleep,
    });

    await sleep(100);
    expect((await fetch(`${base}${HEALTH_PATH}`)).status).toBe(503);
    const during = await fetch(`${base}/fast`);
    expect(during.status).toBe(200);

    await stopped;
    expect(await slow).toEqual([200, "slow done"]);
  });

  // Bun 1.3.13's forced stop never cuts such a handler; the exit that follows does.
  test("a request that never finishes is not waited on past the grace", async () => {
    const { server, lc, base } = serveWithSlowRoute(createLifecycle(), new Promise(() => {}));
    fetch(`${base}/slow`).catch(() => {});
    await sleep(50);
    const t0 = performance.now();
    await drainAndStop({
      lifecycle: lc,
      server,
      release: async () => {},
      drainMs: 100,
      graceMs: 300,
      sleep,
    });
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(380);
    expect(took).toBeLessThan(1500);
  });

  test("release runs alongside the drain, not after it", async () => {
    const { server, lc } = serveWithSlowRoute();
    const t0 = performance.now();
    await drainAndStop({
      lifecycle: lc,
      server,
      release: () => sleep(300),
      drainMs: 300,
      graceMs: 300,
      sleep,
    });
    expect(performance.now() - t0).toBeLessThan(550);
  });
});

describe("Dockerfile health check stays in step with the drain", () => {
  const lines = readFileSync(join(root, "Dockerfile"), "utf8")
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.trim().replace(/\s+/g, " "));
  const hc = lines.find((l) => l.startsWith("HEALTHCHECK")) ?? "";
  const opt = (name: string) => {
    const m = hc.match(new RegExp(`--${name}=(\\d+(?:\\.\\d+)?)(ms|s)\\b`));
    if (!m) return Number.NaN;
    return Number(m[1]) * (m[2] === "s" ? 1000 : 1);
  };

  test("the image declares a health check on the health path", () => {
    expect(hc).toContain(`http://127.0.0.1:3000${HEALTH_PATH}`);
    expect(hc).toMatch(/CMD curl -fsS /);
    const install = lines.findIndex((l) => /^RUN .*apt-get install[^&]*\bcurl\b/.test(l));
    expect(install).toBeGreaterThan(-1);
  });

  test("a draining server is marked unhealthy and dropped before it stops accepting", () => {
    const TRAEFIK_THROTTLE_MS = 2000;
    const interval = opt("interval");
    const retries = Number(hc.match(/--retries=(\d+)/)?.[1]);
    expect(interval * retries + TRAEFIK_THROTTLE_MS).toBeLessThanOrEqual(DRAIN_MS);
  });

  test("the whole stop fits inside Docker's default 10 s before SIGKILL", () => {
    expect(DRAIN_MS + STOP_GRACE_MS).toBeLessThanOrEqual(9000);
  });

  test("a new container is checked often while it starts", () => {
    expect(opt("start-interval")).toBeLessThanOrEqual(1000);
    expect(opt("start-period")).toBeGreaterThanOrEqual(30_000);
  });
});

describe("server.ts answers health before the app and drains on SIGTERM", () => {
  const src = readFileSync(join(root, "server.ts"), "utf8");
  test("the listener asks the lifecycle first", () => {
    expect(src).toMatch(
      /fetch: \(req, srv\) => lifecycle\.health\(req\) \?\? app\.dispatch\(req, srv\)/
    );
  });
  test("SIGTERM goes through drainAndStop before exit", () => {
    expect(src).toMatch(/process\.on\("SIGTERM"/);
    const drain = src.indexOf("await drainAndStop(");
    const exit = src.indexOf("process.exit(0);\n};");
    expect(drain).toBeGreaterThan(-1);
    expect(exit).toBeGreaterThan(drain);
  });
});

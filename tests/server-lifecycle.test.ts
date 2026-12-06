import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DRAIN_MS,
  HEALTH_PATH,
  STOP_GRACE_MS,
  createLifecycle,
  createShutdown,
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

  // Docker Engine before 25 fails the build on --start-interval, and a failed
  // build stops every later deploy; the host's engine version is unknown.
  test("only flags every Docker engine accepts, and a start period that covers boot", () => {
    expect(hc).not.toContain("--start-interval");
    for (const flag of hc.match(/--[a-z-]+/g) ?? []) {
      expect(["--interval", "--timeout", "--retries", "--start-period"]).toContain(flag);
    }
    expect(opt("start-period")).toBeGreaterThanOrEqual(30_000);
    expect(opt("interval")).toBeLessThanOrEqual(2000);
  });
});

describe("server.ts answers health before the app and drains on SIGTERM", () => {
  const src = readFileSync(join(root, "server.ts"), "utf8");
  test("the listener asks the lifecycle first", () => {
    expect(src).toMatch(
      /fetch: sizedBodies\(\(req, srv\) => lifecycle\.health\(req\) \?\? app\.dispatch\(req, srv\), \{\s*scope: app\.bodyScope,\s*\}\)/
    );
  });
  test("both signals go to the shared shutdown handler", () => {
    expect(src).toContain("const shutdown = createShutdown({");
    expect(src).toContain('process.on("SIGTERM", () => shutdown("SIGTERM"));');
    expect(src).toContain('process.on("SIGINT", () => shutdown("SIGINT"));');
    expect(src).toContain("closeTransport: closeFR24Transport,");
  });
});

describe("a request with no Host line", () => {
  // HTTP/1.0 allows it; the request's URL is then relative. The app answers 400.
  test("passes the health path by, so the app can answer it", async () => {
    const lc = createLifecycle();
    const server = Bun.serve({
      port: 0,
      fetch: (req) => lc.health(req) ?? new Response("app", { status: 400 }),
    });
    try {
      for (const path of [HEALTH_PATH, "/"]) {
        const reply = await new Promise<string>((resolve, reject) => {
          let got = "";
          Bun.connect({
            hostname: "127.0.0.1",
            port: server.port as number,
            socket: {
              open: (s) => s.write(`GET ${path} HTTP/1.0\r\n\r\n`),
              data: (_s, d) => {
                got += d.toString();
              },
              close: () => resolve(got),
              error: (_s, e) => reject(e),
            },
          }).catch(reject);
        });
        expect(reply.split("\r\n")[0]).toMatch(/^HTTP\/1\.[01] 400/);
      }
    } finally {
      server.stop(true);
    }
  });
});

describe("createShutdown", () => {
  function wiring(over: Partial<Parameters<typeof createShutdown>[0]> = {}) {
    const calls: string[] = [];
    const naps: number[] = [];
    const w = {
      lifecycle: createLifecycle(),
      server: {
        stop: (force?: boolean) => {
          calls.push(force ? "stop(force)" : "stop");
        },
      },
      stopJobs: () => {
        calls.push("jobs");
        return 3;
      },
      closeTransport: async () => {
        calls.push("transport");
      },
      log: () => {},
      exit: (code: number) => {
        calls.push(`exit ${code}`);
      },
      sleep: async (ms: number) => {
        naps.push(ms);
      },
      ...over,
    };
    return { w, calls, naps, shutdown: createShutdown(w) };
  }

  test("SIGTERM drains for DRAIN_MS, then stops and exits", async () => {
    const { w, calls, naps, shutdown } = wiring();
    await shutdown("SIGTERM");
    expect(w.lifecycle.draining).toBe(true);
    expect(naps).toContain(DRAIN_MS);
    expect(calls).toEqual(["jobs", "transport", "stop", "exit 0"]);
  });

  test("SIGINT skips the drain", async () => {
    const { naps, calls, shutdown } = wiring();
    await shutdown("SIGINT");
    expect(naps).not.toContain(DRAIN_MS);
    expect(Math.max(...naps.filter((ms) => ms !== STOP_GRACE_MS))).toBeLessThanOrEqual(2000);
    expect(calls.at(-1)).toBe("exit 0");
  });

  test("a second signal during the drain exits at once", async () => {
    let wake = () => {};
    const { calls, shutdown } = wiring({
      sleep: (ms: number) =>
        ms === DRAIN_MS
          ? new Promise<void>((r) => {
              wake = r;
            })
          : Promise.resolve(),
    });
    const first = shutdown("SIGTERM");
    await Promise.resolve();
    await shutdown("SIGTERM");
    expect(calls).toContain("exit 0");
    expect(calls).not.toContain("stop");
    wake();
    await first;
  });

  test("a FR24 close that never settles does not hold the drain past its bound", async () => {
    const { calls, shutdown } = wiring({
      closeTransport: () => new Promise(() => {}),
      sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 50))),
      transportCloseMs: 2000,
    });
    const t0 = performance.now();
    await shutdown("SIGINT");
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(calls.at(-1)).toBe("exit 0");
  });
});

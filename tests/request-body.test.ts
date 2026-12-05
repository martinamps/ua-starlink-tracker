/**
 * How much a request may post, held where the server starts.
 *
 * Real sockets for the per-address answers: Bun refuses a declared length
 * before any handler runs, and a body with no length only exists on the wire.
 * The answers must be the same on the image's Bun and on newer ones.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { COUNTERS, metrics } from "../src/observability";
import { createApp } from "../src/server/app";
import { NOTICE_PREFIX } from "../src/server/flight-notice";
import { FLOWN_REPORT_PATH } from "../src/server/flown-report";
import { PASSENGER_PROBE_PATH } from "../src/server/passenger-detect";
import { RECENT_TAP_PATH } from "../src/server/recent-checks";
import { MAX_REQUEST_BODY_BYTES, SERVE_OPTIONS, sizedBodies } from "../src/server/request-body";
import { SHARE_TAP_PATH } from "../src/server/share-tap";
import { VIEW_TAP_PATH } from "../src/server/view-count";
import { closeBrowser, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const MB = 1024 * 1024;
const ROOT = join(import.meta.dir, "..");

/** Every address that takes a POST, and two that take none. */
const POST_ADDRESSES = [
  PASSENGER_PROBE_PATH,
  "/mcp",
  "/mcp.com/mcp",
  SHARE_TAP_PATH,
  RECENT_TAP_PATH,
  VIEW_TAP_PATH,
  FLOWN_REPORT_PATH,
  `${NOTICE_PREFIX}subscribe`,
  `${NOTICE_PREFIX}unsubscribe`,
];
const OTHER_ADDRESSES = ["/", "/api/check-flight?flight_number=UA1&date=2026-11-25"];

let server: ReturnType<typeof Bun.serve>;
let reached = 0;

beforeAll(() => {
  const app = createApp(makeFreshDb());
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...SERVE_OPTIONS,
    fetch: sizedBodies((req, srv) => {
      reached++;
      return app.dispatch(req, srv);
    }),
  });
});
afterAll(() => server.stop(true));

interface Wire {
  /** 0 when the server closed the connection before an answer could be read. */
  status: number;
  head: string;
  body: string;
  /** Body bytes the socket took before the server answered or closed. */
  sent: number;
}

interface Post {
  method?: string;
  host?: string;
  headers?: Record<string, string>;
  /** Sent in chunks with no Content-Length; a declared length otherwise. */
  chunked?: boolean;
  /** Leaves out the caller's own "Connection: close", as a proxy's reused connection does. */
  keepAlive?: boolean;
  port?: number;
}

/** One request written byte for byte. `body` is sent whole; `stream` bytes of
 * filler are sent in 64 KB chunks until the server stops taking them. */
function wire(path: string, body: string | { stream: number }, opts: Post = {}): Promise<Wire> {
  const { method = "POST", host = UA, headers = {}, chunked = false, keepAlive = false } = opts;
  return new Promise((resolve) => {
    const got: Buffer[] = [];
    let sent = 0;
    const frame = (part: Buffer) =>
      Buffer.concat([Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from("\r\n")]);
    const socket = net.connect(opts.port ?? (server.port as number), "127.0.0.1", async () => {
      const length = typeof body === "string" ? Buffer.byteLength(body) : body.stream;
      const lines = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${host}`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${length}`,
        ...(keepAlive ? [] : ["Connection: close"]),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      const write = (part: Buffer) =>
        new Promise<void>((done) => {
          if (socket.destroyed) return done();
          if (socket.write(chunked ? frame(part) : part)) done();
          else socket.once("drain", () => done());
        });
      if (typeof body === "string") {
        await write(Buffer.from(body));
        sent = length;
      } else {
        const filler = Buffer.alloc(64 * 1024, 0x78);
        while (sent < body.stream && !socket.destroyed) {
          await write(filler);
          if (!socket.destroyed) sent += filler.length;
        }
      }
      if (chunked && !socket.destroyed) socket.write("0\r\n\r\n");
    });
    // Shorter than a test's own five seconds, so a stall fails an assertion.
    socket.setTimeout(4_000, () => socket.destroy());
    socket.on("data", (d) => {
      got.push(d);
      // A kept connection has no end to wait for: the answer's head is enough.
      if (keepAlive && Buffer.concat(got).includes("\r\n\r\n")) socket.destroy();
    });
    // The server's end is its whole answer, whether the caller asked for the
    // connection to close or the server chose to. A caller still writing is
    // not waited for.
    socket.on("end", () => socket.destroy());
    // The server closing on a caller that is still writing is the point.
    socket.on("error", () => {});
    socket.on("close", () => {
      const raw = Buffer.concat(got).toString("latin1");
      const [head, ...rest] = raw.split("\r\n\r\n");
      const status = Number(head.split(" ")[1]);
      resolve({
        status: Number.isNaN(status) ? 0 : status,
        head,
        body: rest.join("\r\n\r\n"),
        sent,
      });
    });
  });
}

const BROWSER = {
  "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Safari/605.1.15",
  "Sec-Fetch-Site": "same-origin",
};
const JSON_POST = { "Content-Type": "application/json" };
const rpc = (method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const filled = (bytes: number) => `{"a":"${"x".repeat(bytes - 8)}"}`;
const dechunk = (w: Wire) =>
  /transfer-encoding: chunked/i.test(w.head)
    ? w.body
        .split("\r\n")
        .filter((_, i) => i % 2 === 1)
        .join("")
    : w.body;

describe("the server's options", () => {
  test("server.ts starts Bun with them, behind the body guard", () => {
    const src = readFileSync(join(ROOT, "server.ts"), "utf8");
    const serve = src.slice(
      src.indexOf("Bun.serve({"),
      src.indexOf("});", src.indexOf("Bun.serve({"))
    );
    expect(serve).toContain("...SERVE_OPTIONS,");
    expect(serve).toMatch(/fetch: sizedBodies\(\(req, srv\) => lifecycle\.health\(req\) \?\? /);
    // Nothing after the spread may set either option back.
    expect(serve.split("...SERVE_OPTIONS,")[1]).not.toMatch(/maxRequestBodySize|development/);
  });

  test("a 64 KB body limit, and Bun's development mode off whatever NODE_ENV says", () => {
    expect(SERVE_OPTIONS.maxRequestBodySize).toBe(64 * 1024);
    expect(MAX_REQUEST_BODY_BYTES).toBe(64 * 1024);
    expect(SERVE_OPTIONS.development).toBe(false);
  });

  test("an error no handler caught is answered without its text, stack or source", async () => {
    // Its own process: NODE_ENV=development is where Bun would print the
    // error page, and a throw in this one would fail the test that made it.
    const script = `
      import { SERVE_OPTIONS } from "./src/server/request-body";
      const failing = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        ...SERVE_OPTIONS,
        fetch() {
          throw new Error("marker-7f3a in the handler");
        },
      });
      const res = await fetch("http://127.0.0.1:" + failing.port + "/");
      console.log(JSON.stringify({ status: res.status, body: await res.text() }));
      failing.stop(true);
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "development" },
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(child.stdout).text();
    await child.exited;
    await closeBrowser(undefined);
    expect(out).toContain('"status"');
    const answer = JSON.parse(out.trim().split("\n").at(-1) ?? "null");
    expect(answer.status).toBe(500);
    expect(answer.body).not.toContain("marker-7f3a");
    expect(answer.body).not.toContain("<");
    expect(answer.body.length).toBeLessThan(200);
  });
});

describe("an oversized post, on every address", () => {
  const over = filled(MAX_REQUEST_BODY_BYTES + 1);

  for (const path of [...POST_ADDRESSES, ...OTHER_ADDRESSES]) {
    test(`${path}: a declared length past the limit is refused unread`, async () => {
      const before = reached;
      const res = await wire(path, over, { headers: JSON_POST });
      expect(res.status).toBe(413);
      expect(reached).toBe(before);
    });

    test(`${path}: a body in chunks with no length is refused past the limit`, async () => {
      const before = reached;
      const res = await wire(path, over, { headers: JSON_POST, chunked: true });
      expect(res.status).toBe(413);
      expect(reached).toBe(before);
    });
  }

  for (const path of [PASSENGER_PROBE_PATH, "/mcp", "/"]) {
    test(`${path}: 32 MB in chunks is cut off long before it is all taken`, async () => {
      const before = reached;
      const res = await wire(path, { stream: 32 * MB }, { headers: JSON_POST, chunked: true });
      // The answer can be lost to the reset when the caller is still writing.
      expect([0, 413]).toContain(res.status);
      expect(res.sent).toBeLessThan(16 * MB);
      expect(reached).toBe(before);
    });
  }

  // Within the limit the app answers as it would with no body at all. Where
  // Bun hands over no body to count, a request that brings one is refused:
  // GET, HEAD and TRACE on every Bun, OPTIONS on the image's.
  for (const [method, answers] of [
    ["PUT", [405]],
    ["PATCH", [405]],
    ["DELETE", [405]],
    ["OPTIONS", [405, 411]],
    ["TRACE", [411]],
    ["GET", [411]],
    ["HEAD", [411]],
  ] as const) {
    test(`${method}: a body with no length is held to the limit`, async () => {
      const small = await wire("/", "{}", { method, chunked: true });
      expect(answers as readonly number[]).toContain(small.status);
      const before = reached;
      const large = await wire("/", { stream: 32 * MB }, { method, chunked: true });
      expect([0, 411, 413]).toContain(large.status);
      expect(large.sent).toBeLessThan(16 * MB);
      expect(reached).toBe(before);
    });
  }

  test("a caller that keeps its connection open is answered while it still writes", async () => {
    // No "Connection: close" from the caller, as on a proxy's reused
    // connection. Whether the server then closes is the runtime's choice
    // (src/server/request-body.ts); the answer and the unreached app are not.
    const before = reached;
    const get = await wire("/", "{}", { method: "GET", chunked: true, keepAlive: true });
    expect(get.status).toBe(411);
    const post = await wire(
      PASSENGER_PROBE_PATH,
      { stream: 32 * MB },
      { headers: JSON_POST, chunked: true, keepAlive: true }
    );
    expect(post.status).toBe(413);
    expect(reached).toBe(before);
  });
});

describe("the guard reads a no-length body itself, and no further than the limit", () => {
  const peer = { requestIP: () => ({ address: "198.51.100.7" }) };

  test("an endless body is read to just past the limit, then dropped", async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 16 * 1024;
        controller.enqueue(new Uint8Array(16 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    let called = false;
    const guarded = sizedBodies(() => {
      called = true;
      return new Response("app");
    });
    const res = await guarded(
      new Request(`https://${UA}/mcp`, {
        method: "POST",
        headers: { "transfer-encoding": "chunked" },
        body: endless,
        // @ts-expect-error Bun's RequestInit omits the fetch standard's duplex.
        duplex: "half",
      }),
      peer
    );
    expect(res.status).toBe(413);
    expect(called).toBe(false);
    expect(pulled).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES + 64 * 1024);
    expect(cancelled).toBe(true);
    // Bun reads no further once an answer is out, and this one ends the connection.
    expect(res.headers.get("connection")).toBe("close");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("Payload Too Large");
  });

  test("a body within the limit reaches the app whole, with a length and the socket's own address", async () => {
    const body = JSON.stringify({ source: "probe", outcome: "timeout" });
    let seen: {
      text: string;
      length: string | null;
      te: string | null;
      host: string | null;
      ip?: string;
    } | null = null;
    const original = new Request(`https://${UA}${PASSENGER_PROBE_PATH}`, {
      method: "POST",
      headers: { host: UA, "transfer-encoding": "chunked", "x-kept": "1" },
      body,
    });
    const guarded = sizedBodies(async (req, srv) => {
      seen = {
        text: await req.text(),
        length: req.headers.get("content-length"),
        te: req.headers.get("transfer-encoding"),
        host: req.headers.get("host"),
        ip: srv.requestIP(req)?.address,
      };
      expect(req.headers.get("x-kept")).toBe("1");
      expect(req.url).toBe(original.url);
      return new Response("app");
    });
    // Only the request Bun handed over has a socket.
    const socket = {
      requestIP: (req: Request) => (req === original ? { address: "198.51.100.7" } : null),
    };
    expect((await guarded(original, socket)).status).toBe(200);
    expect(seen).toEqual({
      text: body,
      length: String(Buffer.byteLength(body)),
      te: null,
      host: UA,
      ip: "198.51.100.7",
    });
  });

  test("on a real socket the app still gets the caller's address after the body is read", async () => {
    const echo = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      ...SERVE_OPTIONS,
      fetch: sizedBodies(async (req, srv) =>
        Response.json({ ip: srv.requestIP(req)?.address ?? null, body: await req.text() })
      ),
    });
    try {
      for (const chunked of [false, true]) {
        const res = await wire("/", "hello", { chunked, port: echo.port as number });
        expect(JSON.parse(dechunk(res))).toEqual({ ip: "127.0.0.1", body: "hello" });
      }
    } finally {
      echo.stop(true);
    }
  });

  test("a request with a declared length, or no body, passes through untouched", async () => {
    const seen: Request[] = [];
    const guarded = sizedBodies((req) => {
      seen.push(req);
      return new Response("app");
    });
    const get = new Request(`https://${UA}/`);
    const post = new Request(`https://${UA}/mcp`, { method: "POST", body: "{}" });
    await guarded(get, peer);
    await guarded(post, peer);
    expect(seen[0]).toBe(get);
    expect(seen[1]).toBe(post);
  });
});

describe("our own callers' posts fit many times over, and still work", () => {
  /** A client that declares everything the protocol lets it. */
  const INITIALIZE = rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {
      roots: { listChanged: true },
      sampling: {},
      elicitation: {},
      experimental: { "x-client/feature-flags": { streaming: true, retries: 3 } },
    },
    clientInfo: {
      name: "an-assistant-client-with-a-long-name",
      title: "An Assistant Client With A Long Display Title",
      version: "123.456.789-beta.1+build.20261205",
    },
    _meta: { progressToken: "0123456789abcdef0123456789abcdef" },
  });

  async function mcp(body: string, chunked: boolean, host = UA) {
    const res = await wire("/mcp", body, { host, headers: JSON_POST, chunked });
    return { status: res.status, json: JSON.parse(dechunk(res)) };
  }

  /** The fullest call each tool's own schema allows: every property set. */
  async function fullestCalls(host: string): Promise<string[]> {
    const { json } = await mcp(rpc("tools/list"), false, host);
    const tools = json.result.tools as Array<{
      name: string;
      inputSchema: { properties?: Record<string, { type?: string; enum?: string[] }> };
    }>;
    expect(tools.length).toBeGreaterThanOrEqual(5);
    return tools.map((tool) => {
      const args: Record<string, unknown> = {};
      for (const [name, prop] of Object.entries(tool.inputSchema.properties ?? {})) {
        args[name] =
          prop.type === "integer"
            ? 2_147_483_647
            : (prop.enum?.[0] ??
              "Airbus A350-1000 as a long booking page prints the aircraft type");
      }
      return rpc("tools/call", {
        name: tool.name,
        arguments: args,
        _meta: { progressToken: "0123456789abcdef0123456789abcdef" },
      });
    });
  }

  test("the largest MCP bodies are under a sixteenth of the limit", async () => {
    const bodies = [INITIALIZE, ...(await fullestCalls(UA)), ...(await fullestCalls(HUB))];
    for (const body of bodies) {
      expect(Buffer.byteLength(body)).toBeLessThan(MAX_REQUEST_BODY_BYTES / 16);
    }
  });

  for (const chunked of [false, true]) {
    const how = chunked ? "in chunks with no length" : "with a declared length";

    test(`MCP initialize, tools/list and every tool's fullest call, ${how}`, async () => {
      const init = await mcp(INITIALIZE, chunked);
      expect(init.status).toBe(200);
      expect(init.json.result.serverInfo.name).toBeString();
      const list = await mcp(rpc("tools/list"), chunked);
      expect(list.json.result.tools.length).toBeGreaterThanOrEqual(5);
      for (const call of await fullestCalls(UA)) {
        const res = await mcp(call, chunked);
        // A tool may say the made-up values are no flight; it must have been asked.
        expect(res.status).toBe(200);
        expect(res.json.result ?? res.json.error).toBeDefined();
      }
    });

    test(`the passenger report and the taps, ${how}`, async () => {
      const report = JSON.stringify({
        source: "manual",
        outcome: "manual_report",
        claimed_flight: "UA2019",
      });
      // The counter carries what the body said, so it shows the body arrived.
      const counted: Array<Record<string, string> | undefined> = [];
      const original = metrics.increment;
      metrics.increment = (name, tags) => {
        if (name === COUNTERS.PASSENGER_PROBE) counted.push(tags);
        original(name, tags);
      };
      try {
        const probe = await wire(PASSENGER_PROBE_PATH, report, { headers: BROWSER, chunked });
        expect(probe.status).toBe(202);
      } finally {
        metrics.increment = original;
      }
      expect(counted).toHaveLength(1);
      expect(counted[0]).toMatchObject({ source: "manual", outcome: "manual_report" });
      for (const [path, word] of [
        [SHARE_TAP_PATH, "sheet"],
        [RECENT_TAP_PATH, "shown"],
        [VIEW_TAP_PATH, "seen"],
      ]) {
        const tap = await wire(path, word, { headers: BROWSER, chunked });
        expect([path, tap.status]).toEqual([path, 202]);
      }
    });
  }

  test("a body of exactly the limit is taken, either way", async () => {
    const full = filled(MAX_REQUEST_BODY_BYTES);
    for (const chunked of [false, true]) {
      const res = await wire("/mcp", full, { headers: JSON_POST, chunked });
      // Not JSON-RPC, so the handler says so: it read the body.
      expect(res.status).toBe(400);
      expect(dechunk(res)).toContain("Invalid Request");
    }
  });
});

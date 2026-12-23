/**
 * How much a request may post, held where the server starts.
 *
 * Real sockets for the per-address answers: Bun refuses a declared length
 * before any handler runs, and a body with no length only exists on the wire.
 * The answers must be the same on the image's Bun and on newer ones.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { FR24_REQUEST_DEADLINE_MS } from "../src/api/flight-verdict";
import { COUNTERS, metrics } from "../src/observability";
import { createApp } from "../src/server/app";
import { arrivalPath } from "../src/server/client-ip";
import { NOTICE_PREFIX } from "../src/server/flight-notice";
import { FLOWN_REPORT_PATH } from "../src/server/flown-report";
import { PASSENGER_PROBE_PATH } from "../src/server/passenger-detect";
import { RECENT_TAP_PATH } from "../src/server/recent-checks";
import {
  BODY_FREE_PIECES,
  BODY_PIECE_BYTES,
  MAX_REQUEST_BODY_BYTES,
  SERVE_OPTIONS,
  sizedBodies,
} from "../src/server/request-body";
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
/**
 * The latest time this file has set the clock to. A refusal's minute runs from
 * the time it was logged, so a test that needs a fresh one moves the clock past
 * every earlier test's, never back: setSystemTime() with no date returns to the
 * real time, and a run whose clock starts faked ahead would land before them.
 */
let fileClock = Date.now();
/** Sets (and holds) the clock `ms` past the latest this file has set or read. */
function clockAhead(ms: number): number {
  fileClock = Math.max(fileClock, Date.now()) + ms;
  setSystemTime(new Date(fileClock));
  return fileClock;
}

const OTHER_ADDRESSES = ["/", "/api/check-flight?flight_number=UA1&date=2026-11-25"];

let server: ReturnType<typeof Bun.serve>;
let app: ReturnType<typeof createApp>;
let reached = 0;

beforeAll(() => {
  app = createApp(makeFreshDb());
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...SERVE_OPTIONS,
    fetch: sizedBodies(
      (req, srv) => {
        reached++;
        return app.dispatch(req, srv);
      },
      { scope: (req) => app.bodyScope(req) }
    ),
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
  /** How many chunks a whole chunked body is cut into; one when left out. */
  pieces?: number;
  /** Leaves out the caller's own "Connection: close", as a proxy's reused connection does. */
  keepAlive?: boolean;
  port?: number;
}

/** One request written byte for byte. `body` is sent whole; `stream` bytes of
 * filler are sent in 64 KB chunks until the server stops taking them; null is
 * a request that brings no body and says nothing of one. */
function wire(
  path: string,
  body: string | { stream: number } | null,
  opts: Post = {}
): Promise<Wire> {
  const { method = "POST", host = UA, headers = {}, chunked = false, keepAlive = false } = opts;
  return new Promise((resolve) => {
    const got: Buffer[] = [];
    let sent = 0;
    const frame = (part: Buffer) =>
      Buffer.concat([Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from("\r\n")]);
    const socket = net.connect(opts.port ?? (server.port as number), "127.0.0.1", async () => {
      const length =
        body === null ? 0 : typeof body === "string" ? Buffer.byteLength(body) : body.stream;
      const lines = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${host}`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        ...(body === null
          ? []
          : [chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${length}`]),
        ...(keepAlive ? [] : ["Connection: close"]),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (body === null) return;
      const write = (part: Buffer) =>
        new Promise<void>((done) => {
          if (socket.destroyed) return done();
          if (socket.write(chunked ? frame(part) : part)) done();
          else socket.once("drain", () => done());
        });
      if (typeof body === "string" && chunked && opts.pieces) {
        const whole = Buffer.from(body);
        const cut = (i: number) => Math.floor((i * length) / (opts.pieces as number));
        const frames: Buffer[] = [];
        for (let i = 0; i < opts.pieces; i++)
          frames.push(frame(whole.subarray(cut(i), cut(i + 1))));
        // One write: the server still reads each chunk as a piece of its own.
        socket.write(Buffer.concat(frames));
        sent = length;
      } else if (typeof body === "string") {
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
    // Nothing after the spread may set an option back.
    expect(serve.split("...SERVE_OPTIONS,")[1]).not.toMatch(
      /maxRequestBodySize|development|idleTimeout/
    );
  });

  test("a 64 KB body limit, and Bun's development mode off whatever NODE_ENV says", () => {
    expect(SERVE_OPTIONS.maxRequestBodySize).toBe(64 * 1024);
    expect(MAX_REQUEST_BODY_BYTES).toBe(64 * 1024);
    expect(SERVE_OPTIONS.development).toBe(false);
  });

  test("a connection outlives the longest wait for a live lookup", () => {
    // Bun may close up to four seconds early, on 1.3.13 and 1.4.5 alike.
    const surelyOpenMs = (SERVE_OPTIONS.idleTimeout - 4) * 1000;
    expect(surelyOpenMs).toBeGreaterThan(FR24_REQUEST_DEADLINE_MS + 5000);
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

describe("a no-length body that arrives in pieces", () => {
  const peer = { requestIP: () => ({ address: "198.51.100.7" }) };
  /** Far larger than any piece below, as a runtime's own read block can be. */
  const BLOCK_BYTES = 256 * 1024;

  /**
   * A body of `count` pieces of `each` bytes, every piece a view on a block
   * of its own. After the last piece the body stays open until `end()`.
   */
  function inPieces(count: number, each: number) {
    const blocks: WeakRef<ArrayBuffer>[] = [];
    let text = "";
    let cancelled = false;
    let end = () => {};
    let allRead = () => {};
    const read = new Promise<void>((resolve) => {
      allRead = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (blocks.length === count) {
          allRead();
          return new Promise<void>((resolve) => {
            end = () => {
              controller.close();
              resolve();
            };
          });
        }
        const block = new ArrayBuffer(BLOCK_BYTES);
        const letter = 97 + (blocks.length % 26);
        blocks.push(new WeakRef(block));
        text += String.fromCharCode(letter).repeat(each);
        controller.enqueue(new Uint8Array(block, 0, each).fill(letter));
      },
      cancel() {
        cancelled = true;
        allRead();
      },
    });
    const request = new Request(`https://${UA}/mcp`, {
      method: "POST",
      headers: { "transfer-encoding": "chunked" },
      body: stream,
      // @ts-expect-error Bun's RequestInit omits the fetch standard's duplex.
      duplex: "half",
    });
    return {
      request,
      read,
      end: () => end(),
      text: () => text,
      made: () => blocks.length,
      cancelled: () => cancelled,
      /** Blocks still alive after a full collection. */
      async held() {
        // A WeakRef keeps its target for the rest of the turn it was made in.
        await new Promise((resolve) => setTimeout(resolve, 0));
        Bun.gc(true);
        return blocks.filter((block) => block.deref() !== undefined).length;
      },
    };
  }

  /** The guard's answer, and the body the app was handed, if it was reached. */
  function through(request: Request) {
    const got: { body: string | null; length: string | null } = { body: null, length: null };
    const guarded = sizedBodies(async (req) => {
      got.length = req.headers.get("content-length");
      got.body = await req.text();
      return new Response("app");
    });
    return { got, answer: Promise.resolve(guarded(request, peer)) };
  }

  test("keeps the bytes and not the blocks they came in, while it is still arriving", async () => {
    // Within the piece rule: every piece brings its own allowance.
    const count = 48;
    const body = inPieces(count, BODY_PIECE_BYTES);
    const { got, answer } = through(body.request);
    await body.read;
    // The stream itself may still hold the piece it handed over last.
    expect(await body.held()).toBeLessThanOrEqual(count / 4);
    expect(got.body).toBeNull();
    body.end();
    expect((await answer).status).toBe(200);
    expect(got.length).toBe(String(count * BODY_PIECE_BYTES));
    expect(got.body).toBe(body.text());
  });

  test("reaches the app whole and in order, however the pieces fall", async () => {
    for (const [count, each] of [
      [1, 1],
      [2, 700],
      [3, 1],
      [BODY_FREE_PIECES, 1],
      [BODY_FREE_PIECES, 3],
      [BODY_FREE_PIECES + 9, BODY_PIECE_BYTES],
      [40, 1500],
    ]) {
      const body = inPieces(count, each);
      const { got, answer } = through(body.request);
      await body.read;
      body.end();
      expect([count, each, (await answer).status]).toEqual([count, each, 200]);
      expect(got.length).toBe(String(count * each));
      expect(got.body).toBe(body.text());
    }
  });

  test("is refused once it is cut finer than its size allows, and read no further", async () => {
    for (const [count, each] of [
      [BODY_FREE_PIECES + 1, 1],
      [4 * BODY_FREE_PIECES, 1],
      [4 * BODY_FREE_PIECES, 0],
      [8 * BODY_FREE_PIECES, BODY_PIECE_BYTES / 8],
    ]) {
      const body = inPieces(count, each);
      const { got, answer } = through(body.request);
      // Not refused, every piece is read and the body waits to be ended.
      await Promise.race([answer, body.read]);
      body.end();
      const res = await answer;
      expect([count, each, res.status]).toEqual([count, each, 411]);
      expect(await res.text()).toBe("Length Required");
      expect(res.headers.get("connection")).toBe("close");
      expect(got.body).toBeNull();
      expect(body.cancelled()).toBe(true);
      // The first piece past the rule is the last one read: at most one more
      // is waiting in the stream.
      const allowed = Math.floor(
        BODY_FREE_PIECES / (1 - Math.min(each, BODY_PIECE_BYTES - 1) / BODY_PIECE_BYTES)
      );
      expect(body.made()).toBeLessThanOrEqual(Math.min(count, allowed + 2));
    }
    // The rule is far above our callers' one or two pieces and far below a
    // piece a byte: a full-size body in pieces of a network packet passes.
    expect(BODY_FREE_PIECES).toBeGreaterThanOrEqual(8);
    expect(BODY_FREE_PIECES).toBeLessThanOrEqual(32);
    expect(BODY_PIECE_BYTES).toBeGreaterThanOrEqual(512);
    expect(BODY_PIECE_BYTES).toBeLessThanOrEqual(1400);
  });

  test("on a real socket: a few pieces are taken, a body in shreds is not", async () => {
    const call = rpc("tools/list");
    const few = await wire("/mcp", call, {
      headers: JSON_POST,
      chunked: true,
      pieces: BODY_FREE_PIECES / 2,
    });
    expect(few.status).toBe(200);
    expect(JSON.parse(dechunk(few)).result.tools.length).toBeGreaterThanOrEqual(5);

    const before = reached;
    for (const keepAlive of [false, true]) {
      const shreds = await wire("/mcp", call, {
        headers: JSON_POST,
        chunked: true,
        pieces: Buffer.byteLength(call),
        keepAlive,
      });
      expect(shreds.status).toBe(411);
    }
    expect(reached).toBe(before);
    // With a length the same body is no business of the piece rule.
    expect((await wire("/mcp", call, { headers: JSON_POST })).status).toBe(200);
  });

  test("keeps its method on the way to the app", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      let seen: string | null = null;
      const guarded = sizedBodies((req) => {
        seen = req.method;
        return new Response("app");
      });
      await guarded(
        new Request(`https://${UA}/`, {
          method,
          headers: { "transfer-encoding": "chunked" },
          body: "{}",
        }),
        peer
      );
      expect(seen).toBe(method);
    }
  });
});

describe("requests that bring no body pass the guard as they came", () => {
  const GOOGLE_FLIGHTS = "https://www.google.com";
  const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

  /** Sent with no Content-Length and no Transfer-Encoding at all. */
  async function bare(method: string, path: string, opts: Post = {}) {
    const before = reached;
    const res = await wire(path, null, { ...opts, method });
    return { res, reached: reached - before };
  }
  const header = (w: Wire, name: string) =>
    new RegExp(`^${name}: (.*)$`, "im").exec(w.head)?.[1] ?? null;

  for (const [what, host, path, origin, asks] of [
    ["Google Flights, check-flight", UA, "/api/check-flight", GOOGLE_FLIGHTS, "GET"],
    ["the extension, check-flight", UA, "/api/check-flight", EXTENSION, "GET"],
    ["the extension, check-any-flight", HUB, "/api/check-any-flight", EXTENSION, "GET"],
    ["a browser MCP client", UA, "/mcp", "https://client.example", "POST"],
  ]) {
    test(`a preflight from ${what} is answered with the CORS headers`, async () => {
      const { res, reached: reachedBy } = await bare("OPTIONS", path, {
        host,
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": asks,
          "Access-Control-Request-Headers": "content-type",
        },
      });
      expect(res.status).toBe(204);
      expect(reachedBy).toBe(1);
      expect(header(res, "access-control-allow-origin")).toBe("*");
      expect(header(res, "access-control-allow-methods")).toContain(asks);
      expect(header(res, "access-control-allow-headers")?.toLowerCase()).toContain("content-type");
    });
  }

  test("a preflight on a kept-open connection, as a browser sends it", async () => {
    const { res, reached: reachedBy } = await bare("OPTIONS", "/api/check-flight", {
      keepAlive: true,
      headers: { Origin: GOOGLE_FLIGHTS, "Access-Control-Request-Method": "GET" },
    });
    expect(res.status).toBe(204);
    expect(reachedBy).toBe(1);
    expect(header(res, "access-control-allow-origin")).toBe("*");
  });

  test("the reads and the bodiless posts our callers send reach the app", async () => {
    const check = "/api/check-flight?flight_number=UA1&date=2026-11-25";
    for (const [method, path, status, headers] of [
      ["GET", check, 200, { Origin: GOOGLE_FLIGHTS }],
      ["GET", "/", 200, {}],
      ["HEAD", "/", 200, {}],
      // An MCP client's stream attempt and its session's end.
      ["GET", "/mcp", 405, { Accept: "text/event-stream" }],
      ["DELETE", "/mcp", 405, {}],
      ["POST", SHARE_TAP_PATH, 202, BROWSER],
      ["POST", SHARE_TAP_PATH, 202, { ...BROWSER, "Content-Length": "0" }],
      ["POST", "/mcp", 400, { ...JSON_POST, "Content-Length": "0" }],
    ] as const) {
      const { res, reached: reachedBy } = await bare(method, path, { headers });
      expect([method, path, res.status]).toEqual([method, path, status]);
      expect([method, path, reachedBy]).toEqual([method, path, 1]);
    }
    const { res } = await bare("GET", check, { headers: { Origin: GOOGLE_FLIGHTS } });
    expect(header(res, "access-control-allow-origin")).toBe("*");
    expect(JSON.parse(dechunk(res))).toHaveProperty("hasStarlink");
  });
});

describe("what the guard writes to the log", () => {
  const peer = { requestIP: () => ({ address: "198.51.100.7" }) };

  test("a burst of refusals is one line a minute, with a count of the rest", async () => {
    const lines: unknown[] = [];
    const err = spyOn(console, "error").mockImplementation((line: unknown) => {
      try {
        const record = JSON.parse(String(line));
        if (record.message === "request body refused") lines.push(record.data);
      } catch {
        // Not a log record.
      }
    });
    const guarded = sizedBodies(() => new Response("app"));
    const refused = async () =>
      (
        await guarded(
          new Request(`https://${UA}/`, { headers: { "transfer-encoding": "chunked" } }),
          peer
        )
      ).status;
    try {
      // Clear of any refusal an earlier test in this file logged.
      clockAhead(10 * 60_000);
      for (let i = 0; i < 25; i++) expect(await refused()).toBe(411);
      expect(lines).toHaveLength(1);
      clockAhead(59_000);
      expect(await refused()).toBe(411);
      expect(lines).toHaveLength(1);
      clockAhead(2_000);
      expect(await refused()).toBe(411);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toEqual({
        status: 411,
        reason: "bodiless",
        address_group: "direct",
        route: "unmatched",
        suppressed: 25,
      });
    } finally {
      setSystemTime();
      err.mockRestore();
    }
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

describe("what the guard counts", () => {
  type Counted = Record<string, string | number>;

  /** Every http.body_unsized (and, beside it, http.request) emitted while `run` runs. */
  async function counting<T>(run: () => Promise<T>) {
    const unsized: Counted[] = [];
    const requests: Counted[] = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === COUNTERS.HTTP_BODY_UNSIZED) unsized.push({ ...tags });
      if (name === COUNTERS.HTTP_REQUEST) requests.push({ ...tags });
      original(name, tags);
    };
    try {
      return { result: await run(), unsized, requests };
    } finally {
      metrics.increment = original;
    }
  }

  const chunkedPost = (path: string, body: BodyInit, method = "POST", host = UA) =>
    new Request(`https://${host}${path}`, {
      method,
      headers: { host, "transfer-encoding": "chunked", "user-agent": "Claude-User" },
      body,
      // @ts-expect-error Bun's RequestInit omits the fetch standard's duplex.
      duplex: "half",
    });

  const at = (address: string | null, forwarded?: string) => ({
    peer: { requestIP: () => (address === null ? null : { address }) },
    forwarded,
  });

  test("server.ts hands the guard the app's own route and site", () => {
    const src = readFileSync(join(ROOT, "server.ts"), "utf8");
    expect(src).toContain("scope: app.bodyScope,");
  });

  test("a no-length post the app takes is counted once, as passed, with the route http.request gives it", async () => {
    const { result, unsized, requests } = await counting(() =>
      wire("/mcp", rpc("tools/list"), { headers: JSON_POST, chunked: true })
    );
    expect(result.status).toBe(200);
    expect(unsized).toEqual([
      {
        outcome: "passed",
        route: "/mcp",
        method: "POST",
        tenant: "UA",
        airline: "united",
        client_class: "unknown",
        address_group: "local",
      },
    ]);
    const mcp = requests.filter((t) => t.route === "/mcp");
    expect(mcp).toHaveLength(1);
    expect(mcp[0]).toMatchObject({ method: "POST", tenant: "UA", airline: "united" });
  });

  test("a passed post carries the client tags http.request gives it", async () => {
    const agents: Array<[string, Counted, string?]> = [
      ["Claude-User", { client_class: "claude", fetch_purpose: "person" }],
      ["GPTBot/1.2", { client_class: "gptbot", fetch_purpose: "training" }],
      ["OAI-SearchBot/1.0", { client_class: "gptbot", fetch_purpose: "index" }],
      ["curl/8.5.0", { client_class: "bot" }],
      ["curl/8.5.0", { client_class: "extension", ext_version: "2.1" }, "?client=ext-2.1.0"],
    ];
    for (const [agent, client, query = ""] of agents) {
      const { result, unsized, requests } = await counting(() =>
        wire(`/mcp${query}`, rpc("tools/list"), {
          headers: { ...JSON_POST, "user-agent": agent },
          chunked: true,
        })
      );
      expect([agent, result.status]).toEqual([agent, 200]);
      expect(unsized).toHaveLength(1);
      const mcp = requests.filter((t) => t.route === "/mcp");
      expect(mcp).toHaveLength(1);
      const pick = (t: Counted) =>
        Object.fromEntries(
          ["client_class", "ext_version", "fetch_purpose"]
            .filter((k) => k in t)
            .map((k) => [k, t[k]])
        );
      expect([agent, pick(unsized[0])]).toEqual([agent, client]);
      expect([agent, pick(unsized[0])]).toEqual([agent, pick(mcp[0])]);
    }
  });

  test("a post that states its length is not counted here", async () => {
    const { result, unsized } = await counting(() =>
      wire("/mcp", rpc("tools/list"), { headers: JSON_POST })
    );
    expect(result.status).toBe(200);
    expect(unsized).toEqual([]);
  });

  test("each refusal on a real socket is counted by reason, route and address group", async () => {
    const shredded = await counting(() =>
      wire("/mcp", "x".repeat(BODY_FREE_PIECES + 1), {
        headers: JSON_POST,
        chunked: true,
        pieces: BODY_FREE_PIECES + 1,
      })
    );
    expect(shredded.result.status).toBe(411);
    const over = await counting(() =>
      wire(PASSENGER_PROBE_PATH, { stream: 2 * MB }, { headers: JSON_POST, chunked: true })
    );
    expect(over.result.status).toBe(413);
    const bodiless = await counting(() =>
      wire("/", "", { method: "GET", host: HUB, chunked: true })
    );
    expect(bodiless.result.status).toBe(411);
    expect([...shredded.unsized, ...over.unsized, ...bodiless.unsized]).toEqual([
      expect.objectContaining({ outcome: "shredded", route: "/mcp", address_group: "local" }),
      expect.objectContaining({
        outcome: "over",
        route: PASSENGER_PROBE_PATH,
        method: "POST",
        address_group: "local",
      }),
      expect.objectContaining({
        outcome: "bodiless",
        route: "/",
        method: "GET",
        tenant: "ALL",
        airline: "all",
        address_group: "local",
      }),
    ]);
    // A refusal never reaches the app, so nothing else counts it.
    for (const run of [shredded, over, bodiless]) expect(run.requests).toEqual([]);
  });

  test("every reason, in process, with the same answer as an uncounted guard", async () => {
    const failing = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("reset"));
        },
      });
    const finerThanAllowed = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i <= BODY_FREE_PIECES; i++) controller.enqueue(new Uint8Array([0x61]));
          controller.close();
        },
      });
    const cases: Array<[string, string, () => Request]> = [
      ["passed", "/mcp", () => chunkedPost("/mcp", rpc("tools/list"))],
      [
        "bodiless",
        "/",
        () =>
          new Request(`https://${UA}/`, { headers: { host: UA, "transfer-encoding": "chunked" } }),
      ],
      ["over", "/mcp", () => chunkedPost("/mcp", "x".repeat(2048))],
      ["shredded", "/mcp", () => chunkedPost("/mcp", finerThanAllowed())],
      ["broken", "/mcp", () => chunkedPost("/mcp", failing())],
    ];
    const { peer } = at("198.51.100.7");
    const reply = () => new Response("app");
    // No method fails Bun 1.4's Request constructor, so a refusal is stood in.
    const RealRequest = globalThis.Request;
    class RefusingRequest extends RealRequest {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        if (init?.method === "TRACE") throw new TypeError("method");
        super(input, init);
      }
    }
    cases.push([
      "unbuildable",
      "/mcp",
      () => {
        const req = chunkedPost("/mcp", "{}");
        globalThis.Request = RefusingRequest as typeof Request;
        return Object.defineProperty(req, "method", { value: "TRACE" });
      },
    ]);
    for (const [reason, route, request] of cases) {
      const max = reason === "over" ? 1024 : MAX_REQUEST_BODY_BYTES;
      let plain: Response;
      let run: Awaited<ReturnType<typeof counting<Response>>>;
      try {
        plain = await sizedBodies(reply, { max })(request(), peer);
        run = await counting(async () =>
          sizedBodies(reply, { max, scope: appScope })(request(), peer)
        );
      } finally {
        globalThis.Request = RealRequest;
      }
      const { result: counted, unsized } = run;
      expect([reason, counted.status]).toEqual([reason, plain.status]);
      expect([...counted.headers.entries()]).toEqual([...plain.headers.entries()]);
      expect(await counted.text()).toBe(await plain.text());
      expect(unsized).toEqual([
        {
          outcome: reason,
          route,
          method: reason === "bodiless" ? "GET" : reason === "unbuildable" ? "OTHER" : "POST",
          tenant: "UA",
          airline: "united",
          ...(reason === "bodiless"
            ? { client_class: "unknown" }
            : { client_class: "claude", fetch_purpose: "person" }),
          address_group: "direct",
        },
      ]);
    }
  });

  test("the address leaves only as its arrival path", () => {
    const cases: Array<[ReturnType<typeof at>, string]> = [
      [at("172.64.1.1"), "cloudflare"],
      [at("2606:4700::1"), "cloudflare"],
      [at("127.0.0.1", "172.64.1.1"), "cloudflare"],
      [at("10.0.1.5", "198.51.100.7, 172.64.1.1"), "cloudflare"],
      [at("127.0.0.1"), "local"],
      [at("10.0.1.5", "10.0.1.1"), "local"],
      [at("127.0.0.1", "198.51.100.7, 10.0.1.1"), "local"],
      [at("::ffff:10.0.1.5"), "no_hop"],
      [at("198.51.100.7"), "direct"],
      [at("10.0.1.5", "198.51.100.7"), "direct"],
      [at(null), "no_peer"],
    ];
    for (const [{ peer, forwarded }, group] of cases) {
      const req = new Request(`https://${UA}/mcp`, {
        headers: {
          ...(forwarded ? { "x-forwarded-for": forwarded } : {}),
          // A caller can write this; the group never trusts it.
          "cf-connecting-ip": "203.0.113.9",
        },
      });
      expect([forwarded, arrivalPath(req, peer)]).toEqual([forwarded, group]);
    }
  });

  test("the route and site are the ones http.request tags the same request with", async () => {
    for (const host of [UA, HUB, "not-a-site-of-ours.example"]) {
      for (const path of [...POST_ADDRESSES, ...OTHER_ADDRESSES.map((p) => p.split("?")[0])]) {
        const scope = app.bodyScope(new Request(`https://${host}${path}`, { headers: { host } }));
        expect(app.routeTags).toContain(scope.route);
        const { requests } = await counting(() =>
          app.dispatch(
            new Request(`https://${host}${path}`, {
              method: "POST",
              headers: { host, "content-type": "application/json" },
              body: "{}",
            })
          )
        );
        if (requests.length === 0) {
          // An unknown host (421) and the /mcp.com alias answer before http.request.
          const known = host === UA || host === HUB;
          expect([host, path, !known || scope.route === "unmatched"]).toEqual([host, path, true]);
          continue;
        }
        expect([path, scope]).toEqual([
          path,
          { route: requests[0].route, tenant: requests[0].tenant, airline: requests[0].airline },
        ]);
      }
    }
    expect(app.bodyScope(new Request("https://not-a-site-of-ours.example/mcp"))).toEqual({
      route: "/mcp",
      tenant: "unknown",
      airline: "unknown",
    });
  });

  test("a scope that throws changes no answer", async () => {
    const res = await sizedBodies(() => new Response("app"), {
      scope: () => {
        throw new Error("boom");
      },
    })(chunkedPost("/mcp", "{}"), at("198.51.100.7").peer);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("app");
  });

  test("the refusal's log line names the reason, route and group, never the address", async () => {
    const lines: string[] = [];
    const err = spyOn(console, "error").mockImplementation((line: unknown) => {
      if (String(line).includes("request body refused")) lines.push(String(line));
    });
    try {
      clockAhead(30 * 60_000);
      const guarded = sizedBodies(() => new Response("app"), {
        max: 1024,
        scope: appScope,
      });
      for (const address of ["198.51.100.7", "172.64.1.1"]) {
        const res = await guarded(chunkedPost("/mcp", "x".repeat(2048)), at(address).peer);
        expect(res.status).toBe(413);
      }
    } finally {
      setSystemTime();
      err.mockRestore();
    }
    // One kind of caller's burst can't hide another's first refusal.
    // `suppressed` counts this file's earlier refusals of the same kind.
    expect(lines.map((l) => JSON.parse(l).data)).toEqual([
      {
        status: 413,
        reason: "over",
        address_group: "direct",
        route: "/mcp",
        suppressed: expect.any(Number),
      },
      {
        status: 413,
        reason: "over",
        address_group: "cloudflare",
        route: "/mcp",
        suppressed: expect.any(Number),
      },
    ]);
    for (const line of lines) {
      expect(line).not.toContain("198.51.100.7");
      expect(line).not.toContain("172.64.1.1");
    }
  });
});

function appScope(req: Request) {
  return app.bodyScope(req);
}

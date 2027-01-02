/** One caller's requests are started in turn, with other callers' in between. */
import { describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { COUNTERS, metrics } from "../src/observability";
import { createApp } from "../src/server/app";
import { createCallerTurns } from "../src/server/caller-turns";
import { type SocketPeer, capNetwork } from "../src/server/client-ip";
import { sleep } from "../src/utils/sleep";
import { openSnapshot, req } from "./helpers";

const HOST = SITES.united.canonicalHost;
const from = (address: string): SocketPeer => ({ requestIP: () => ({ address }) });

describe("one caller's requests take turns", () => {
  test("another caller is answered while a batch is still in line", async () => {
    const app = createApp(openSnapshot());
    const done: string[] = [];
    const ask = async (who: string, address: string) => {
      const res = await app.dispatch(req("/how-to-check", HOST), from(address));
      await res.text();
      done.push(who);
      return res.status;
    };
    const batch = Array.from({ length: 60 }, () => ask("batch", "198.51.100.1"));
    await sleep(0);
    const other = ask("other", "198.51.100.2");
    expect(new Set(await Promise.all([...batch, other]))).toEqual(new Set([200]));
    expect(done).toHaveLength(61);
    expect(done.indexOf("other")).toBeLessThan(30);
  });

  test("a caller who hangs up while in line costs no answer; what it posts is still taken", async () => {
    const app = createApp(openSnapshot());
    const statuses: unknown[] = [];
    const counted = spyOn(metrics, "increment").mockImplementation((name, tags) => {
      if (name === COUNTERS.HTTP_REQUEST) statuses.push([tags?.method, tags?.status_code]);
    });
    try {
      const hangUp = new AbortController();
      const send = (path: string, init: RequestInit = {}) =>
        app.dispatch(req(path, HOST, { ...init, signal: hangUp.signal }), from("198.51.100.3"));
      const all = [
        send("/how-to-check"),
        send("/how-to-check"),
        send("/how-to-check", { method: "HEAD" }),
        send("/api/passenger-probe", { method: "POST", body: "{}" }),
      ];
      hangUp.abort();
      // The first had started before the caller left.
      expect((await Promise.all(all)).map((r) => r.status)).toEqual([200, 499, 499, 202]);
      expect(statuses).toHaveLength(4);
      expect(statuses).toContainEqual(["GET", 499]);
      expect(statuses).toContainEqual(["POST", 202]);
      const next = await app.dispatch(req("/how-to-check", HOST), from("198.51.100.3"));
      expect(next.status).toBe(200);
    } finally {
      counted.mockRestore();
    }
  });

  test("a caller with nothing in line starts at once, and only its own wait", async () => {
    const turns = createCallerTurns();
    expect(turns("a")).toBeUndefined();
    const second = turns("a");
    expect(second).toBeInstanceOf(Promise);
    expect(turns("b")).toBeUndefined();
    await second;
    await sleep(20);
    expect(turns("a")).toBeUndefined();
  });

  test("a turn takes no timer's millisecond", async () => {
    const turns = createCallerTurns();
    const started = performance.now();
    await Promise.all(Array.from({ length: 2000 }, () => turns("a")));
    // With a timer for each turn this would be over two seconds.
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a network is an IPv4 address or an IPv6 /48", () => {
    expect(capNetwork("2001:470:abcd:1::1")).toBe(capNetwork("2001:470:abcd:ffff::1"));
    expect(capNetwork("2001:470:abce::1")).not.toBe(capNetwork("2001:470:abcd::1"));
    expect(capNetwork("198.51.100.7")).not.toBe(capNetwork("198.51.100.8"));
    expect(capNetwork("::ffff:198.51.100.7")).toBe(capNetwork("198.51.100.7"));
    expect(capNetwork("64:ff9b::c633:6407")).not.toBe(capNetwork("64:ff9b::c633:6408"));
  });

  test("a request that waits on an outside answer doesn't hold the next one", async () => {
    const turns = createCallerTurns();
    const started: number[] = [];
    const slow = async (i: number) => {
      await turns("a");
      started.push(i);
      await sleep(200);
    };
    const all = [1, 2, 3].map(slow);
    await sleep(100);
    expect(started).toEqual([1, 2, 3]);
    await Promise.all(all);
  });
});

/**
 * The `method` tag on the request counters: the seven methods the site
 * answers or a browser sends, as sent, and OTHER for the rest. Bun hands a
 * handler about thirty more (PROPFIND, PURGE, MKCOL…), which went out raw.
 * What this pins: the set stays closed, GET is still GET, so every saved
 * query on `method:get` reads as before, and no response changes with it.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { COUNTERS, metrics, normalizeHttpMethod } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const app = createApp(openSnapshot());

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

function captureIncrements() {
  const calls: Array<{ name: string; tags: Record<string, unknown> }> = [];
  const original = metrics.increment;
  metrics.increment = (name, tags) => {
    calls.push({ name, tags: (tags ?? {}) as Record<string, unknown> });
    original(name, tags);
  };
  restore = () => {
    metrics.increment = original;
  };
  return calls;
}

describe("normalizeHttpMethod", () => {
  test("the seven common methods pass as sent", () => {
    for (const m of ["GET", "HEAD", "POST", "OPTIONS", "PUT", "PATCH", "DELETE"]) {
      expect(normalizeHttpMethod(m)).toBe(m);
    }
  });

  test("anything else is OTHER", () => {
    for (const m of [
      "PROPFIND",
      "PURGE",
      "MKCOL",
      "TRACE",
      "CONNECT",
      "M-SEARCH",
      "get",
      "",
      null,
    ]) {
      expect(normalizeHttpMethod(m), String(m)).toBe("OTHER");
    }
  });
});

describe("the request counter", () => {
  const methodOf = async (method: string) => {
    const calls = captureIncrements();
    const res = await app.dispatch(req("/", UA_HOST, { method }));
    const counted = calls.filter((c) => c.name === COUNTERS.HTTP_REQUEST);
    expect(counted, method).toHaveLength(1);
    return { status: res.status, tag: counted[0].tags.method };
  };

  test("a GET is counted as GET", async () => {
    expect((await methodOf("GET")).tag).toBe("GET");
  });

  test("a scanner's method is counted as OTHER, and answered as before", async () => {
    for (const m of ["PROPFIND", "PURGE"]) {
      const { status, tag } = await methodOf(m);
      expect(tag, m).toBe("OTHER");
      expect(status, m).toBe(405);
    }
  });
});

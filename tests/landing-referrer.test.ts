/**
 * `starlink.landing.referrer`: which site sent an arrival classed "other".
 * What this pins: it fires beside every `landing` with `source:other` and
 * beside no other; `referrer` is a registrable domain, an Android package or a
 * fixed word, never a subdomain, path or query; a domain is named only from
 * its second arrival and only while the slots last; and `landing` itself and
 * every response are unchanged.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FETCH_DESTS,
  REFERRING_SITE_SLOTS,
  ReferringSiteSlots,
  classifyActivation,
  classifyFetchDest,
  classifyReferringSite,
  metrics,
  registrableDomain,
} from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const CHROME_UA = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128 Safari/537.36";
const browser = { "User-Agent": CHROME_UA, "cf-ipcountry": "US" };

const db = openSnapshot();
const app = createApp(db);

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

function referrerOf(headers: Record<string, string>, path = "/fleet"): string {
  const slots = new ReferringSiteSlots();
  const r = new Request(`https://${UA_HOST}${path}`, { headers });
  const url = new URL(r.url);
  classifyReferringSite(r, url, slots);
  return classifyReferringSite(r, url, slots);
}

describe("registrableDomain", () => {
  test("cuts a host to the name its owner registered", () => {
    const cases: Array<[string, string]> = [
      ["example.com", "example.com"],
      ["www.example.com", "example.com"],
      ["a.b.forum.example.com", "example.com"],
      ["EXAMPLE.COM.", "example.com"],
      ["forum.example.co.uk", "example.co.uk"],
      ["www.example.com.au", "example.com.au"],
      ["news.example.de", "example.de"],
      ["someone.github.io", "someone.github.io"],
      ["deep.someone.github.io", "someone.github.io"],
      ["my-board.vercel.app", "my-board.vercel.app"],
      ["xn--bcher-kva.example", "xn--bcher-kva.example"],
      ["10.0.0.1", "ip"],
      ["[::1]", "ip"],
      ["localhost", "invalid"],
      ["github.io", "invalid"],
      ["co.uk", "invalid"],
      ["bad_host.com", "invalid"],
      ["-x.com", "invalid"],
      ["", "invalid"],
    ];
    for (const [host, want] of cases) expect(registrableDomain(host), host).toBe(want);
  });
});

describe("classifyReferringSite", () => {
  test("names the referring site, never its path, query or subdomain", () => {
    expect(
      referrerOf({ Referer: "https://forum.example.co.uk/thread/123-n12345?user=jane#post9" })
    ).toBe("example.co.uk");
    expect(referrerOf({ Origin: "https://board.example.org" })).toBe("example.org");
    expect(referrerOf({ Referer: "https://a.example.com/x", Origin: "https://other.org" })).toBe(
      "example.com"
    );
    expect(referrerOf({ Referer: "android-app://com.example.chat/" })).toBe(
      "android/com.example.chat"
    );
  });

  test("an arrival with no referrer reads a fixed word", () => {
    expect(referrerOf({ "Sec-Fetch-Site": "cross-site" })).toBe("none");
    expect(referrerOf({ Referer: "null" })).toBe("none");
    expect(referrerOf({}, "/fleet?utm_source=newsletter-x")).toBe("utm");
    expect(referrerOf({ Referer: "https://192.168.1.4/page" })).toBe("ip");
    expect(referrerOf({ Referer: "not a url" })).toBe("invalid");
    expect(referrerOf({ Referer: "ftp://files.example.com/a" })).toBe("invalid");
    expect(referrerOf({ Referer: "android-app://Not A Package/" })).toBe("invalid");
  });

  test("a domain is named from its second arrival, and only while slots last", () => {
    const slots = new ReferringSiteSlots(2);
    const from = (domain: string) => {
      const r = new Request(`https://${UA_HOST}/fleet`, {
        headers: { Referer: `https://www.${domain}/a` },
      });
      return classifyReferringSite(r, new URL(r.url), slots);
    };
    expect(from("one.com")).toBe("unlisted");
    expect(from("one.com")).toBe("one.com");
    expect(from("one.com")).toBe("one.com");
    expect(from("two.com")).toBe("unlisted");
    expect(from("two.com")).toBe("two.com");
    expect(from("three.com")).toBe("unlisted");
    expect(from("three.com")).toBe("unlisted");
    expect(from("one.com")).toBe("one.com");
    expect(slots.normalize("three.com")).toBe("unlisted");
    expect(slots.normalize("none")).toBe("none");
    expect(slots.normalize(undefined)).toBe("unlisted");
  });

  test("the process's slots hold the cardinality budget", () => {
    expect(REFERRING_SITE_SLOTS).toBeLessThanOrEqual(20);
    const slots = new ReferringSiteSlots();
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      for (let k = 0; k < 2; k++) {
        const r = new Request(`https://${UA_HOST}/`, {
          headers: { Referer: `https://site${i}.example${i}.com/p` },
        });
        seen.add(classifyReferringSite(r, new URL(r.url), slots));
      }
    }
    expect(seen.size).toBe(REFERRING_SITE_SLOTS + 1);
    expect(seen.has("unlisted")).toBe(true);
  });
});

describe("classifyFetchDest and classifyActivation", () => {
  const with_ = (headers: Record<string, string>) =>
    new Request(`https://${UA_HOST}/fleet`, { headers });

  test("say what the page was loaded into, and whether a person started it", () => {
    expect(classifyFetchDest(with_({ "Sec-Fetch-Dest": "document" }))).toBe("document");
    expect(classifyFetchDest(with_({ "Sec-Fetch-Dest": "iframe" }))).toBe("iframe");
    expect(classifyFetchDest(with_({ "Sec-Fetch-Dest": "frame" }))).toBe("iframe");
    expect(classifyFetchDest(with_({ "Sec-Fetch-Dest": "empty" }))).toBe("empty");
    expect(classifyFetchDest(with_({ "Sec-Fetch-Dest": "object" }))).toBe("other");
    expect(classifyFetchDest(with_({ "Sec-Fetch-Dest": "x".repeat(500) }))).toBe("other");
    expect(classifyFetchDest(with_({}))).toBe("none");
    expect(classifyActivation(with_({ "Sec-Fetch-User": "?1" }))).toBe("yes");
    expect(classifyActivation(with_({ "Sec-Fetch-User": "?0" }))).toBe("no");
    expect(classifyActivation(with_({}))).toBe("no");
  });
});

describe("starlink.landing.referrer", () => {
  test("fires beside every other-source landing and no other", async () => {
    const calls = captureIncrements();
    const cases: Array<[string, Record<string, string>]> = [
      [
        "/fleet",
        {
          ...browser,
          Referer: "https://www.zz-site-a.com/thread/42?q=1",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-User": "?1",
        },
      ],
      [
        "/fleet",
        { ...browser, Referer: "https://forum.zz-site-a.com/other", "Sec-Fetch-Dest": "iframe" },
      ],
      ["/fleet", { ...browser, "Sec-Fetch-Site": "cross-site" }],
      ["/", { ...browser, Referer: "https://www.google.com/" }],
      ["/fleet", { ...browser, Referer: "https://www.reddit.com/" }],
      ["/fleet", { ...browser, "Sec-Fetch-Site": "same-origin" }],
      ["/fleet", { ...browser, "Sec-Fetch-Site": "none" }],
      ["/api/fleet-summary", { ...browser, Referer: "https://www.zz-site-a.com/" }],
    ];
    for (const [path, headers] of cases) await app.dispatch(req(path, UA_HOST, { headers }));

    const landings = calls.filter((c) => c.name === "landing");
    const referred = calls.filter((c) => c.name === "landing.referrer");
    expect(landings.filter((c) => c.tags.source === "other").length).toBe(3);
    expect(referred.length).toBe(3);
    for (const { tags } of referred) {
      expect(Object.keys(tags).sort()).toEqual(
        ["activated", "airline", "dest", "family", "market", "page", "referrer", "tenant"].sort()
      );
      expect(FETCH_DESTS as readonly string[]).toContain(String(tags.dest));
      expect(["yes", "no"]).toContain(String(tags.activated));
      expect(tags.family).toBe("/fleet");
      expect(tags.page).toBe("index");
      expect(tags.tenant).toBe("UA");
      for (const piece of ["thread", "42", "q=1", "www.", "forum."]) {
        expect(String(tags.referrer).includes(piece), `${tags.referrer} carries ${piece}`).toBe(
          false
        );
      }
    }
    const other = landings.filter((c) => c.tags.source === "other");
    referred.forEach((c, i) => expect(c.tags.market).toBe(other[i].tags.market));
    // The app's slots are the process's, shared with every other test file:
    // the second arrival is named unless earlier files filled them.
    const [first, second, third] = referred.map((c) => c.tags.referrer);
    expect(first).toBe("unlisted");
    expect(["zz-site-a.com", "unlisted"]).toContain(String(second));
    expect(third).toBe("none");
    expect(referred.map((c) => [c.tags.dest, c.tags.activated])).toEqual([
      ["document", "yes"],
      ["iframe", "no"],
      ["none", "no"],
    ]);
  });

  test("landing keeps its six tags, and no response changes", async () => {
    const calls = captureIncrements();
    const plain = await app.dispatch(req("/methodology", UA_HOST, { headers: browser }));
    const referred = await app.dispatch(
      req("/methodology", UA_HOST, {
        headers: { ...browser, Referer: "https://www.zz-site-b.com/x" },
      })
    );
    expect(referred.status).toBe(plain.status);
    expect([...referred.headers].sort()).toEqual([...plain.headers].sort());
    const landing = calls.find((c) => c.name === "landing");
    expect(Object.keys(landing?.tags ?? {}).sort()).toEqual(
      ["airline", "family", "market", "page", "source", "tenant"].sort()
    );
  });
});

describe("the observability doc", () => {
  const doc = readFileSync(join(import.meta.dir, "..", "docs", "OBSERVABILITY.md"), "utf8");

  test("lists the counter and its words", () => {
    expect(doc).toContain("| `starlink.landing.referrer` |");
    for (const word of ["none", "utm", "ip", "invalid", "unlisted"]) {
      expect(doc).toContain(`\`${word}\``);
    }
    expect(doc).toContain(`one of ${REFERRING_SITE_SLOTS} slots per process`);
  });
});

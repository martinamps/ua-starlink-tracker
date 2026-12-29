/** A path longer than any of ours gets 414, and nothing on our pages builds one. */

import { describe, expect, test } from "bun:test";
import { flightInputRules } from "../src/airlines/flight-number";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { permalinkFor } from "../src/client/flight-search";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { MAX_PATH_CHARS, createApp, noJsPermalink } from "../src/server/app";
import { makeFreshDb } from "./helpers";

const app = createApp(makeFreshDb());
const UNITED = SITES.united.canonicalHost;
const HOSTS = [UNITED, `www.${UNITED}`, SITES.airline.canonicalHost];
const get = (host: string, path: string, method = "GET") =>
  app.dispatch(new Request(`https://${host}${path}`, { method, headers: { host } }));
/** A path of exactly `chars` characters. */
const pathOf = (chars: number, start = "/") => start + "a".repeat(chars - start.length);

describe("a path over the limit", () => {
  test("gets 414 on every host, whatever the page or method", async () => {
    for (const host of HOSTS) {
      for (const start of ["/", "/fleet/", "/check-flight/", "/api/"]) {
        for (const method of ["GET", "HEAD", "POST"]) {
          const res = await get(host, pathOf(MAX_PATH_CHARS + 1, start), method);
          expect(res.status, `${method} ${host}${start}`).toBe(414);
          expect(res.headers.get("cache-control")).toBe("no-store");
          expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        }
      }
    }
  });

  test("is counted like any other request, under no route of its own", async () => {
    const seen: unknown[] = [];
    const real = metrics.increment;
    metrics.increment = ((name: string, tags: unknown) => {
      if (name === COUNTERS.HTTP_REQUEST) seen.push(tags);
    }) as typeof metrics.increment;
    try {
      await get(UNITED, pathOf(MAX_PATH_CHARS + 1));
    } finally {
      metrics.increment = real;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ route: "unmatched", status_code: 414 });
  });
});

test("a path at the limit is still answered, and a long query is no long path", async () => {
  expect((await get(UNITED, pathOf(MAX_PATH_CHARS))).status).toBe(404);
  expect((await get(UNITED, `/robots.txt?x=${"a".repeat(4000)}`)).status).toBe(200);
});

describe("a long text in the flight box", () => {
  const rules = flightInputRules(AIRLINES.UA);
  const EMAIL = "Thank you for booking with us. Your trip to Denver is below. ".repeat(100);
  const links = (typed: string) => [
    permalinkFor(rules, typed, "2026-12-29"),
    noJsPermalink(AIRLINES.UA, new URLSearchParams({ flight_number: typed, date: "2026-12-29" })),
  ];

  test("still opens the page that says it isn't a flight number", async () => {
    for (const link of links(EMAIL)) {
      const res = await get(UNITED, link);
      expect(res.status).toBe(404);
      expect(await res.text()).toContain("a flight number");
    }
  });

  test("makes a path under the limit in any script, cut between whole characters", () => {
    for (const typed of ["漢".repeat(3000), "✈️".repeat(3000), `a${"🛫".repeat(3000)}`]) {
      for (const link of links(typed)) {
        expect(link.length).toBeLessThan(MAX_PATH_CHARS);
        expect(link).toEndWith("/2026-12-29");
        expect(() => decodeURIComponent(link)).not.toThrow();
      }
    }
  });

  test("leaves what people type as it was", () => {
    expect(links("ua 0544")).toEqual(Array(2).fill("/check-flight/UA544/2026-12-29"));
    expect(links("San José, CA")).toEqual(
      Array(2).fill("/check-flight/SANJOS%C3%89%2CCA/2026-12-29")
    );
  });
});

/**
 * Links between our own sites send our origin and nothing more; every other
 * link, and the page-wide no-referrer policy, stay as they were. What this
 * pins: the host list the browser bundle reads matches the registry's live sites, every
 * server-rendered link to a sister site carries the policy on each live site's
 * pages and no link to anyone else does, the browser-built links follow the
 * same rule, and the click it makes visible counts as `sister` on the request
 * and as an `other` landing whose referrer names the sending site.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { LIVE_SITE_HOSTS, SITES } from "../src/airlines/registry";
import {
  OWN_SITE_HOSTS,
  SISTER_LINK_POLICY,
  isSisterLink,
  markSisterLinks,
  sisterLinkAttr,
} from "../src/airlines/sister-links";
import { landingSource } from "../src/observability/landing";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const CHROME_UA = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128 Safari/537.36";
const ATTR = `referrerpolicy="${SISTER_LINK_POLICY}"`;

const app = createApp(openSnapshot());

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe("which links are sister links", () => {
  test("the bundle's host list is the registry's live sites, every alias, and no other", () => {
    const live = Object.values(SITES)
      .filter((s) => s.live)
      .flatMap((s) => s.hosts);
    expect([...OWN_SITE_HOSTS].sort()).toEqual([...live].sort());
    expect([...OWN_SITE_HOSTS].sort()).toEqual([...LIVE_SITE_HOSTS].sort());
  });

  test("a site that is built but not live is no sister", () => {
    const notLive = Object.values(SITES).filter((s) => !s.live);
    expect(notLive.length).toBeGreaterThan(0);
    for (const site of notLive) {
      for (const host of site.hosts) {
        expect(isSisterLink(`https://${host}/`, HUB), host).toBe(false);
      }
    }
  });

  test("another of our sites, by apex or www, and nothing else", () => {
    expect(isSisterLink(`https://${UA}/fleet/N37502`, HUB)).toBe(true);
    expect(isSisterLink(`https://www.${AS}/`, HUB)).toBe(true);
    expect(isSisterLink(`https://${HUB}/airlines`, UA)).toBe(true);
    // The same site, whichever of its names either side uses.
    expect(isSisterLink(`https://${UA}/fleet`, UA)).toBe(false);
    expect(isSisterLink(`https://www.${UA}/fleet`, UA)).toBe(false);
    expect(isSisterLink(`https://${UA}/fleet`, `www.${UA}`)).toBe(false);
    // Relative, someone else's, a look-alike, or no address at all.
    expect(isSisterLink("/fleet/N37502", HUB)).toBe(false);
    expect(isSisterLink("https://www.flightaware.com/live/flight/UA1", HUB)).toBe(false);
    expect(isSisterLink("https://www.united.com/", HUB)).toBe(false);
    expect(isSisterLink(`https://${UA}.example.com/`, HUB)).toBe(false);
    expect(isSisterLink(`https://evil${UA}/`, HUB)).toBe(false);
    expect(isSisterLink("mailto:x@example.com", HUB)).toBe(false);
    expect(isSisterLink("https://", HUB)).toBe(false);
  });

  test("the markup pass marks only sister links, once", () => {
    const markup = [
      `<a href="https://${UA}/fleet/N37502" class="x">a</a>`,
      `<a class="y" href="https://${AS}/?q=N1&amp;x=1">b</a>`,
      `<a href="/fleet">c</a>`,
      `<a href="https://${HUB}/airlines">d</a>`,
      `<a href="https://www.flightaware.com/" rel="noopener noreferrer">e</a>`,
      `<a referrerpolicy="no-referrer" href="https://${UA}/">f</a>`,
      `<abbr title="https://${UA}/">g</abbr>`,
    ].join("");
    const out = markSisterLinks(markup, HUB);
    expect(out).toContain(`<a href="https://${UA}/fleet/N37502" class="x" ${ATTR}>`);
    expect(out).toContain(`<a class="y" href="https://${AS}/?q=N1&amp;x=1" ${ATTR}>`);
    expect(out).toContain(`<a href="/fleet">`);
    expect(out).toContain(`<a href="https://${HUB}/airlines">`);
    expect(out).toContain(`<a href="https://www.flightaware.com/" rel="noopener noreferrer">`);
    expect(out).toContain(`<a referrerpolicy="no-referrer" href="https://${UA}/">`);
    expect(out).toContain(`<abbr title="https://${UA}/">`);
    expect(out.split(ATTR).length - 1).toBe(2);
    expect(markSisterLinks(out, HUB)).toBe(out);
  });

  test("a link built in the browser follows the same rule, and none without a page host", () => {
    expect(sisterLinkAttr(`https://${UA}/check-flight/UA1/2027-01-05`, HUB)).toBe(` ${ATTR}`);
    expect(sisterLinkAttr(`https://${HUB}/airlines/delta`, HUB)).toBe("");
    expect(sisterLinkAttr("https://www.united.com/", HUB)).toBe("");
    // On the server the same code has no page host: the markup pass marks it.
    expect(sisterLinkAttr(`https://${UA}/`)).toBe("");
  });
});

describe("served pages", () => {
  const PATHS = ["/", "/fleet", "/airlines", "/timeline", "/chrome", "/no-such-page"];
  const own = new Map(Object.values(SITES).flatMap((s) => s.hosts.map((h) => [h, s.key])));

  for (const site of [SITES.airline, SITES.united, SITES.alaska]) {
    test(`${site.key}: every link to a sister site sends the origin, no other link changes`, async () => {
      let sister = 0;
      for (const path of PATHS) {
        const res = await app.dispatch(
          req(path, site.canonicalHost, { headers: { "User-Agent": CHROME_UA } })
        );
        const body = await res.text();
        // The page-wide policy is untouched, in the header and the template.
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        if (res.status === 200)
          expect(body).toContain('<meta name="referrer" content="no-referrer">');
        for (const [tag] of body.matchAll(/<a\s[^>]*>/g)) {
          const host = tag.match(/\shref="https?:\/\/([^/"?#:]+)/)?.[1]?.toLowerCase();
          const toSister = host !== undefined && own.has(host) && own.get(host) !== site.key;
          if (toSister) sister++;
          expect(tag.includes(ATTR), `${site.key} ${path}: ${tag}`).toBe(toSister);
        }
      }
      // Each site links the others (footer, tracker list): the check saw some.
      expect(sister).toBeGreaterThan(0);
    });
  }
});

describe("the click it makes visible", () => {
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

  test("a sister click lands as other, where it counted before, and names the sending site", async () => {
    expect(landingSource("sister")).toBe("other");
    const calls = captureIncrements();
    // Twice: a referring domain takes its slot on its second arrival.
    for (let i = 0; i < 2; i++) {
      const res = await app.dispatch(
        req("/fleet", UA, {
          headers: {
            "User-Agent": CHROME_UA,
            Referer: `https://${HUB}/`,
            "Sec-Fetch-Site": "cross-site",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Dest": "document",
          },
        })
      );
      expect(res.status).toBe(200);
    }
    const request = calls.filter((c) => c.name === COUNTERS.HTTP_REQUEST);
    expect(request.length).toBe(2);
    for (const c of request) expect(c.tags.visit_source).toBe("sister");
    const landing = calls.filter((c) => c.name === COUNTERS.LANDING);
    expect(landing.length).toBe(2);
    for (const c of landing) expect(c.tags.source).toBe("other");
    const referrer = calls.filter((c) => c.name === COUNTERS.LANDING_REFERRER);
    expect(referrer.map((c) => c.tags.referrer)).toContain(HUB);
  });
});

/**
 * A link does what its words say. Every page the three sites list in their
 * sitemaps, and the dated and mistyped addresses they don't, has each of its
 * links to our own sites followed once: it opens a page, and the part of that
 * page it names is there. And a page about one day hands that day on: its
 * links to the route, the planner and the route's other flights keep it. A
 * list that names a flight's day hands that day to the press alone: the page
 * as sent holds the flight's one address in search, for a crawler to find.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { OWN_SITE_HOSTS } from "../src/airlines/sister-links";
import { type AnswerContext, renderFlightAnswer } from "../src/client/flight-answer";
import { dayAddress } from "../src/client/flight-day";
import { checkPageLink } from "../src/client/flight-search";
import { flightDay } from "../src/components/flight-day";
import { isoDateDaysAgo } from "../src/database/sql/windows";
import { INSTALL_LOG_VIAS } from "../src/observability/view-words";
import { createApp } from "../src/server/app";
import { airportTimezone } from "../src/utils/airport-tz";
import { addFleet, addFlight, addIndexingHistory, addPlane, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
// Today at 15:00 UTC, so a flight hours away is still today's at its airport.
const NOW_MS = Date.parse(`${new Date().toISOString().slice(0, 10)}T15:00:00Z`);
const now = Math.floor(NOW_MS / 1000);
const DAY = isoDateDaysAgo(-1, now);

let db: Database;
let app: ReturnType<typeof createApp>;

interface PageLink {
  href: string;
  nofollow: boolean;
  words: string;
}
interface Arrival {
  status: number;
  at: string;
  html: string;
}

const plain = (s: string) =>
  s.replaceAll("&amp;", "&").replaceAll("&#x27;", "'").replaceAll("&quot;", '"');

const linksOf = (html: string): PageLink[] =>
  [...html.matchAll(/<a\s[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: plain(m[1]),
    nofollow: /\srel="nofollow"/.test(m[0]),
    words: plain(m[2].replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim(),
  }));

/** What a visitor who opens `url` ends up on, redirects between our sites followed. */
const opened = new Map<string, Promise<Arrival>>();
function open(url: string): Promise<Arrival> {
  const key = url.split("#")[0];
  const seen = opened.get(key);
  if (seen) return seen;
  const visit = (async () => {
    let at = new URL(key);
    for (let hops = 0; hops < 5; hops++) {
      const res = await app.dispatch(req(at.pathname + at.search, at.host));
      const next = res.headers.get("location");
      if (!next) return { status: res.status, at: at.href, html: await res.text() };
      at = new URL(next, at);
      if (!OWN_SITE_HOSTS.includes(at.host)) return { status: 200, at: at.href, html: "" };
    }
    return { status: 508, at: at.href, html: "" };
  })();
  opened.set(key, visit);
  return visit;
}

beforeAll(() => {
  setSystemTime(new Date(NOW_MS));
  db = makeFreshDb();
  addPlane(db, "N1UA", "Starlink");
  addFleet(db, "N1UA", "confirmed", { verifiedWifi: "Starlink" });
  addPlane(db, "N5AS", null, { airline: "AS", aircraft: "Boeing 737-900" });
  addFleet(db, "N5AS", "confirmed", { airline: "AS" });
  const flights = [
    ["UA", "N1UA", "UA100", "DEN", "ORD"],
    ["UA", "N1UA", "UA102", "DEN", "ORD"],
    ["UA", "N1UA", "UA101", "ORD", "DEN"],
    ["AS", "N5AS", "AS340", "SEA", "PDX"],
    ["AS", "N5AS", "AS341", "PDX", "SEA"],
    ["AS", "N5AS", "AS342", "SEA", "PDX"],
  ] as const;
  for (const [i, [airline, tail, fn, from, to]] of flights.entries()) {
    for (const ahead of [0, 1]) {
      const at = now + ahead * 86400 + (8 + i) * 3600;
      addFlight(db, tail, fn, from, at, { arrivalAirport: to, airline, lastUpdated: now });
    }
  }
  // One number, two legs on one day.
  addFlight(db, "N1UA", "UA900", "ORD", now + 20 * 3600, {
    arrivalAirport: "LAS",
    lastUpdated: now,
  });
  addFlight(db, "N1UA", "UA900", "LAS", now + 25 * 3600, {
    arrivalAirport: "DEN",
    lastUpdated: now,
  });
  addIndexingHistory(db, "N1UA", "DEN", "ORD", now);
  app = createApp(db);
});
afterAll(() => {
  setSystemTime();
  db.close();
});

const DATED = [
  `https://${UA}/check-flight/UA100/${DAY}`,
  `https://${UA}/route-planner/DEN/ORD?date=${DAY}`,
  `https://${AS}/check-flight/AS340/${DAY}`,
  `https://${AS}/route-planner/SEA/PDX?date=${DAY}`,
];
const TYPED = [
  `https://${UA}/check-flight?q=HA50`,
  `https://${UA}/check-flight/HA50/${DAY}`,
  `https://${UA}/check-flight/DL123/${DAY}`,
  `https://${UA}/check-flight/UA100`,
  `https://${UA}/route-planner?origin=DEN&destination=ORD&date=${DAY}`,
  `https://${HUB}/check-flight/HA50/${DAY}`,
  `https://${HUB}/routes/DEN-ORD?date=${DAY}`,
  `https://${HUB}/no-such-page`,
];

async function listed(host: string): Promise<string[]> {
  const { html } = await open(`https://${host}/sitemap.xml`);
  return [...html.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => plain(m[1]));
}

/** Fragments that name how a visitor came, for the page's count, and no part of it. */
const COUNTED: ReadonlySet<string> = new Set(INSTALL_LOG_VIAS);

describe("a link opens what it names", () => {
  for (const host of [UA, AS, HUB]) {
    test(host, async () => {
      const pages = [
        ...(await listed(host)),
        ...[...DATED, ...TYPED].filter((u) => new URL(u).host === host),
      ];
      expect(pages.length).toBeGreaterThan(10);
      const broken = new Set<string>();
      for (const page of pages) {
        const from = await open(page);
        for (const { href, words } of linksOf(from.html)) {
          const to = new URL(href, from.at);
          if (!OWN_SITE_HOSTS.includes(to.host)) continue;
          // A deliberate 404's link to itself ("Skip to content") is no dead link.
          const own = to.href.split("#")[0] === from.at;
          const there = await open(to.href);
          const said = `"${words}" on ${new URL(page).pathname} → ${to.href}`;
          if (there.status !== 200 && !own) broken.add(`${said}: ${there.status}`);
          const part = decodeURIComponent(to.hash.slice(1));
          if (part && !COUNTED.has(part) && !there.html.includes(`id="${part}"`))
            broken.add(`${said}: no such part`);
        }
      }
      expect([...broken]).toEqual([]);
    }, 60_000);
  }
});

describe("a page about one day hands the day on", () => {
  const names = (words: RegExp) => (l: PageLink) => words.test(l.words);
  /** For a person: a crawler isn't led from one day's page to all of that day's. */
  const keeps = ({ href, nofollow }: PageLink) => {
    const to = new URL(href, `https://${UA}`);
    if (!nofollow) return false;
    return to.searchParams.get("date") === DAY || to.pathname.endsWith(`/${DAY}`);
  };

  test("a flight's page: its route and the route's other flights", async () => {
    const links = linksOf((await open(DATED[0])).html);
    const plan = links.filter(names(/^Plan this route$/));
    const others = links.filter((l) => /^UA10[12]$/.test(l.words));
    expect(plan).not.toEqual([]);
    expect(others).not.toEqual([]);
    expect([...plan, ...others].filter((l) => !keeps(l))).toEqual([]);
  });

  test("a route's page: the planner and the way back", async () => {
    for (const [url, back] of [
      [DATED[1], /^ORD to DEN$/],
      [DATED[3], /^PDX to SEA$/],
    ] as const) {
      const links = linksOf((await open(url)).html);
      const onward = links.filter((l) => /^Connections$/.test(l.words) || back.test(l.words));
      expect(onward.length, url).toBeGreaterThan(0);
      expect(onward.filter((l) => !keeps(l))).toEqual([]);
    }
  });

  test("the planner's nonstops: the route's page", async () => {
    const links = linksOf((await open(TYPED[4])).html).filter(names(/^Route page/));
    expect(links).toHaveLength(1);
    expect(keeps(links[0])).toBe(true);
  });

  test("a page about no day, or a day that is over, hands none on", async () => {
    const past = isoDateDaysAgo(20, now);
    for (const url of [
      `https://${UA}/check-flight/UA100`,
      `https://${UA}/check-flight/UA100/${past}`,
      `https://${UA}/route-planner/DEN/ORD`,
    ]) {
      const { html } = await open(url);
      expect(
        linksOf(html).filter((l) => l.href.includes("date=") || l.href.includes(past))
      ).toEqual([]);
    }
  });

  test("another airline's flight: the all-airlines answer for that number and day", async () => {
    const { html } = await open(TYPED[1]);
    const [link] = linksOf(html).filter(names(/^all-airlines site$/));
    expect(link.href).toBe(`https://${HUB}/check-flight/HA50/${DAY}`);
  });
});

describe("a list that names a flight's day", () => {
  interface Listed {
    href: string;
    day: string;
    html: string;
  }
  const listedOn = (html: string): Listed[] =>
    [...html.matchAll(/<a href="([^"]*)" data-day="([^"]*)"[\s\S]*?<\/a>/g)].map((m) => ({
      href: plain(m[1]),
      day: m[2],
      html: m[0],
    }));
  const LISTS = [
    `https://${UA}/`,
    `https://${AS}/`,
    `https://${UA}/fleet/N1UA`,
    `https://${UA}/routes/ORD`,
    `https://${AS}/routes/SEA`,
  ];

  test("a press opens that flight's answer for that day and leg", async () => {
    for (const list of LISTS) {
      const links = listedOn((await open(list)).html);
      expect(links.length, list).toBeGreaterThan(1);
      for (const { href, day } of links) {
        const to = dayAddress(href, day);
        const [date, origin, destination] = day.split(" ");
        const { status, html } = await open(new URL(to ?? "/", list).href);
        expect(status, `${list} ${to}`).toBe(200);
        const config = JSON.parse(
          html.match(/id="check-flight-config">([\s\S]*?)<\/script>/)?.[1] ?? "{}"
        );
        expect(config, `${list} ${to}`).toMatchObject({ date, leg: { origin, destination } });
        // Our own rows answer it: opening it sends for no look-up.
        expect(config.refresh, `${list} ${to}`).toBe(false);
      }
    }
  });

  test("the day is the departure's own at its airport, as the row prints it", async () => {
    for (const host of [UA, AS]) {
      for (const { day, html } of listedOn((await open(`https://${host}/`)).html)) {
        const weekday = new Date(`${day.slice(0, 10)}T12:00:00Z`)
          .toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })
          .toUpperCase();
        expect(html).toContain(`departs ${weekday} `);
      }
    }
    // 6 PM in Seattle is the next day in UTC.
    const evening = Date.parse(`${DAY}T02:00:00Z`) / 1000;
    expect(flightDay("SEA", "PDX", evening)["data-day"]).toBe(`${isoDateDaysAgo(0, now)} SEA PDX`);
  });

  test("an airport no table places keeps the UTC day the page reads, and a leg half known is left out", () => {
    const at = Date.parse(`${DAY}T23:30:00Z`) / 1000;
    expect(flightDay("ZZ9", "SEA", at)["data-day"]).toBe(DAY);
    expect(flightDay("SEA", null, at)["data-day"]).toBe(DAY);
    expect(dayAddress("/check-flight/UA1", DAY)).toBe(`/check-flight/UA1/${DAY}`);
    expect(dayAddress("/check-flight/UA1", undefined)).toBeNull();
  });

  test("the page as sent holds no dated address, for a crawler to find", async () => {
    for (const list of LISTS) {
      const { html } = await open(list);
      expect(html, list).not.toMatch(/check-flight\/[A-Z0-9]+\/\d{4}-\d{2}-\d{2}/);
      for (const { href } of listedOn(html)) expect(href).toMatch(/^\/check-flight\/[A-Z]{2}\d+$/);
    }
  });
});

describe("Back from the airline's own site", () => {
  test("lands on the hub's form with the number and the day, which a flight's address there would leave", async () => {
    const page = `https://${UA}/check-flight/UA100/${DAY}`;
    // The hub's own address of that flight moves on to the airline's site.
    expect((await open(`https://${HUB}/check-flight/UA100/${DAY}`)).at).toBe(page);
    const link = checkPageLink(
      { airline: "United Airlines" },
      { "United Airlines": { site: "United", url: `https://${UA}/check-flight` } },
      "ua 100",
      DAY
    );
    const back = plain(link.match(/data-hand-off="([^"]+)"/)?.[1] ?? "");
    const { at, html } = await open(`https://${HUB}${back}`);
    expect(new URL(at).host).toBe(HUB);
    const form = html.match(/<form[^>]*id="hub-check-flight"[\s\S]*?<\/form>/)?.[0] ?? "";
    expect(form).toMatch(/<input[^>]*name="flight_number"[^>]*value="UA100"/);
    expect(form).toMatch(new RegExp(`<input[^>]*name="date"[^>]*value="${DAY}"`));
  });

  test("a day that is none is left out of the form", async () => {
    const { html } = await open(`https://${HUB}/?flight_number=UA100&date=2026-02-30`);
    expect(html).not.toContain('2026-02-30"');
  });
});

describe("View on FlightAware names airports by the codes it knows", () => {
  const link = (from: string, to: string) => {
    const at = now + 86400;
    const ctx: AnswerContext = {
      flightNumber: "UA100",
      date: DAY,
      daysOut: 1,
      nowSec: now,
      airlineName: "United",
      zoneFor: (a) => airportTimezone(a),
      liveTv: null,
      watchEnabled: false,
      routePlannerEnabled: false,
      tailPages: false,
    };
    const body = {
      hasStarlink: true,
      confidence: "verified",
      flights: [
        {
          flight_number: "UA100",
          tail_number: "N1UA",
          departure_airport: from,
          arrival_airport: to,
          departure_time: at,
          arrival_time: at + 7200,
        },
      ],
    } as Parameters<typeof renderFlightAnswer>[0];
    return linksOf(renderFlightAnswer(body, ctx).html).find((l) => /FlightAware/.test(l.words))
      ?.href;
  };

  test("the day's leg between two airports whose codes are K plus three letters", () => {
    expect(link("DEN", "ORD")).toMatch(/\/UA100\/history\/\d{8}\/KDEN\/KORD$/);
    expect(link("KDEN", "KIND")).toMatch(/\/KDEN\/KIND$/);
  });

  test("the number's own page where one isn't: Hawaii, Canada, Puerto Rico, abroad, Kalispell", () => {
    for (const far of ["HNL", "PHNL", "ANC", "YVR", "CYVR", "SJU", "CUN", "LHR", "XXX", "FCA"]) {
      expect(link("DEN", far), far).toBe("https://www.flightaware.com/live/flight/UA100");
      expect(link(far, "DEN"), far).toBe("https://www.flightaware.com/live/flight/UA100");
    }
  });
});

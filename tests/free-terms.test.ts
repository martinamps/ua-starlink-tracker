/**
 * The hub's /is-starlink-free: every airline's stated terms on one page, each
 * row held to a dated fact in rollout-facts.ts. And the "when" answer that
 * opens a tenant's /install-rate and follows the count on its /timeline, which
 * gives the airline's target alone wherever the page itself projects nothing.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import {
  FREE_TERMS_DEFS,
  freeTermsAnnounced,
  freeTermsFlying,
  freeTermsLatest,
  heldFact,
} from "../src/airlines/free-terms";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS, formatFactDate } from "../src/airlines/rollout-facts";
import { rolloutTargets } from "../src/airlines/targets";
import {
  type ChartModel,
  chartDescription,
  chartModel,
  monthKey,
} from "../src/components/charts/rollout-math";
import { freeTermsAnswer, freeTermsFaq } from "../src/components/free-terms-page";
import { type AirlineInstallRate, whenAnswer } from "../src/components/install-rate-page";
import TimelinePage from "../src/components/timeline-page";
import { createApp } from "../src/server/app";
import { type DailyInstalls, computeInstallRate } from "../src/utils/install-rate";
import { bodyOf, openSnapshot } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const UA = SITES.united.canonicalHost;
const text = (html: string) =>
  html
    .replace(/<!--.*?-->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");

let app: ReturnType<typeof createApp>;
let page: string;

beforeAll(async () => {
  app = createApp(openSnapshot());
  const res = await bodyOf(app, "/is-starlink-free", HUB);
  expect(res.status).toBe(200);
  page = text(res.text);
});

describe("each row restates a held fact", () => {
  test("every source is a fact in rollout-facts, and none was dropped", () => {
    for (const def of FREE_TERMS_DEFS) {
      const entry = AIRLINE_FACTS.find((e) => e.slug === def.slug);
      expect(entry, def.slug).toBeDefined();
      if (!entry) continue;
      for (const url of def.facts)
        expect(heldFact(entry, url), `${def.slug} ${url}`).not.toBeNull();
    }
    expect(freeTermsFlying().length + freeTermsAnnounced().length).toBe(FREE_TERMS_DEFS.length);
  });

  test("the first fact of a row speaks of the price, in that airline's own entry", () => {
    for (const def of FREE_TERMS_DEFS) {
      const entry = AIRLINE_FACTS.find((e) => e.slug === def.slug);
      // One release can back two facts (a count, and the terms); the terms
      // are the one that names the price.
      const said = entry?.facts.filter((f) => f.source.url === def.facts[0]).map((f) => f.fact);
      expect(said?.join(" "), def.slug).toMatch(/\bfree\b|complimentary/i);
    }
  });

  test("an airline is flying or announced by its status in rollout-facts", () => {
    const status = (slug: string) => AIRLINE_FACTS.find((e) => e.slug === slug)?.status;
    for (const row of freeTermsFlying()) {
      expect(["installing", "complete"], row.slug).toContain(status(row.slug) as string);
    }
    for (const row of freeTermsAnnounced()) expect(status(row.slug), row.slug).toBe("announced");
  });

  test("an airline whose announcement gave no price has no row", () => {
    const listed = new Set(FREE_TERMS_DEFS.map((d) => d.slug));
    for (const slug of ["easyjet", "delta"]) {
      expect(listed.has(slug), slug).toBe(false);
    }
  });
});

describe("the hub's /is-starlink-free", () => {
  test("shows every row with its source and that source's date", () => {
    for (const row of [...freeTermsFlying(), ...freeTermsAnnounced()]) {
      expect(page, row.slug).toContain(`data-free-terms="${row.slug}"`);
      expect(page, row.slug).toContain(`${row.freeFor}.`);
      for (const s of row.sources) {
        expect(page, `${row.slug} source`).toContain(`href="${s.url.replace(/&/g, "&amp;")}"`);
        expect(page, `${row.slug} date`).toContain(
          `<time dateTime="${s.date}" class="text-secondary tabular-nums">${formatFactDate(s.date)}</time>`
        );
      }
    }
    expect(page).toContain("a row is true for its date");
  });

  test("the opening line counts the rows under it, each once", () => {
    const rows = freeTermsFlying();
    const answer = freeTermsAnswer(rows);
    expect(page).toContain(answer);
    const count = (access: string) => rows.filter((r) => r.access === access).length;
    expect(
      count("no-login") +
        count("no-signup") +
        count("account") +
        count("sign-in") +
        count("some") +
        count("unstated")
    ).toBe(rows.length);
    expect(answer).toContain(`We hold terms for ${rows.length} airlines and airline groups`);
    expect(answer).toContain(
      `The other ${count("unstated")} call it free without saying whether you need an account`
    );
    for (const r of rows.filter((x) => !["account", "unstated"].includes(x.access))) {
      expect(answer).toContain(r.name);
    }
    expect(answer).not.toMatch(/every passenger|without an account/);
    // Some rows rest on a report, so the line never says "the airline says".
    expect(answer).toContain("By the statements cited here, it is free");
  });

  test("no login needed is said only where a held fact says it in words", () => {
    const all = [...freeTermsFlying(), ...freeTermsAnnounced()];
    // By slug and name: one entry can hold a row for each of its airlines.
    const heldWords = ({ slug, name }: { slug: string; name: string }) => {
      const entry = AIRLINE_FACTS.find((e) => e.slug === slug);
      const def = FREE_TERMS_DEFS.find((d) => d.slug === slug && (d.name ?? entry?.name) === name);
      return (def?.facts ?? [])
        .flatMap((url) => entry?.facts.filter((f) => f.source.url === url) ?? [])
        .map((f) => f.fact)
        .join(" ");
    };
    const noLogin = all.filter((r) => r.access === "no-login");
    for (const r of noLogin) expect(heldWords(r), r.slug).toMatch(/\bno ([\w ]+ )?login\b/i);
    // "No sign-up" is its own answer: the portal still asks who you are, so
    // such a row is in no list of airlines that say "no login".
    for (const r of all.filter((x) => x.access === "no-signup")) {
      expect(heldWords(r), r.name).toMatch(/\bno ([\w ]+ )?sign-up\b/i);
      expect(heldWords(r), r.name).toMatch(/seat number/i);
    }
    // "Free for all customers" and "all cabins" say who, not how: such a row
    // is silent, says so, and is in no list of airlines that need no account.
    const unstated = all.filter((r) => r.access === "unstated");
    expect(unstated.length).toBeGreaterThan(0);
    for (const r of unstated) {
      expect(r.need, r.slug).toBeNull();
      expect(heldWords(r), r.slug).not.toMatch(/log ?in|account|sign[- ]?(in|up)|member/i);
    }
    for (const r of all) if (r.access !== "unstated") expect(r.need, r.slug).not.toBeNull();
    const silent =
      "The airline doesn't say, in the statement cited here, whether you need an account.";
    expect(page.split(silent).length - 1).toBe(unstated.length);
    expect(page).not.toContain("Nothing is stated");
    expect(page).not.toMatch(/free without an account|free for every passenger/i);

    const faq = freeTermsFaq();
    const q = faq.find((f) => /no login/.test(f.q));
    expect(q).toBeDefined();
    const said = (q?.a as string).split(" so in words")[0];
    for (const r of freeTermsFlying()) {
      expect(said.includes(r.name), r.slug).toBe(r.access === "no-login");
    }
    // The same holds for the description a search result or a share shows.
    const meta = [...page.matchAll(/<meta[^>]+content="([^"]*)"/g)].map((m) => m[1]).join(" ");
    expect(meta).not.toMatch(/without an account|every passenger/i);
  });

  test("a sign-in the cited page describes is on the row", () => {
    const iberia = freeTermsFlying().find((r) => r.slug === "iberia");
    expect(iberia?.access).toBe("sign-in");
    const held = AIRLINE_FACTS.find((e) => e.slug === "iberia")?.facts.find(
      (f) => f.source.url === iberia?.sources[0].url
    );
    expect(held?.fact).toContain("enter their email address or their frequent flyer number");
    expect(page).toContain(`${iberia?.need}.`);
  });

  test("Alaska and Hawaiian rows rest on Alaska's own June 25, 2026 release", () => {
    const release =
      "https://news.alaskaair.com/guest-experience/atmos-rewards-members-unlock-free-inflight-wi-fi-on-alaska-hawaiian-airlines-thanks-to-t-mobile/";
    for (const slug of ["alaska", "hawaiian"]) {
      const row = freeTermsFlying().find((r) => r.slug === slug);
      expect(row?.access, slug).toBe("account");
      expect(row?.sources, slug).toHaveLength(1);
      expect(row?.sources[0], slug).toMatchObject({
        url: release,
        by: "airline",
        stamp: "as of",
        date: "2026-06-25",
      });
      expect(row?.freeFor, slug).toContain("Atmos Rewards members on Starlink-equipped");
      expect(page, slug).toContain(`${row?.need}.`);
      const held = AIRLINE_FACTS.find((e) => e.slug === slug)?.facts.find(
        (f) => f.source.url === release
      );
      expect(held?.fact, slug).toContain("complimentary for Atmos Rewards members");
      expect(held?.fact, slug).toContain("on all flights by mid-July");
    }
    expect(freeTermsFlying().find((r) => r.slug === "hawaiian")?.limit).toBe(
      "Hawaiian's neighbor island flights have no Wi-Fi"
    );
  });

  const flyingRow = (slug: string) => {
    const row = freeTermsFlying().find((r) => r.slug === slug);
    if (!row) throw new Error(`no flying row for ${slug}`);
    return row;
  };
  const heldAt = (slug: string, url: string) =>
    AIRLINE_FACTS.find((e) => e.slug === slug)?.facts.find((f) => f.source.url === url);
  const rowBlock = (name: string) => page.slice(page.indexOf(`>${name}</a>`)).split("</li>")[0];

  // Asiana joined Korean Air in December 2026, so it has no terms of its own:
  // its name stands on Korean Air's row, for the aircraft that came with it.
  test("Korean Air's row rests on its own release, and says what became of Asiana", () => {
    expect(freeTermsFlying().filter((r) => r.slug === "korean-air")).toHaveLength(1);
    const ke = flyingRow("korean-air");
    expect(ke.name).toBe("Korean Air");
    expect(ke.access).toBe("no-signup");
    const own = ke.sources.find((s) => s.by === "airline");
    expect(own).toMatchObject({ stamp: "as of", date: "2026-09-11" });
    expect(heldAt("korean-air", own?.url ?? "")?.fact).toContain("no separate sign-up");
    const merged = ke.sources.find((s) => s.by === "report");
    expect(heldAt("korean-air", merged?.url ?? "")?.fact).toContain("integration with Asiana");
    expect(ke.limit).toContain("before Asiana joined Korean Air");
    expect(rowBlock("Korean Air")).not.toContain("doesn't say");
    expect(page).not.toContain(">Asiana Airlines</a>");
  });

  // Its release says free for all customers and names no account; a later
  // report of its own Wi-Fi page says you log in. The row gives both, dated.
  test("British Airways' login is a report's word, and the row says so beside its own", () => {
    const ba = flyingRow("iag");
    expect(ba.name).toBe("British Airways");
    expect(ba.access).toBe("account");
    expect(ba.sources.map((s) => [s.by, s.date])).toEqual([
      ["report", "2026-12-27"],
      ["report", "2026-11-09"],
      ["airline", "2026-03-19"],
    ]);
    expect(ba.need).toContain("by a report citing its Wi-Fi pages, checked November 9, 2026");
    expect(ba.need).toContain("free for all customers and named no account");
    expect(rowBlock("British Airways")).toContain(`${ba.need}.`);
  });

  test("what a row says of price and access is in the facts it cites", () => {
    for (const [slug, cell, held] of [
      ["united", /Aeroplan/, /Aeroplan members/],
      ["qatar", /45 minutes/, /45 minutes free/],
      ["sas", /mobile operator 3/, /customers of the mobile operator 3/],
      ["westjet", /three devices/, /up to three devices/],
      ["copa", /US\$2\.50 per device/, /US\$2\.50 per device/],
      ["airbaltic", /no login/, /no login/],
      ["virgin-atlantic", /Flying Club/, /free for Flying Club members/],
      ["jin-air", /seat number/, /seat number/],
      ["lufthansa", /SWISS/, /SWISS said/],
    ] as const) {
      const row = flyingRow(slug);
      expect([row.name, row.freeFor, row.need, row.limit].join(" "), slug).toMatch(cell);
      // One page can back two facts, so all of a source's facts are read.
      const cited = new Set(row.sources.map((s) => s.url));
      const entry = AIRLINE_FACTS.find((e) => e.slug === slug);
      const facts = entry?.facts.filter((f) => cited.has(f.source.url)).map((f) => f.fact);
      expect(facts?.join(" "), slug).toMatch(held);
    }
  });

  test("each source line says in words whose page it is, from the fact's own field", () => {
    const cited = new Set(FREE_TERMS_DEFS.flatMap((d) => d.facts));
    for (const entry of AIRLINE_FACTS) {
      for (const f of entry.facts) {
        if (cited.has(f.source.url)) expect(f.source.by, f.source.url).toBeDefined();
        if (f.source.secondHand && f.source.by) expect(f.source.by, f.source.url).toBe("report");
      }
    }
    const kinds = new Set<string>();
    for (const row of [...freeTermsFlying(), ...freeTermsAnnounced()]) {
      for (const s of row.sources) {
        kinds.add(s.by);
        const href = s.url.replace(/&/g, "&amp;");
        const words =
          s.by === "airline"
            ? `<span data-source-by="airline">the airline's own statement</span>: `
            : `<span data-source-by="report">reported by</span> `;
        expect(page, `${row.slug} ${s.label}`).toContain(`${words}<a href="${href}"`);
      }
    }
    expect([...kinds].sort()).toEqual(["airline", "report"]);
  });

  test("each airline's name links to a hub page that serves", async () => {
    for (const row of [...freeTermsFlying(), ...freeTermsAnnounced()]) {
      expect(page).toContain(`href="/airlines/${row.slug}"`);
      expect((await bodyOf(app, `/airlines/${row.slug}`, HUB)).status, row.slug).toBe(200);
    }
  });

  test("FAQ markup holds exactly the questions the page shows", () => {
    const faq = freeTermsFaq();
    const ld = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
      .map((m) => JSON.parse(m[1]))
      .filter((j) => j["@type"] === "FAQPage");
    expect(ld.length).toBe(1);
    expect(ld[0].mainEntity.map((q: { name: string }) => q.name)).toEqual(faq.map((f) => f.q));
    for (const f of faq) {
      expect(page).toContain(f.q);
      expect(page).toContain(f.a as string);
    }
  });

  test("is in the hub's sitemap and llms.txt, dated by its newest statement", async () => {
    const sitemap = (await bodyOf(app, "/sitemap.xml", HUB)).text;
    const entry = sitemap.match(
      /<url>\s*<loc>https:\/\/[^<]*\/is-starlink-free<\/loc>[\s\S]*?<\/url>/
    );
    expect(entry?.[0]).toContain(`<lastmod>${freeTermsLatest()}T00:00:00.000Z</lastmod>`);
    expect((await bodyOf(app, "/llms.txt", HUB)).text).toContain(`https://${HUB}/is-starlink-free`);
  });

  test("is linked from the hub's own answer on free Wi-Fi, and from its footer", async () => {
    const home = text((await bodyOf(app, "/", HUB)).text);
    const answer = home.slice(home.indexOf("Is Starlink Wi-Fi free on every airline?"));
    expect(answer.slice(0, 1200)).toContain('href="/is-starlink-free"');
    const other = text((await bodyOf(app, "/airlines", HUB)).text);
    expect(other).toContain('<a href="/is-starlink-free"');
  });

  test("sits on the route United's page already had, and adds no route tag", () => {
    expect(app.routeTags).toContain("/is-starlink-free");
    expect(app.routeTags.filter((t) => /free|terms/.test(t))).toEqual(["/is-starlink-free"]);
  });

  test("the hub's other intent page stays off, and other tenants serve neither", async () => {
    expect((await bodyOf(app, "/how-to-check", HUB)).status).toBe(404);
    expect(SITES.airline.features.intentPages).toBe(false);
    for (const site of Object.values(SITES)) {
      if (site.features.freePage) continue;
      expect((await bodyOf(app, "/is-starlink-free", site.canonicalHost)).status, site.key).toBe(
        404
      );
    }
  });

  test("United's own page is unchanged: one airline's access story", async () => {
    const ua = text((await bodyOf(app, "/is-starlink-free", UA)).text);
    expect(ua).toContain("Is United Starlink Wi-Fi free?");
    expect(ua).not.toContain("data-free-terms=");
  });
});

describe("the when answer on a tenant's /install-rate", () => {
  const NOW = Date.parse("2026-11-15T00:00:00Z");
  const daily: DailyInstalls[] = ["2026-08", "2026-09", "2026-10"].flatMap((month) =>
    Array.from({ length: 10 }, (_, i) => ({
      day: `${month}-${String(i + 1).padStart(2, "0")}`,
      installs: 4,
    }))
  );
  const airline = (equipped: number, total: number, withPace = true): AirlineInstallRate => ({
    code: "UA",
    name: "United Airlines",
    shortName: "United",
    accentColor: "#000",
    statusLabel: "Installing",
    phaseNote: "",
    asOfDate: "Nov 15, 2026",
    noun: "United Airlines aircraft",
    stats: computeInstallRate({
      daily: withPace ? daily : [],
      equipped,
      total,
      targets: rolloutTargets("UA"),
      nowMs: NOW,
    }),
  });
  const said = (a: AirlineInstallRate) => {
    const when = whenAnswer(a);
    return when
      ? text(ReactDOMServer.renderToStaticMarkup(React.createElement("p", null, when.dek))).replace(
          /<[^>]+>/g,
          ""
        )
      : null;
  };
  const whole = rolloutTargets("UA").find((t) => t.fractionOfTracked === 1);
  const target = `United says its whole fleet will have Starlink Wi-Fi, free for MileagePlus members, by the end of 2027 (stated ${formatFactDate(whole?.statedOn ?? "")}, ${whole?.source.title})`;

  test("gives United's target with its source, then the months the measured pace reaches it in", () => {
    const a = airline(600, 1000);
    const p = a.stats.projections.find((x) => x.target.fractionOfTracked === 1);
    expect(p?.projectedMonths).toEqual({ from: "2027-06", to: "2028-02" });
    expect(said(a)).toBe(
      `${target}; our count reaches the whole fleet between Jun 2027 and Feb 2028 if installs run within 35% of the Aug–Oct 2026 pace of about 40 a month.`
    );
    expect(whenAnswer(a)?.heading).toBe("When will United have free Wi-Fi on every plane?");
  });

  test("gives the target alone where the counts disagree", () => {
    const a = airline(1100, 1000);
    expect(a.stats.projections.every((p) => p.rosterDisagrees)).toBe(true);
    expect(said(a)).toBe(`${target}.`);
  });

  test("gives the target alone with no pace to carry forward, or once reached", () => {
    expect(said(airline(600, 1000, false))).toBe(`${target}.`);
    expect(said(airline(1000, 1000))).toBe(`${target}.`);
  });

  test("an airline with no whole-fleet target of its own gets no such heading", () => {
    const a = airline(600, 1000);
    const spans = { ...a, stats: { ...a.stats, projections: [] } };
    expect(whenAnswer(spans)).toBeNull();
  });

  test("only United's page opens with it: every other tenant's is as it was", async () => {
    // Alaska has a whole-fleet target of its own, and still gets no sentence:
    // its target page says "by 2027" and names no programme.
    const alaska = rolloutTargets("AS");
    expect(alaska.some((t) => t.fractionOfTracked === 1 && !t.fractionSpans)).toBe(true);
    const as: AirlineInstallRate = {
      ...airline(600, 1000),
      code: "AS",
      name: "Alaska Airlines",
      shortName: "Alaska",
      stats: computeInstallRate({
        daily,
        equipped: 200,
        total: 400,
        targets: alaska,
        nowMs: NOW,
      }),
    };
    expect(as.stats.projections.some((p) => p.target.fractionOfTracked === 1)).toBe(true);
    expect(whenAnswer(as)).toBeNull();

    for (const site of Object.values(SITES)) {
      if (site.key === SITES.united.key) continue;
      const res = await bodyOf(app, "/install-rate", site.canonicalHost);
      if (res.status !== 200) continue;
      const html = text(res.text);
      expect(html.match(/<h1[^>]*>([^<]*)<\/h1>/)?.[1], site.key).toBe("Starlink install pace");
      expect(html, site.key).not.toContain("have free Wi-Fi on every plane");
    }
  });

  test("the hub's install pace page keeps its own heading", async () => {
    const hub = await bodyOf(app, "/install-rate", HUB);
    if (hub.status === 200) expect(text(hub.text)).not.toContain("have free Wi-Fi on every plane");
  });

  describe("the same sentence under the timeline's count", () => {
    const header = (html: string) =>
      text(html.match(/<header[^>]*>(?:(?!<\/header>)[\s\S])*<h1[\s\S]*?<\/header>/)?.[0] ?? "")
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ");
    const timeline = (a: AirlineInstallRate) =>
      ReactDOMServer.renderToStaticMarkup(
        React.createElement(TimelinePage, {
          site: SITES.united,
          stats: a.stats,
          asOfDate: a.asOfDate,
          accent: a.accentColor,
        })
      );

    test("follows the count, and names months the chart's dashed line ends within", () => {
      const a = airline(600, 1000);
      const html = timeline(a);
      const sentence = said(a) as string;
      expect(sentence).toContain("between Jun 2027 and Feb 2028 if");
      expect(header(html)).toContain(`have Starlink as of ${a.asOfDate}. ${sentence}`);
      // The chart's own account of its dashed line: the same pace, the same months.
      const model = chartModel(a.stats, []);
      expect(monthKey(model?.projection?.[1][0] as number)).toBe("2027-09");
      expect(model?.paceText).not.toBeNull();
      expect(sentence).toContain(model?.condition as string);
      const drawn = chartDescription(model as ChartModel, "United Airlines");
      expect(drawn).toContain(`If installs run within 35% of ${model?.paceText}:`);
      expect(drawn).toContain("reached between Jun 2027 and Feb 2028");
      expect(text(html)).toContain(drawn);
    });

    test("gives United's target alone where the page projects nothing", () => {
      for (const a of [airline(1100, 1000), airline(600, 1000, false), airline(1000, 1000)]) {
        const head = header(timeline(a));
        expect(head).toContain(`${target}.`);
        expect(head).not.toContain("our count reaches");
      }
    });

    test("served: United's timeline carries the sentence its install pace page opens with", async () => {
      const head = async (path: string) => header((await bodyOf(app, path, UA)).text);
      // "says … will" while the target's day is ahead, "said … would" once it is over.
      const sentence = (await head("/install-rate")).match(
        /United (says its whole fleet will|said its whole fleet would) have.*\./
      )?.[0];
      expect(sentence).toBeDefined();
      expect(await head("/timeline")).toContain(`. ${sentence} `);
    });

    test("no other site's timeline gains it", async () => {
      for (const site of Object.values(SITES)) {
        if (site.key === SITES.united.key) continue;
        const res = await bodyOf(app, "/timeline", site.canonicalHost);
        if (res.status !== 200) continue;
        expect(text(res.text), site.key).not.toMatch(
          /says its whole fleet will have|said its whole fleet would have/
        );
        expect(text(res.text), site.key).not.toContain("our count reaches");
      }
    });
  });
});

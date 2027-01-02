/**
 * Text we did not write (a sheet's Aircraft and Operated By cells, a stored
 * type name) leaves in three places as text and nothing else: a page's head,
 * an assistant tool's answer, and the tail CSV. Every case here is drawn twice,
 * once with an ordinary cell and once with one that holds markup, control or
 * formula characters, and the two must differ only by the cell.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createApp, renderHtml } from "../src/server/app";
import { addFleet, addFlight, addPlane, bodyOf, makeFreshDb, mcpTool } from "./helpers";

const HOST = SITES.united.canonicalHost;

// No aircraft family the pages know: a known one is printed by its own name.
const PLAIN_TYPE = "Testliner 100";
// As long as the ordinary one, so a description is cut at the same place.
const MARKUP_TYPE = 'Te<b>"1"&lt;x';
const PLAIN_OPERATOR = "SkyWest dba UAX";

/** The entities the fill writes, read back as a browser would. */
const decoded = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

test("the two type names are one length", () => {
  expect(MARKUP_TYPE.length).toBe(PLAIN_TYPE.length);
});

const headOf = (html: string) => html.slice(0, html.indexOf("</head>"));
/** Every element the head opens, by name, in order. */
const elementsOf = (head: string) =>
  [...head.matchAll(/<([a-zA-Z][\w-]*)/g)].map((m) => m[1].toLowerCase());
const titleOf = (head: string) => head.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "";
const metaOf = (head: string, attr: string, name: string) =>
  head.match(new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`))?.[1] ?? "";

// The next 20:00 UTC that is six hours off or more: midday of the same date
// in San Francisco, and today or tomorrow there at whatever hour this runs.
const NOW = Math.floor(Date.now() / 1000);
const DEPARTS = Math.ceil((NOW + 6 * 3600 - 20 * 3600) / 86_400) * 86_400 + 20 * 3600;
const DEPARTS_ON = new Date(DEPARTS * 1000).toISOString().slice(0, 10);
// The same hour five days earlier: a date already over at the airport.
const FLEW = DEPARTS - 5 * 86_400;
const FLEW_ON = new Date(FLEW * 1000).toISOString().slice(0, 10);

function seed(type: string, operator: string): Database {
  const db = makeFreshDb();
  addPlane(db, "N555ZZ", "Starlink", { aircraft: type });
  db.query("UPDATE starlink_planes SET OperatedBy = ?, fleet = 'express'").run(operator);
  addFleet(db, "N555ZZ", "confirmed", { aircraftType: type, verifiedWifi: "Starlink" });
  addFlight(db, "N555ZZ", "UA4999", "SFO", DEPARTS, { arrivalAirport: "LAX" });
  // A second, ordinary plane, so every list has a row the cell must not disturb.
  addPlane(db, "N556ZZ", "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, "N556ZZ", "confirmed", { verifiedWifi: "Starlink" });
  return db;
}

/**
 * A plane read as another provider, seen assigned to UA49 on the coming date
 * and on a date already flown: both dated pages name the plane with its type.
 */
function seedOtherProvider(type: string): Database {
  const db = makeFreshDb();
  addFleet(db, "N557ZZ", "negative", {
    aircraftType: type,
    verifiedWifi: "Viasat",
    verifiedAt: NOW - 86_400,
  });
  for (const departure_time of [DEPARTS, FLEW]) {
    logFlightAssignments(
      db,
      "UA",
      "N557ZZ",
      [
        {
          flight_number: "UA49",
          departure_airport: "SFO",
          arrival_airport: "LAX",
          departure_time,
          arrival_time: departure_time + 5400,
        },
      ],
      NOW
    );
  }
  return db;
}

beforeAll(() => {
  setAssignmentFetcher(async () => []);
});
afterAll(() => {
  setAssignmentFetcher(null);
});

/**
 * One page drawn from two databases that differ by one cell: the head opens
 * the same elements either way, and every filled value reads back, decoded
 * once as a browser decodes it, as the ordinary value with the cell swapped
 * in. A value escaped twice reads back with an entity in it and fails here.
 */
async function sameHeadButTheCell(
  plain: ReturnType<typeof createApp>,
  marked: ReturnType<typeof createApp>,
  path: string
) {
  const a = await bodyOf(plain, path, HOST);
  const b = await bodyOf(marked, path, HOST);
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
  const headA = headOf(a.text);
  const headB = headOf(b.text);
  // The cell is on the page at all, or the rest proves nothing.
  expect(`${titleOf(headA)} ${metaOf(headA, "property", "og:description")}`).toContain(PLAIN_TYPE);

  // Same elements either way: the cell opened none and closed none.
  expect(elementsOf(headB)).toEqual(elementsOf(headA));
  // And each filled value reads back as the ordinary one with the cell swapped in.
  const swapped = (s: string) => decoded(s).replaceAll(PLAIN_TYPE, MARKUP_TYPE);
  expect(decoded(titleOf(headB))).toBe(swapped(titleOf(headA)));
  for (const [attr, name] of [
    ["name", "description"],
    ["property", "og:title"],
    ["property", "og:description"],
    ["name", "twitter:title"],
    ["name", "twitter:description"],
  ]) {
    expect(decoded(metaOf(headB, attr, name)), name).toBe(swapped(metaOf(headA, attr, name)));
  }
}

/** The page's JSON-LD blocks, parsed and written out again as one text. */
function structuredData(html: string): string {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  expect(blocks.length).toBeGreaterThan(0);
  for (const [, body] of blocks) expect(body).not.toContain("<");
  return blocks.map(([, body]) => JSON.stringify(JSON.parse(body))).join("\n");
}

describe("a page's head holds a cell with markup characters as text", () => {
  const plain = createApp(seed(PLAIN_TYPE, PLAIN_OPERATOR));
  const marked = createApp(seed(MARKUP_TYPE, PLAIN_OPERATOR));

  test.each(["/fleet/N555ZZ", "/check-flight/UA4999"])("%s", (path) =>
    sameHeadButTheCell(plain, marked, path)
  );

  test("the structured data still parses, and carries the cell whole", async () => {
    const { text } = await bodyOf(marked, "/fleet/N555ZZ", HOST);
    expect(structuredData(text)).toContain(JSON.stringify(MARKUP_TYPE).slice(1, -1));
  });
});

describe("a flight page for one date holds such a cell as text, escaped once", () => {
  const plain = createApp(seedOtherProvider(PLAIN_TYPE));
  const marked = createApp(seedOtherProvider(MARKUP_TYPE));
  const pages = [
    ["a date to come", `/check-flight/UA49/${DEPARTS_ON}`, /^Does UA49 on /],
    ["a date already flown", `/check-flight/UA49/${FLEW_ON}`, /^Did UA49 on /],
  ] as const;

  test.each(pages)("%s", async (_, path, title) => {
    // The date's own lines, not the undated page's: those are the ones at issue.
    expect(titleOf(headOf((await bodyOf(plain, path, HOST)).text))).toMatch(title);
    await sameHeadButTheCell(plain, marked, path);
  });

  test.each(pages)("%s: the description names the cell as it was stored", async (_, path) => {
    const head = headOf((await bodyOf(marked, path, HOST)).text);
    const written = metaOf(head, "name", "description");
    // In the attribute, each of the four characters once as its entity.
    expect(written).toContain("N557ZZ (Te&lt;b&gt;&quot;1&quot;&amp;lt;x)");
    expect(decoded(written)).toContain(`N557ZZ (${MARKUP_TYPE})`);
  });

  test.each(pages)("%s: its structured data carries the cell whole", async (_, path) => {
    const { text } = await bodyOf(marked, path, HOST);
    expect(structuredData(text)).toContain(JSON.stringify(MARKUP_TYPE).slice(1, -1));
  });
});

/**
 * A listed plane on the roster with no type of its own, seen on UA49 on a date
 * already flown: the past date's page names it by its listing's stored cell.
 */
function seedListedFlown(type: string): Database {
  const db = makeFreshDb();
  addPlane(db, "N558ZZ", "Starlink", { aircraft: type });
  logFlightAssignments(
    db,
    "UA",
    "N558ZZ",
    [
      {
        flight_number: "UA49",
        departure_airport: "SFO",
        arrival_airport: "LAX",
        departure_time: FLEW,
        arrival_time: FLEW + 5400,
      },
    ],
    NOW
  );
  return db;
}

describe("a past date's page names a listed plane by its stored cell, as text", () => {
  const plain = createApp(seedListedFlown(PLAIN_TYPE));
  const marked = createApp(seedListedFlown(MARKUP_TYPE));
  const path = `/check-flight/UA49/${FLEW_ON}`;

  test("escaped once in every value the head fills", () => sameHeadButTheCell(plain, marked, path));

  test("the description names the cell as it was stored", async () => {
    const written = metaOf(headOf((await bodyOf(marked, path, HOST)).text), "name", "description");
    expect(written).toContain("N558ZZ (Te&lt;b&gt;&quot;1&quot;&amp;lt;x)");
    expect(decoded(written)).toContain(`N558ZZ (${MARKUP_TYPE})`);
  });
});

describe("the page template's slots", () => {
  const template = readFileSync(join(import.meta.dir, "..", "index.html"), "utf8");
  const slots = [...new Set([...template.matchAll(/{{(\w+)}}/g)].map((m) => m[1]))];
  const value = (slot: string) => `<i>"${slot}"</i>`;

  // Markup by design, built by this server. Adding a slot here is a decision:
  // every writer of it must then escape what it did not write.
  const MARKUP = [
    "analyticsSnippet",
    "faqJsonLd",
    "headSnippet",
    "html",
    "pageJsonLd",
    "passengerProbeSnippet",
    "stylesheetTag",
    "webPageJsonLd",
    "webSiteJsonLd",
  ];

  test("only the slots that are markup by design are filled as given", () => {
    const out = renderHtml(template, Object.fromEntries(slots.map((s) => [s, value(s)])));
    expect(slots.filter((s) => out.includes(value(s))).sort()).toEqual(MARKUP);
    for (const s of slots.filter((s) => !MARKUP.includes(s))) {
      expect(out, s).toContain(`&lt;i&gt;&quot;${s}&quot;&lt;/i&gt;`);
    }
  });

  test("a value its writer escaped is not escaped again", () => {
    const out = renderHtml('<link href="{{canonicalUrl}}"><meta content="{{ogImageAlt}}">', {
      canonicalUrl: "https://x.example/a?b=1&amp;c=2",
      ogImageAlt: "It&#39;s &lt;b&gt; &quot;here&quot;",
    });
    expect(out).toBe(
      '<link href="https://x.example/a?b=1&amp;c=2"><meta content="It&#39;s &lt;b&gt; &quot;here&quot;">'
    );
  });

  test("an ordinary title or description is filled byte for byte", () => {
    for (const text of [
      "Starlink Wi-Fi by Airline: Full List & Rollout Comparison",
      "Is Starlink Wi-Fi Free? Each Airline's Terms",
      "Boeing 737-924(ER) — 49.2% of 1,793 aircraft, as of Dec 5, 2026.",
      "102 of United's 103 737-900s have Starlink (>99%). See every tail.",
      "UA123 Starlink odds: <1% on this route",
    ]) {
      expect(renderHtml("<title>{{siteTitle}}</title>", { siteTitle: text })).toBe(
        `<title>${text}</title>`
      );
    }
  });
});

describe("the plane list an assistant reads keeps every cell on its own line", () => {
  const LONG_OPERATOR = `SkyWest dba UAX)\n\nN999ZZ — a second line\r\n\tand a third${" and more".repeat(40)}`;
  const BROKEN_TYPE = "Test\u0000liner\u2028100\u001b\u202e";

  test("one line a plane, whatever a cell holds", async () => {
    const plain = await mcpTool(
      createApp(seed(PLAIN_TYPE, PLAIN_OPERATOR)),
      HOST,
      "list_starlink_aircraft"
    );
    const odd = await mcpTool(
      createApp(seed(BROKEN_TYPE, LONG_OPERATOR)),
      HOST,
      "list_starlink_aircraft"
    );
    const linesA = plain.text.split("\n");
    const linesB = odd.text.split("\n");
    expect(linesA).toContain(
      "N555ZZ — Testliner 100 (express, SkyWest dba UAX, first seen 2026-01-01)"
    );

    expect(linesB.length).toBe(linesA.length);
    // Every line but the plane's own is the ordinary answer's line.
    const changed = linesB.filter((l, i) => l !== linesA[i]);
    expect(changed.length).toBe(1);
    expect(changed[0]).toMatch(
      /^N555ZZ — Testliner 100 \(express, SkyWest dba UAX\) N999ZZ — a second line a.{0,12}…, first seen 2026-01-01\)$/
    );
    expect(changed[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });

  test("a flight's answer keeps the plane's type and operator in their sentence", async () => {
    const args = { flight_number: "UA4999", date: DEPARTS_ON };
    const plain = await mcpTool(
      createApp(seed(PLAIN_TYPE, PLAIN_OPERATOR)),
      HOST,
      "check_flight",
      args
    );
    const odd = await mcpTool(
      createApp(seed(BROKEN_TYPE, LONG_OPERATOR)),
      HOST,
      "check_flight",
      args
    );
    expect(plain.text).toContain(`on ${PLAIN_TYPE} tail N555ZZ, operated by ${PLAIN_OPERATOR}.`);
    expect(odd.text).toContain("on Testliner 100 tail N555ZZ, operated by SkyWest dba UAX) N999ZZ");
    expect(odd.text.split("\n").length).toBe(plain.text.split("\n").length);
    expect(odd.text).not.toMatch(/[\p{Cf}\p{Zl}\p{Zp}]|[^\P{Cc}\n]/u);
  });

  test("a listed plane the lookup finds is named by its stored cell, cleaned like any other", async () => {
    // The lookup's own name for the plane, plain and long: a listed plane's
    // answer must not carry it, whatever the stored cell holds.
    const lookupName = `Testliner 100 ${"(ER) ".repeat(9)}`.trim();
    const answerFor = async (cell: string) => {
      const db = seed(cell, PLAIN_OPERATOR);
      db.query("DELETE FROM upcoming_flights").run();
      setAssignmentFetcher(async () => [
        {
          origin: "SFO",
          destination: "LAX",
          departure_time: DEPARTS,
          arrival_time: DEPARTS + 5400,
          tail_number: "N555ZZ",
          aircraft_model: lookupName,
        },
      ]);
      try {
        return await mcpTool(createApp(db), HOST, "check_flight", {
          flight_number: "UA4999",
          date: DEPARTS_ON,
        });
      } finally {
        setAssignmentFetcher(async () => []);
      }
    };
    const plain = await answerFor(PLAIN_TYPE);
    expect(plain.text).toContain(`on ${PLAIN_TYPE} tail N555ZZ`);
    expect(plain.text).not.toContain("(ER)");
    expect((await answerFor(BROKEN_TYPE)).text).toBe(plain.text);
  });

  // A firm no names its plane's type in six sentences: a plane on the
  // schedule, or a listed one the lookup alone finds, whose type is the
  // sheet's cell; or an unlisted one the lookup alone names, whose type is the
  // lookup's own name for it; each alone, or beside a leg whose plane no
  // check has read.
  const LONG_TYPE = `Testliner 100 ${"(ER) ".repeat(9)}`.trim();
  const leg = (origin: string, destination: string, after: number, tail: string, type: string) => ({
    origin,
    destination,
    departure_time: DEPARTS + after,
    arrival_time: DEPARTS + after + 5400,
    tail_number: tail,
    aircraft_model: type,
  });
  const UNCHECKED_LEG = leg("LAX", "DEN", 3 * 3600, "N900XX", "Boeing 737-800");

  test.each([
    [
      "the schedule's plane",
      { scheduled: true, beside: [] },
      "❌ No Starlink: UA49 on DATE is assigned to tail N557ZZ (Testliner 100), verified as Viasat WiFi — NOT Starlink.",
    ],
    [
      "the schedule's plane, beside an unchecked leg",
      { scheduled: true, beside: [UNCHECKED_LEG] },
      "No Starlink on SFO → LAX: tail N557ZZ (Testliner 100), verified as Viasat WiFi — NOT Starlink.",
    ],
    [
      "the lookup's listed plane",
      { scheduled: false, listed: true, beside: [] },
      "❌ No Starlink: UA49 on DATE is assigned to tail N557ZZ (Testliner 100, Viasat WiFi) — NOT Starlink.",
    ],
    [
      "the lookup's listed plane, beside an unchecked leg",
      { scheduled: false, listed: true, beside: [UNCHECKED_LEG] },
      "No Starlink on SFO → LAX: tail N557ZZ (Testliner 100, Viasat WiFi) — NOT Starlink.",
    ],
    [
      "the lookup's plane",
      { scheduled: false, beside: [] },
      "❌ No Starlink: UA49 on DATE is assigned to tail N557ZZ (Testliner 100, Viasat WiFi) — NOT Starlink.",
    ],
    [
      "the lookup's plane, beside an unchecked leg",
      { scheduled: false, beside: [UNCHECKED_LEG] },
      "No Starlink on SFO → LAX: tail N557ZZ (Testliner 100, Viasat WiFi) — NOT Starlink.",
    ],
  ])("a firm no keeps the type in its sentence: %s", async (_, scope, sentence) => {
    const { scheduled, beside } = scope;
    const listed = scheduled || ("listed" in scope && scope.listed);
    const answerFor = async (type: string) => {
      // A listed plane's roster and lookup names differ from its cell, so the
      // sentence shows which of them it reads.
      const otherName = listed ? "Boeing 737-800" : type;
      const db = makeFreshDb();
      addFleet(db, "N557ZZ", "negative", {
        aircraftType: scheduled ? type : otherName,
        verifiedWifi: "Viasat",
        verifiedAt: NOW - 86_400,
      });
      if (listed) addPlane(db, "N557ZZ", "Viasat", { aircraft: type });
      if (scheduled) addFlight(db, "N557ZZ", "UA49", "SFO", DEPARTS, { arrivalAirport: "LAX" });
      setAssignmentFetcher(async () =>
        scheduled ? beside : [leg("SFO", "LAX", 0, "N557ZZ", otherName), ...beside]
      );
      try {
        return await mcpTool(createApp(db), HOST, "check_flight", {
          flight_number: "UA49",
          date: DEPARTS_ON,
        });
      } finally {
        setAssignmentFetcher(async () => []);
      }
    };
    const plain = await answerFor(PLAIN_TYPE);
    expect(plain.text).toContain(sentence.replace("DATE", DEPARTS_ON));
    // The sheet's cell can hold anything; the lookup's name is a plain one,
    // checked on the way in, that can still run long.
    const [odd, cleaned] = listed
      ? [BROKEN_TYPE, PLAIN_TYPE]
      : [LONG_TYPE, `${LONG_TYPE.slice(0, 47)}…`];
    const answer = await answerFor(odd);
    // The whole answer is the ordinary one, but for the cleaned name in that sentence.
    expect(answer.text).toBe(plain.text.replace(`(${PLAIN_TYPE}`, `(${cleaned}`));
  });
});

describe("the tail CSV gives a spreadsheet text, never a formula", () => {
  const csvOf = async (type: string, operator: string) =>
    (await bodyOf(createApp(seed(type, operator)), "/data/starlink-tails.csv", HOST)).text.split(
      "\r\n"
    );

  test("an ordinary row is written as it was", async () => {
    const lines = await csvOf(PLAIN_TYPE, PLAIN_OPERATOR);
    expect(lines[0]).toBe("TailNumber,Aircraft,fleet,OperatedBy,DateFound,Status");
    expect(lines).toContain("N555ZZ,Testliner 100,express,SkyWest dba UAX,2026-01-01,verified");
  });

  test.each([
    ["=1+1", "'=1+1"],
    ["+1", "'+1"],
    ["-1", "'-1"],
    ["@A1", "'@A1"],
    [" =1+1", "' =1+1"],
    ["\t=1+1", "'\t=1+1"],
    ['=A1&","&B1', `"'=A1&"",""&B1"`],
  ])("a cell reading %j is written %j", async (cell, written) => {
    const lines = await csvOf(cell, PLAIN_OPERATOR);
    expect(lines).toContain(`N555ZZ,${written},express,SkyWest dba UAX,2026-01-01,verified`);
    // The ordinary plane's row beside it is untouched.
    expect(lines.some((l) => l.startsWith("N556ZZ,Boeing 737-900,"))).toBe(true);
  });

  test("the usual quoting still holds for a cell that is no formula", async () => {
    const lines = await csvOf('Testliner "100", new', PLAIN_OPERATOR);
    expect(lines).toContain(
      'N555ZZ,"Testliner ""100"", new",express,SkyWest dba UAX,2026-01-01,verified'
    );
  });
});

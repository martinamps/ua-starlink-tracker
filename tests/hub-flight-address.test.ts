// The hub's flight answer at an address of its own, /check-flight/{number}
// [/{date}]: what each kind of number gets there, that the page says exactly
// what the hub's form says for the same question, and that the form puts the
// answer's address in the bar.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES, hubLookupAirlines } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { RETIRED_CODE_NOTES, untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import {
  type CheckAnyBody,
  type CheckAnyPrint,
  answerHasAddress,
  checkAnyAnswerHtml,
  checkPageShare,
  hubAnswerPath,
} from "../src/client/flight-search";
import { checkPagesByAirline, numberCue } from "../src/components/flight-search-form";
import { answerText } from "../src/components/hub-flight-answer-page";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { elementAttrs, jsonOf, openSnapshot, readableText, req, snapshotInMemory } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const UA = SITES.united.canonicalHost;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const SOON = day(1);
const LONG_AGO = "2024-01-01";
const FAR = "2099-01-01";
// A flight of an airline the hub doesn't check but holds a dated fact for,
// whichever that is in the facts of the day (SWISS when this was written).
const OTHER = (() => {
  const code = AIRLINE_FACTS.map((e) => e.iata).find(
    (iata) => iata && untrackedAirlineInfo(`${iata}38`) !== null
  );
  if (!code) throw new Error("no airline with a dated fact the hub doesn't check");
  return `${code}38`;
})();

let db: Database;
let app: ReturnType<typeof createApp>;
beforeAll(() => {
  db = openSnapshot();
  app = createApp(db);
});
afterAll(() => db.close());

const PRINT: CheckAnyPrint = {
  community: false,
  tracked: hubLookupAirlines().map((a) => a.shortName),
  notes: RETIRED_CODE_NOTES,
  pages: checkPagesByAirline(),
  example: numberCue(SITES.airline).example,
};

async function fetchFrom(on: ReturnType<typeof createApp>, path: string) {
  const r = await on.dispatch(req(path, HUB));
  return { status: r.status, headers: r.headers, text: await r.text() };
}
const get = (path: string) => fetchFrom(app, path);

/** The answer printed under the page's form, as served. */
function served(html: string): string | null {
  const m = html.match(/<div id="hub-answer-check-result"[^>]*>([\s\S]*?)<\/div>/);
  return m ? m[1] : null;
}

/** What the hub's form prints for the same question, from the API's answer. */
async function formPrints(fn: string, date: string, query = ""): Promise<string> {
  const body: CheckAnyBody = await jsonOf(
    app,
    `/api/check-any-flight?flight_number=${fn}&date=${date}${query ? `&${query}` : ""}`,
    HUB
  );
  const asked = new URLSearchParams(query);
  asked.set("date", date);
  const path = hubAnswerPath(fn, asked);
  return checkAnyAnswerHtml(body, PRINT, fn, date, path ? `https://${HUB}${path}` : null);
}

describe("a flight of an airline with its own site", () => {
  test("goes to that site's page, with its date, as it always did", async () => {
    for (const [path, to] of [
      [`/check-flight/UA123/${SOON}`, `https://${UA}/check-flight/UA123/${SOON}`],
      [`/check-flight/ua123/${SOON}`, `https://${UA}/check-flight/UA123/${SOON}`],
      ["/check-flight/UA123", `https://${UA}/check-flight/UA123`],
    ]) {
      const r = await get(path);
      expect(r.status, path).toBe(302);
      expect(r.headers.get("location"), path).toBe(to);
    }
  });
});

describe("the answer at its own address", () => {
  // Each kind the hub answers: an airline it doesn't check, with its dated
  // fact (SWISS) and with an airline-wide count and no list of planes
  // (Emirates); an airline answered by aircraft type (Hawaiian), by its own
  // statement (ZIPAIR) and by schedule, for a number never seen (Qatar); a
  // codeshare under another airline's code (Lufthansa's LH9050); a Virgin
  // Australia number Qatar flies.
  const cases = [OTHER, "EK215", "HA50", "ZG2", "QR9999", "LH9050", "VA1"];

  for (const fn of cases) {
    test(`${fn}: says, word for word, what the hub's form says`, async () => {
      const r = await get(`/check-flight/${fn}/${SOON}`);
      expect(r.status).toBe(200);
      expect(served(r.text)).toBe(await formPrints(fn, SOON));
    });
  }

  test("an airline the hub doesn't check keeps its refusal and the airline's dated fact", async () => {
    const body: CheckAnyBody = await jsonOf(
      app,
      `/api/check-any-flight?flight_number=${OTHER}&date=${SOON}`,
      HUB
    );
    const text = answerText(served((await get(`/check-flight/${OTHER}/${SOON}`)).text) ?? "");
    expect(text).toMatch(/^We don't check .+ flights\./);
    expect(text).toContain(answerText(body.airline_info?.lead ?? "-"));
    expect(text).toContain(answerText(body.airline_info?.caveat ?? "-"));
  });

  test("an unknown number is the API's Unknown, not a verdict", async () => {
    const text = answerText(served((await get(`/check-flight/QR9999/${SOON}`)).text) ?? "");
    expect(text).toMatch(/^Unknown · Qatar Airways · /);
  });

  test("a code the hub knows no airline by is the form's refusal, as a 404", async () => {
    const r = await get(`/check-flight/ZZ123/${SOON}`);
    expect(r.status).toBe(404);
    expect(served(r.text)).toBe(await formPrints("ZZ123", SOON));
    expect(answerText(served(r.text) ?? "")).toMatch(/^That isn't a flight of an airline we check/);
  });

  test("a 404 counts no visit: it loads no analytics, where an answer does", async () => {
    const script = SITES.airline.analytics?.scriptSrc;
    if (!script) throw new Error("the hub has no analytics script to look for");
    expect((await get(`/check-flight/QR9999/${SOON}`)).text.includes(script)).toBe(true);
    for (const path of [`/check-flight/ZZ123/${SOON}`, "/check-flight/ZZ123"]) {
      const r = await get(path);
      expect(r.status, path).toBe(404);
      expect(r.text.includes(script), path).toBe(false);
      // Still the form's refusal, word for word.
      expect(answerText(served(r.text) ?? ""), path).toMatch(
        /^That isn't a flight of an airline we check/
      );
    }
  });

  test("a date long past and one far ahead get the API's own answer for that day", async () => {
    for (const [fn, date] of [
      ["QR1", LONG_AGO],
      ["QR1", FAR],
      [OTHER, LONG_AGO],
      [OTHER, FAR],
    ]) {
      const r = await get(`/check-flight/${fn}/${date}`);
      expect(r.status, `${fn} ${date}`).toBe(200);
      expect(served(r.text), `${fn} ${date}`).toBe(await formPrints(fn, date));
    }
  });
});

// The airlines answered by their own statement answer only through the dates
// it holds for, so these run on a fixed clock inside them.
describe("an answer by an airline's statement", () => {
  const STATED_DAY = "2026-12-17";
  beforeAll(() => setSystemTime(new Date("2026-12-16T15:40:00Z")));
  afterAll(() => setSystemTime());

  test("the leg and the aircraft type asked for ride in the address, and the answer heeds them", async () => {
    for (const [fn, query, field] of [
      ["EI105", "origin=DUB&destination=JFK", "route"],
      ["VS3", "aircraft_type=A350-1000", "type"],
    ] as const) {
      const r = await get(`/check-flight/${fn}/${STATED_DAY}?${query}`);
      expect(r.status).toBe(200);
      expect(served(r.text)).toBe(await formPrints(fn, STATED_DAY, query));
      expect(served(r.text)).not.toBe(await formPrints(fn, STATED_DAY));
      // The field the statement asked for is open, for this airline, filled in.
      const block = elementAttrs(r.text, `hub-answer-check-${field}`);
      expect(block.class).not.toContain("hidden");
      expect(block["data-route-for"]).toBe(fn.slice(0, 2));
      for (const [k, v] of new URLSearchParams(query)) {
        const input = elementAttrs(
          r.text,
          `hub-answer-check-${k === "aircraft_type" ? "aircraft-type" : k}`
        );
        expect(input.value).toBe(v);
        expect("disabled" in input).toBe(false);
      }
      // The share link names the same question.
      expect(r.text).toContain(
        `href="https://${HUB}/check-flight/${fn}/${STATED_DAY}?${query.replace(/&/g, "&amp;")}"`
      );
    }
  });

  test("an aircraft type the airline doesn't ask for is dropped, as the form never sends it", async () => {
    for (const fn of ["EI105", "ZG2", "QR9999"]) {
      const r = await get(`/check-flight/${fn}/${STATED_DAY}?aircraft_type=A350-1000`);
      expect(r.status, fn).toBe(200);
      // The answer, and the address it shares, are the ones asked without it.
      expect(served(r.text), fn).toBe(await formPrints(fn, STATED_DAY));
      expect(r.text.includes("aircraft_type="), fn).toBe(false);
      expect("disabled" in elementAttrs(r.text, "hub-answer-check-aircraft-type"), fn).toBe(true);
    }
    // Beside a route the airline does ask for, the route stays.
    const leg = await get(
      `/check-flight/EI105/${STATED_DAY}?origin=DUB&destination=JFK&aircraft_type=A350-1000`
    );
    expect(served(leg.text)).toBe(
      await formPrints("EI105", STATED_DAY, "origin=DUB&destination=JFK")
    );
  });

  test("a statement that asks for nothing opens no field", async () => {
    const r = await get(`/check-flight/ZG2/${STATED_DAY}`);
    for (const field of ["route", "type"]) {
      expect(elementAttrs(r.text, `hub-answer-check-${field}`).class).toContain("hidden");
    }
  });
});

describe("the address's spelling", () => {
  test("a lowercase, spaced or padded number moves to its one spelling, keeping its question", async () => {
    for (const [path, to] of [
      [`/check-flight/lx38/${SOON}`, `/check-flight/LX38/${SOON}`],
      [`/check-flight/LX%2038/${SOON}`, `/check-flight/LX38/${SOON}`],
      [`/check-flight/LX0038/${SOON}`, `/check-flight/LX38/${SOON}`],
      [
        `/check-flight/ei105/${SOON}?origin=DUB&destination=JFK`,
        `/check-flight/EI105/${SOON}?origin=DUB&destination=JFK`,
      ],
      ["/check-flight/LX38/not-a-date", "/check-flight/LX38"],
    ]) {
      const r = await get(path);
      expect(r.status, path).toBe(301);
      expect(r.headers.get("location"), path).toBe(`https://${HUB}${to}`);
    }
  });

  test("a regional airline's number goes where the form sends it", async () => {
    // GoJet flies only for United: United's page answers it.
    const g7 = await get(`/check-flight/G74174/${SOON}`);
    expect(g7.status).toBe(302);
    expect(g7.headers.get("location")).toBe(`https://${UA}/check-flight/G74174/${SOON}`);
    // SkyWest flies for more than one: the form's own words, by code or callsign.
    for (const fn of ["OO5212", "SKW5212"]) {
      const r = await get(`/check-flight/${fn}/${SOON}`);
      expect(r.status, fn).toBe(200);
      expect(answerText(served(r.text) ?? ""), fn).toMatch(
        new RegExp(`^“${fn}” is a regional airline's own number, and it flies for`)
      );
    }
  });

  test("a regional airline's own number moves to its one spelling, whatever its case", async () => {
    for (const [path, to] of [
      [`/check-flight/skw5212/${SOON}`, `/check-flight/SKW5212/${SOON}`],
      [`/check-flight/Skw%205212/${SOON}?origin=SLC`, `/check-flight/SKW5212/${SOON}?origin=SLC`],
      ["/check-flight/skw5212", "/check-flight/SKW5212"],
      ["/check-flight/SKW5212/not-a-date", "/check-flight/SKW5212"],
    ]) {
      const r = await get(path);
      expect(r.status, path).toBe(301);
      expect(r.headers.get("location"), path).toBe(`https://${HUB}${to}`);
    }
  });

  test("what is no flight number is the not-found page it always was", async () => {
    for (const path of ["/check-flight/hello", "/check-flight/%3Cb%3E", "/check-flight/LX12345"]) {
      const r = await get(path);
      expect(r.status, path).toBe(404);
      expect(served(r.text), path).toBeNull();
    }
  });
});

describe("with and without a date", () => {
  test("an undated address of an airline the hub checks holds the number and asks for the day", async () => {
    const r = await get("/check-flight/QR1");
    expect(r.status).toBe(200);
    expect(elementAttrs(r.text, "hub-answer-check-number").value).toBe("QR1");
    expect(elementAttrs(r.text, "hub-answer-check-result").class).toContain("hidden");
    expect(readableText(r.text)).toContain("Pick the day you fly, then press Check.");
    expect(r.text).not.toContain("data-share");
  });

  test("an undated address of an airline it doesn't check gets the refusal at once, which no day changes", async () => {
    const lx = await get(`/check-flight/${OTHER}`);
    expect(lx.status).toBe(200);
    expect(served(lx.text)).toBe(await formPrints(OTHER, SOON));
    expect(readableText(lx.text)).not.toContain("Pick the day you fly");
    const zz = await get("/check-flight/ZZ123");
    expect(zz.status).toBe(404);
    expect(answerText(served(zz.text) ?? "")).toMatch(
      /^That isn't a flight of an airline we check/
    );
  });

  test("a dated address holds both, and its heading names the day", async () => {
    const r = await get(`/check-flight/${OTHER}/${SOON}`);
    expect(elementAttrs(r.text, "hub-answer-check-number").value).toBe(OTHER);
    expect(elementAttrs(r.text, "hub-answer-check-date").value).toBe(SOON);
    expect(r.text).toMatch(
      new RegExp(`<h1[^>]*>Does ${OTHER} have Starlink on [A-Z][a-z]+ \\d+, \\d{4}\\?</h1>`)
    );
  });

  test("an answer with no site of its own shares this address; a day long over, nothing", async () => {
    const soon = await get(`/check-flight/QR9999/${SOON}`);
    expect(soon.text).toContain(
      `href="https://${HUB}/check-flight/QR9999/${SOON}" rel="nofollow" data-share`
    );
    const past = await get(`/check-flight/QR1/${LONG_AGO}`);
    expect(past.text).not.toContain("data-share");
    // A refusal is no answer to share.
    expect((await get(`/check-flight/${OTHER}/${SOON}`)).text).not.toContain("data-share");
  });
});

describe("out of search", () => {
  test("every answer page is noindex, follow, canonical to itself, and in no sitemap", async () => {
    for (const path of [
      `/check-flight/${OTHER}`,
      `/check-flight/${OTHER}/${SOON}`,
      `/check-flight/ZZ123/${SOON}`,
    ]) {
      const r = await get(path);
      expect(r.text, path).toContain('<meta name="robots" content="noindex, follow"');
      expect(r.text, path).toContain(`<link rel="canonical" href="https://${HUB}${path}"`);
    }
    const sitemap = await get("/sitemap.xml");
    expect(sitemap.text).not.toContain("/check-flight/");
  });

  test("its description is the answer's own words", async () => {
    const r = await get(`/check-flight/QR9999/${SOON}`);
    const description = r.text.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
    expect(description).toMatch(/^Unknown · Qatar Airways · /);
  });
});

describe("what a page load counts", () => {
  test("it records no lookup, as the form's own search does", async () => {
    const names: string[] = [];
    const original = metrics.increment;
    metrics.increment = (name) => {
      names.push(name);
    };
    try {
      for (const fn of ["QR9999", OTHER, "ZZ123", "HA50"]) await get(`/check-flight/${fn}/${SOON}`);
      await get(`/check-flight/${OTHER}`);
      const counted = [COUNTERS.FLIGHT_LOOKUP_RESULT, COUNTERS.FLIGHT_LOOKUP_UNTRACKED];
      expect(names.filter((n) => counted.includes(n))).toEqual([]);
      // The API itself still counts both.
      await jsonOf(app, `/api/check-any-flight?flight_number=QR9999&date=${SOON}`, HUB);
      await jsonOf(app, `/api/check-any-flight?flight_number=${OTHER}&date=${SOON}`, HUB);
      expect(names).toContain(COUNTERS.FLIGHT_LOOKUP_RESULT);
      expect(names).toContain(COUNTERS.FLIGHT_LOOKUP_UNTRACKED);
    } finally {
      metrics.increment = original;
    }
  });
});

describe("when the lookup fails", () => {
  test("the page says so, and nothing keeps it", async () => {
    const broken = snapshotInMemory();
    broken.exec("DROP TABLE qatar_schedule");
    const brokenApp = createApp(broken);
    try {
      const r = await fetchFrom(brokenApp, `/check-flight/QR9999/${SOON}`);
      expect(r.status).toBe(503);
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(answerText(served(r.text) ?? "")).toBe(
        "Couldn't get an answer right now. Try again in a minute."
      );
    } finally {
      broken.close();
    }
  });
});

describe("the form and the address bar", () => {
  test("the home page's form and the answer page's put the answer's address in the bar; an airline page's doesn't", async () => {
    expect("data-answer-address" in elementAttrs((await get("/")).text, "hub-check-flight")).toBe(
      true
    );
    expect(
      "data-answer-address" in
        elementAttrs((await get(`/check-flight/${OTHER}/${SOON}`)).text, "hub-answer-check")
    ).toBe(true);
    const sas = await get("/airlines/sas");
    expect(sas.status).toBe(200);
    expect("data-answer-address" in elementAttrs(sas.text, "airline-check-flight")).toBe(false);
  });

  test("the address a search names is the one the server serves, in its one spelling", () => {
    const asked = (o: Record<string, string>) => new URLSearchParams(o);
    expect(hubAnswerPath("lx 038", asked({ date: SOON }))).toBe(`/check-flight/LX38/${SOON}`);
    expect(
      hubAnswerPath("EI105", asked({ date: SOON, origin: "DUB", destination: "JFK", x: "y" }))
    ).toBe(`/check-flight/EI105/${SOON}?origin=DUB&destination=JFK`);
    expect(hubAnswerPath("LX38", asked({}))).toBeNull();
    expect(hubAnswerPath("LX38", asked({ date: "tomorrow" }))).toBeNull();
    expect(hubAnswerPath("<b>", asked({ date: SOON }))).toBeNull();
    // Flight 0 is no flight's address, however it is typed.
    for (const zero of ["QR0", "LX000", "g7 0"]) {
      expect(hubAnswerPath(zero, asked({ date: SOON })), zero).toBeNull();
    }
  });

  test("a callsign typed in the box names the address the server would move it to", async () => {
    const home = elementAttrs((await get("/")).text, "hub-check-flight");
    const callsigns = JSON.parse(home["data-callsigns"] ?? "{}");
    const asked = new URLSearchParams({ date: SOON });
    expect(hubAnswerPath("QTR1", asked, callsigns)).toBe(`/check-flight/QR1/${SOON}`);
    expect(hubAnswerPath("qtr 0001", asked, callsigns)).toBe(`/check-flight/QR1/${SOON}`);
    // Every callsign the server reads: the bar names the spelling it 301s to.
    for (const [icao, iata] of Object.entries(callsigns)) {
      const r = await get(`/check-flight/${icao}12/${SOON}`);
      const served =
        r.status === 301
          ? new URL(r.headers.get("location") ?? "").pathname
          : `/check-flight/${icao}12/${SOON}`;
      expect(hubAnswerPath(`${icao}12`, asked, callsigns), icao).toBe(
        `/check-flight/${iata}12/${SOON}`
      );
      if (r.status === 301) expect(served, icao).toBe(`/check-flight/${iata}12/${SOON}`);
    }
    // A three-letter code that is no callsign is left as typed.
    expect(hubAnswerPath("SKW5212", asked, callsigns)).toBe(`/check-flight/SKW5212/${SOON}`);
  });

  test("an airline the hub answers with a card, typed by its ICAO code, has its IATA address", async () => {
    // Its own app: the callsign walk above spends this caller's request budget.
    const own = createApp(db);
    const get = (path: string) => fetchFrom(own, path);
    const home = elementAttrs((await get("/")).text, "hub-check-flight");
    const callsigns = JSON.parse(home["data-callsigns"] ?? "{}");
    const asked = new URLSearchParams({ date: SOON });
    expect(hubAnswerPath("swa 0123", asked, callsigns)).toBe(`/check-flight/WN123/${SOON}`);
    expect(hubAnswerPath("UAE215", asked, callsigns)).toBe(`/check-flight/EK215/${SOON}`);
    // The card makes the answer one with an address, so the server must serve it.
    const body: CheckAnyBody = await jsonOf(
      own,
      `/api/check-any-flight?flight_number=SWA123&date=${SOON}`,
      HUB
    );
    expect(answerHasAddress(body, 200)).toBe(true);
    const moved = await get(`/check-flight/SWA123/${SOON}?origin=DAL`);
    expect(moved.status).toBe(301);
    expect(moved.headers.get("location")).toBe(
      `https://${HUB}/check-flight/WN123/${SOON}?origin=DAL`
    );
    expect((await get(`/check-flight/WN123/${SOON}`)).status).toBe(200);
    const undated = await get("/check-flight/UAE215");
    expect(undated.headers.get("location")).toBe(`https://${HUB}/check-flight/EK215`);
    // Flight 0 is no address, however it is typed; an unknown code moves nowhere.
    expect((await get(`/check-flight/SWA0/${SOON}`)).status).toBe(404);
    expect((await get(`/check-flight/RYR812/${SOON}`)).status).toBe(404);
    // Volaris is listed with no fact of its own: its ICAO code moves nowhere.
    // Wizz Air has facts, so its does.
    expect((await get(`/check-flight/VOI12/${SOON}`)).status).toBe(404);
    expect((await get(`/check-flight/WZZ12/${SOON}`)).headers.get("location")).toBe(
      `https://${HUB}/check-flight/W612/${SOON}`
    );
  });

  test("every check-any box reads a typed ICAO code's airline for its statement box", async () => {
    const own = createApp(db);
    for (const [path, id] of [
      ["/", "hub-check-flight"],
      ["/airlines/sas", "airline-check-flight"],
    ] as const) {
      const attrs = elementAttrs((await fetchFrom(own, path)).text, id);
      expect(JSON.parse(attrs["data-callsigns"] ?? "{}").SAS, path).toBe("SK");
    }
  });

  test("only an answer the server serves goes in the bar", () => {
    expect(answerHasAddress({ hasStarlink: null, airline: "Qatar Airways" }, 200)).toBe(true);
    expect(
      answerHasAddress({ error: "Airline not tracked.", airline_info: {} as never }, 200)
    ).toBe(true);
    expect(answerHasAddress({ error: "Airline not tracked." }, 200)).toBe(false);
    expect(answerHasAddress({ error: "Invalid date format. Use YYYY-MM-DD" }, 400)).toBe(false);
  });

  test("the share control takes the airline site's page first, else this address", () => {
    const own = `https://${HUB}/check-flight/QR1/${SOON}`;
    const href = (html: string) => html.match(/href="([^"]+)"/)?.[1] ?? null;
    expect(href(checkPageShare({ airline: "Qatar Airways" }, PRINT.pages, "QR1", SOON, own))).toBe(
      own
    );
    expect(
      href(checkPageShare({ airline: "United Airlines" }, PRINT.pages, "UA1", SOON, own))
    ).toBe(`https://${UA}/check-flight/UA1/${SOON}`);
    expect(checkPageShare({ airline: "Qatar Airways" }, PRINT.pages, "QR1", LONG_AGO, own)).toBe(
      ""
    );
    expect(checkPageShare({ error: "x" }, PRINT.pages, "QR1", SOON, own)).toBe("");
    expect(checkPageShare({ airline: "Qatar Airways" }, PRINT.pages, "QR1", SOON)).toBe("");
  });
});

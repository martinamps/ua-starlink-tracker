/**
 * A flight page scoped to one leg (?origin=&destination=), as the route
 * planner links it: a number that flies two legs a day opens on the asked leg
 * — its answer, its title, its next departure — and still canonicalizes to
 * the bare flight, so the scope never makes a second indexable page.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { createApp } from "../src/server/app";
import { addPlane, bodyOf, makeSyntheticDb, withDay } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";

describe("leg-scoped flight page (synthetic)", () => {
  // The clock is read once and held there while the pages are drawn and
  // their patterns built. Left running, a page drawn in a year's last second
  // printed "Jan 1, 2027" and a pattern built after midnight expected "Jan 1".
  const NOW_MS = Date.now();
  // Tomorrow at SBA, far enough ahead that both legs are still to come.
  const date = departureLocalDate("SBA", Math.floor(NOW_MS / 1000) + 86400);
  const at = (hhmmZ: string) => Math.floor(Date.parse(`${date}T${hhmmZ}:00Z`) / 1000);
  const leg = (from: string, to: string, departure_time: number) => ({
    flight_number: "UA2305",
    departure_airport: from,
    arrival_airport: to,
    departure_time,
    arrival_time: departure_time + 2 * 3600,
  });
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    setSystemTime(new Date(NOW_MS));
    setAssignmentFetcher(async () => []);
    const db = makeSyntheticDb();
    // The morning SBA-SFO leg on a plane without Starlink, then SFO-IAH on one with it.
    addPlane(db, "N22222", "Thales");
    addPlane(db, "N11111", "Starlink");
    updateFlights(db, "N22222", [leg("SBA", "SFO", at("16:00"))]);
    updateFlights(db, "N11111", [leg("SFO", "IAH", at("20:00"))]);
    app = createApp(db);
  });
  afterAll(() => {
    setAssignmentFetcher(null);
    setSystemTime();
  });

  const page = (path: string) => bodyOf(app, path, UA_HOST);
  const title = (html: string) => html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
  const canonical = (html: string) => html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
  const answer = (html: string) => {
    const start = html.indexOf('id="flight-answer"');
    return start < 0 ? "" : html.slice(start, html.indexOf("</section>", start));
  };

  test("the dated page answers for the asked leg", async () => {
    const { status, text } = await page(`/check-flight/UA2305/${date}?origin=SFO&destination=IAH`);
    expect(status).toBe(200);
    expect(title(text)).toContain("(SFO → IAH)");
    const card = answer(text);
    expect(card).toContain("N11111");
    expect(card).not.toContain("N22222");
    expect(canonical(text)).toBe(`https://${UA_HOST}/check-flight/UA2305`);
    // The browser re-check asks the API for the same leg.
    expect(text).toMatch(/"leg":\{"origin":"SFO","destination":"IAH"\}/);
  });

  test("the other leg answers for itself", async () => {
    const { text } = await page(`/check-flight/UA2305/${date}?origin=SBA&destination=SFO`);
    expect(title(text)).toContain("(SBA → SFO)");
    const card = answer(text);
    expect(card).toContain("N22222");
    expect(card).not.toContain("N11111");
  });

  test("the undated page opens on the asked leg's next departure", async () => {
    const plain = await page("/check-flight/UA2305");
    const scoped = await page("/check-flight/UA2305?origin=SFO&destination=IAH");
    expect(scoped.status).toBe(200);
    // Until its departure's own day the lead opens with today, not known yet.
    expect(plain.text).toMatch(/from SBA to SFO\b.{0,200} is assigned N22222/s);
    expect(scoped.text).toMatch(/from SFO to IAH\b.{0,200} is assigned N11111/s);
    expect(canonical(scoped.text)).toBe(`https://${UA_HOST}/check-flight/UA2305`);
  });

  test("each leg's dated preview names its leg and gives that leg's answer", async () => {
    const lines = async (q: string) => {
      const { text } = await page(`/check-flight/UA2305/${date}${q}`);
      const meta = (name: string) =>
        text.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`))?.[1] ?? "";
      return {
        title: title(text),
        description: meta("description"),
        ogTitle: meta("og:title"),
        ogDescription: meta("og:description"),
      };
    };
    const sfoIah = await lines("?origin=SFO&destination=IAH");
    const sbaSfo = await lines("?origin=SBA&destination=SFO");
    expect(sfoIah.title).toMatch(
      withDay(/^Does UA2305 \(SFO → IAH\) on <day> Have Starlink Wi-Fi\?$/, date)
    );
    expect(sbaSfo.title).toMatch(
      withDay(/^Does UA2305 \(SBA → SFO\) on <day> Have Starlink Wi-Fi\?$/, date)
    );
    expect(sfoIah.description).toMatch(
      withDay(/^Yes — UA2305 on <day> has Starlink \(N11111/, date)
    );
    expect(sbaSfo.description).toMatch(
      withDay(
        /^(No — UA2305 on <day> doesn(&#x27;|')t have Starlink|UA2305 on <day> has no Starlink plane planned so far)/,
        date
      )
    );
    for (const l of [sfoIah, sbaSfo]) {
      expect(l.ogTitle).toBe(l.title);
      expect(l.ogDescription).toBe(l.description);
    }
    // A plain date names no leg.
    expect(title((await page(`/check-flight/UA2305/${date}`)).text)).toMatch(
      withDay(/^Does UA2305 on <day> Have Starlink Wi-Fi\?$/, date)
    );
  });

  test("hostile leg input lands nothing raw in the head", async () => {
    for (const q of [
      '?origin="><script>x</script>&destination=IAH',
      "?origin=SFO&destination=%22%3E%3Cimg%20src%3Dx%3E",
      "?origin=S%26O&destination=IAH",
    ]) {
      const { status, text } = await page(
        `/check-flight/UA2305/${date}${q.replace(/"/g, "%22").replace(/</g, "%3C").replace(/>/g, "%3E")}`
      );
      expect(status).toBe(200);
      // Title, every meta and the JSON-LD: the asked leg never reaches them raw.
      expect(text).not.toMatch(/<script>x|<img src|S&O|S%26O/);
      for (const [, content] of text.matchAll(/<meta [^>]*content="([^"]*)"/g)) {
        expect(content).not.toMatch(/[<>]|script|img/);
      }
      expect(title(text)).toMatch(withDay(/^Does UA2305 on <day> Have Starlink Wi-Fi\?$/, date));
    }
  });

  test("a leg that doesn't parse renders the unscoped page", async () => {
    const plain = await page(`/check-flight/UA2305/${date}`);
    for (const q of ["?origin=XXQ&destination=IAH", "?origin=SFO&destination=SFO"]) {
      const { status, text } = await page(`/check-flight/UA2305/${date}${q}`);
      expect(status).toBe(200);
      expect(title(text)).toBe(title(plain.text));
      expect(text).not.toContain('"leg":{');
    }
  });

  test("a spelling redirect keeps the leg", async () => {
    const r = await app.dispatch(
      new Request(`http://x/check-flight/ua2305/${date}?origin=SFO&destination=IAH`, {
        headers: { Host: UA_HOST },
      })
    );
    expect(r.status).toBe(301);
    expect(r.headers.get("location")).toBe(
      `https://${UA_HOST}/check-flight/UA2305/${date}?origin=SFO&destination=IAH`
    );
  });
});

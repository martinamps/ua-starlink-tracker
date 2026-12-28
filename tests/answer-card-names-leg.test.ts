/**
 * A dated answer card says what the stored rows already hold: a no names the
 * assigned plane's route as a yes does, and a plane swap on any leg the card
 * names gets its own note, that leg named. Page HTML only: the API bodies
 * keep their bytes (the goldens pin them).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { createApp } from "../src/server/app";
import { addPlane, bodyOf, makeSyntheticDb, withDay } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";

const date = departureLocalDate("SFO", Math.floor(Date.now() / 1000) + 86400);
const at = (hhmmZ: string) => Math.floor(Date.parse(`${date}T${hhmmZ}:00Z`) / 1000);
const page = `/check-flight/UA123/${date}`;

/** The card's text, tags dropped, from its opening tag to the next section. */
function card(html: string): string {
  const start = html.indexOf('id="flight-answer"');
  const end = html.indexOf("Check another date or flight", start);
  return html
    .slice(start, end)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

function notes(html: string): string[] {
  const end = html.indexOf('id="flight-answer"');
  return html
    .slice(0, end)
    .split('id="plane-swap')
    .slice(1)
    .map((s) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
}

beforeAll(() => setAssignmentFetcher(async () => []));
afterAll(() => setAssignmentFetcher(null));

describe("a no card names the assigned plane's route", () => {
  function assignedNo() {
    const db = makeSyntheticDb();
    addPlane(db, "N22222", "Thales");
    updateFlights(db, "N22222", [
      {
        flight_number: "UA123",
        departure_airport: "SFO",
        arrival_airport: "EWR",
        departure_time: at("19:00"),
        arrival_time: at("23:00"),
      },
    ]);
    return db;
  }

  for (const [name, path] of [
    ["undated leg", page],
    ["leg-scoped", `${page}?origin=SFO&destination=EWR`],
  ] as const) {
    test(`${name} page: Route and Departs rows, as the yes card has`, async () => {
      const { text } = await bodyOf(createApp(assignedNo()), path, UA_HOST);
      const c = card(text);
      // A no a day ahead isn't worded as final on this type (ahead-shares.ts).
      expect(c).toMatch(
        withDay(/No — UA123 on|UA123 on <day> has no Starlink plane planned/, date)
      );
      expect(c).toContain("The assigned aircraft, N22222 , has Thales Wi-Fi.");
      expect(c).toMatch(
        /Route SFO → EWR Departs [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M P[SD]T/
      );
    });
  }

  test("the API body keeps its bytes: no route added to it", async () => {
    const app = createApp(assignedNo());
    const api = await bodyOf(app, `/api/check-flight?flight_number=UA123&date=${date}`, UA_HOST);
    expect(JSON.parse(api.text)).toEqual({
      hasStarlink: false,
      confidence: "verified",
      message: "UA123 is assigned to tail N22222, verified as Thales WiFi — not Starlink.",
      flights: [],
      sameDayAlternatives: [],
    });
  });
});

describe("a swap on a leg other than the verdict's own", () => {
  const sfoDen = {
    flight_number: "UA123",
    departure_airport: "SFO",
    arrival_airport: "DEN",
    departure_time: at("19:00"),
    arrival_time: at("21:00"),
  };
  const denEwr = {
    flight_number: "UA123",
    departure_airport: "DEN",
    arrival_airport: "EWR",
    departure_time: at("22:00"),
    arrival_time: at("23:30"),
  };

  /** SFO → DEN keeps N11111; DEN → EWR goes from N22222 to N33333. */
  function secondLegSwapped() {
    const db = makeSyntheticDb();
    addPlane(db, "N11111", "Starlink");
    addPlane(db, "N22222", "Thales");
    addPlane(db, "N33333", "Starlink");
    updateFlights(db, "N11111", [sfoDen]);
    updateFlights(db, "N22222", [denEwr]);
    db.query("UPDATE flight_assignment_log SET first_seen = first_seen - 3600").run();
    updateFlights(db, "N33333", [denEwr]);
    updateFlights(db, "N22222", []);
    return db;
  }

  test("undated-leg page: the card names both legs, so the second leg's swap gets a note", async () => {
    const { text } = await bodyOf(createApp(secondLegSwapped()), page, UA_HOST);
    expect(card(text)).toContain("DEN → EWR on N33333");
    const shown = notes(text);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("Starlink gained");
    expect(shown[0]).toMatch(
      /The Denver \(DEN\) to Newark \(EWR\) leg had N22222 first\. We first saw N33333 on it /
    );
  });

  test("a page scoped to the other leg shows no note: its card names only that leg", async () => {
    const { text } = await bodyOf(
      createApp(secondLegSwapped()),
      `${page}?origin=SFO&destination=DEN`,
      UA_HOST
    );
    expect(notes(text)).toHaveLength(0);
  });

  test("a page scoped to the swapped leg keeps its one note", async () => {
    const { text } = await bodyOf(
      createApp(secondLegSwapped()),
      `${page}?origin=DEN&destination=EWR`,
      UA_HOST
    );
    const shown = notes(text);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("The Denver (DEN) to Newark (EWR) leg had N22222 first.");
  });

  test("both legs swapped: one note each, in travel order", async () => {
    const db = makeSyntheticDb();
    for (const [t, w] of [
      ["N11111", "Thales"],
      ["N44444", "Starlink"],
      ["N22222", "Thales"],
      ["N33333", "Starlink"],
    ] as const)
      addPlane(db, t, w);
    updateFlights(db, "N11111", [sfoDen]);
    updateFlights(db, "N22222", [denEwr]);
    db.query("UPDATE flight_assignment_log SET first_seen = first_seen - 3600").run();
    updateFlights(db, "N44444", [sfoDen]);
    updateFlights(db, "N11111", []);
    updateFlights(db, "N33333", [denEwr]);
    updateFlights(db, "N22222", []);
    const { text } = await bodyOf(createApp(db), page, UA_HOST);
    const shown = notes(text);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toContain("The San Francisco (SFO) to Denver (DEN) leg had N11111 first.");
    expect(shown[1]).toContain("The Denver (DEN) to Newark (EWR) leg had N22222 first.");
  });

  test("the API body carries no swap key", async () => {
    const app = createApp(secondLegSwapped());
    const api = await bodyOf(app, `/api/check-flight?flight_number=UA123&date=${date}`, UA_HOST);
    expect(api.text).not.toMatch(/swap/i);
  });
});

describe("a partial yes's other leg, which the card names with its plane", () => {
  const sfoDen = {
    flight_number: "UA123",
    departure_airport: "SFO",
    arrival_airport: "DEN",
    departure_time: at("19:00"),
    arrival_time: at("21:00"),
  };
  const denEwr = {
    flight_number: "UA123",
    departure_airport: "DEN",
    arrival_airport: "EWR",
    departure_time: at("22:00"),
    arrival_time: at("23:30"),
  };
  const icao = (leg: typeof denEwr) => ({
    ...leg,
    departure_airport: `K${leg.departure_airport}`,
    arrival_airport: `K${leg.arrival_airport}`,
  });

  /** SFO → DEN has Starlink on N11111; DEN → EWR goes from N22222 to N33333,
   * neither with Starlink, the first sighting logged as `firstDenEwr`. */
  function partialYes(firstDenEwr = denEwr) {
    const db = makeSyntheticDb();
    addPlane(db, "N11111", "Starlink");
    addPlane(db, "N22222", "Thales");
    addPlane(db, "N33333", "Viasat");
    updateFlights(db, "N11111", [sfoDen]);
    updateFlights(db, "N22222", [firstDenEwr]);
    db.query("UPDATE flight_assignment_log SET first_seen = first_seen - 3600").run();
    updateFlights(db, "N33333", [denEwr]);
    updateFlights(db, "N22222", []);
    return db;
  }

  test("the other leg's swap gets a note naming that leg", async () => {
    const { text } = await bodyOf(createApp(partialYes()), page, UA_HOST);
    const c = card(text);
    expect(c).toMatch(/Denver → Newark Route DEN → EWR Aircraft N33333/);
    const shown = notes(text);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(
      /The Denver \(DEN\) to Newark \(EWR\) leg had N22222 first\. We first saw N33333 on it /
    );
    expect(shown[0]).not.toContain("Starlink gained");
    expect(shown[0]).not.toContain("Starlink lost");
  });

  test("the leg logged under its ICAO code first still gets one note", async () => {
    const { text } = await bodyOf(createApp(partialYes(icao(denEwr))), page, UA_HOST);
    const shown = notes(text);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("The Denver (DEN) to Newark (EWR) leg had N22222 first.");
  });

  test("an other leg with no plane yet gets no note", async () => {
    const db = makeSyntheticDb();
    addPlane(db, "N11111", "Starlink");
    updateFlights(db, "N11111", [sfoDen]);
    const { text } = await bodyOf(createApp(db), page, UA_HOST);
    expect(notes(text)).toHaveLength(0);
  });

  test("the API bodies keep their bytes", async () => {
    const api = (db: ReturnType<typeof makeSyntheticDb>) =>
      bodyOf(createApp(db), `/api/check-flight?flight_number=UA123&date=${date}`, UA_HOST);
    const swapped = await api(partialYes());
    expect(swapped.text).not.toMatch(/swap/i);
    const db = makeSyntheticDb();
    addPlane(db, "N11111", "Starlink");
    addPlane(db, "N33333", "Viasat");
    updateFlights(db, "N11111", [sfoDen]);
    updateFlights(db, "N33333", [denEwr]);
    expect(swapped.text).toBe((await api(db)).text);
  });
});

describe("the verdict's own leg, logged under both spellings", () => {
  test("a swap whose first sighting used the ICAO code still gets its note", async () => {
    const sfoEwr = {
      flight_number: "UA123",
      departure_airport: "SFO",
      arrival_airport: "EWR",
      departure_time: at("19:00"),
      arrival_time: at("23:00"),
    };
    const db = makeSyntheticDb();
    addPlane(db, "N22222", "Thales");
    addPlane(db, "N33333", "Starlink");
    updateFlights(db, "N22222", [
      { ...sfoEwr, departure_airport: "KSFO", arrival_airport: "KEWR" },
    ]);
    db.query("UPDATE flight_assignment_log SET first_seen = first_seen - 3600").run();
    updateFlights(db, "N33333", [sfoEwr]);
    updateFlights(db, "N22222", []);
    const { text } = await bodyOf(createApp(db), page, UA_HOST);
    const shown = notes(text);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("N22222");
    expect(shown[0]).toContain("Starlink gained");
  });
});

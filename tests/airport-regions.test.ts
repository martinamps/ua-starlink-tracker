/**
 * "Denver, CO" and "Paris, France" (src/utils/airport-regions.ts). Until 2027
 * a city written with its state or country found no airport.
 *
 * The lines held here:
 *  - the place is found, and only where the state or country agrees:
 *    "Columbus, GA" is not Ohio's Columbus, and finds nothing;
 *  - a text that finds something as it stands is read no further;
 *  - every airport the search can offer has its state or country.
 */

import { describe, expect, test } from "bun:test";
import { clientScriptResponse, clientScriptSrc } from "../src/client/bundle";
import { airportCountry } from "../src/utils/airport-geo";
import { AIRPORT_NAMES } from "../src/utils/airport-names";
import { NAMES_BEYOND_TABLE } from "../src/utils/airport-other-names";
import { REGIONS } from "../src/utils/airport-regions";
import { isRetiredAirportCode } from "../src/utils/airport-renames";
import { foldPlace, resolveAirport, searchAirports } from "../src/utils/airport-search";

/** What a sent box does with the text: the airport, or the choices, sorted. */
const sent = (text: string): string => {
  const r = resolveAirport(text);
  if (r.kind === "code") return r.code;
  return r.kind === "choose"
    ? r.matches
        .map((m) => m.code)
        .sort()
        .join(" ")
    : "nothing";
};
const expectAll = (cases: Record<string, string>) => {
  for (const [typed, want] of Object.entries(cases)) expect(sent(typed), typed).toBe(want);
};

describe("a city with its state or country", () => {
  test("finds its airport, with a comma or without", () => {
    expectAll({
      "Denver, CO": "DEN",
      "denver co": "DEN",
      "Denver,Colorado": "DEN",
      "DENVER COLORADO": "DEN",
      "Denver, CO, USA": "DEN",
      "Denver, CO USA": "DEN",
      "San Jose, CA, USA": "SJC",
      "Denver International Airport, CO": "DEN",
      "Denver (DEN), CO": "DEN",
      "Portland, ME": "PWM",
      "Portland, OR": "PDX",
      "Rochester, NY": "ROC",
      "St. Louis, MO": "STL",
      "Saint Paul, MN": "MSP",
      "Jackson, WY": "JAC",
      "Bend, OR": "RDM",
      "Dulles, VA": "IAD",
      // The airport's own code is a word of the city's name.
      "San Diego, CA": "NZY SAN",
      "San Diego (SAN), CA": "SAN",
      "Las Vegas, NV": "LAS",
      "Eau Claire, WI": "EAU",
      "Sun Valley, ID": "SUN",
      "Dar es Salaam, Tanzania": "DAR",
      "La Guardia, NY": "LGA",
      "Honolulu, HI": "HNL",
      "San Juan, PR": "SJU",
      "Toronto, ON": "YYZ",
      "Montréal, Québec, Canada": "YUL",
      "Paris, France": "CDG ORY",
      "paris france": "CDG ORY",
      "London, UK": "LGW LHR STN",
      "Edinburgh, Scotland": "EDI",
      "Bali, Indonesia": "DPS",
      "Cancún, México": "CUN",
      "Tbilisi, Georgia": "TBS",
      "Atlanta, Georgia": "ATL",
    });
  });

  test("finds nothing where the state or country is another", () => {
    for (const typed of [
      "Columbus, GA",
      "Rochester, MN",
      "Rochester, MI",
      "Springfield, IL",
      "London, KY",
      "London, ON",
      "Vancouver, WA",
      "Hollywood, FL",
      "Las Vegas, New Mexico",
      "las vegas new mexico",
      "Newark, DE",
      "Wilmington, DE",
      "Paris, TX",
      "Paris Texas",
      "Moscow, ID",
      "Athens, GA",
    ]) {
      expect(sent(typed), typed).toBe("nothing");
      expect(searchAirports(typed).total, typed).toBe(0);
    }
  });

  test("the place is whole words: the start of a longer name is not it", () => {
    // Real towns, each the start of a name in the same state, or a word of one.
    for (const typed of ["Kent, OH", "Benton, AR", "Victor, CA", "York, NY", "Salem, NC"]) {
      expect(sent(typed), typed).toBe("nothing");
    }
  });

  test("an airport across the line still serves its city", () => {
    expectAll({
      "New York, NY": "EWR JFK LGA",
      "New York, New York, USA": "EWR JFK LGA",
      "Newark, NJ": "EWR",
      "Cincinnati, OH": "CVG",
      "Kansas City, KS": "MCI",
      "Coeur d'Alene, ID": "GEG",
      "Washington, DC": "DCA IAD",
      "Washington DC, USA": "DCA IAD",
      "Niagara Falls, NY": "BUF YYZ",
    });
  });

  test("a name begun after the comma will do, unless it is a code", () => {
    expectAll({ "Denver, Colo": "DEN", "Boston, Mass.": "BOS", "Paris, Fr": "CDG ORY" });
    // "MI" is Michigan: not the start of Minnesota or Missouri.
    expect(sent("Kansas City, MI")).toBe("nothing");
    // One letter says too little, and without a comma the name must be whole.
    expect(sent("Denver, C")).toBe("nothing");
    expect(sent("Denver Colo")).toBe("nothing");
  });

  test("a text that finds something as it stands is read no further", () => {
    expectAll({
      "San José, Costa Rica": "SJO",
      "Naples, FL": "RSW",
      "Melbourne, Australia": "MEL",
      "new mexico": "ABQ FMN HOB ROW SAF",
      usa: "USA",
    });
  });
});

describe("the table", () => {
  const offered = [...Object.keys(AIRPORT_NAMES), ...Object.keys(NAMES_BEYOND_TABLE)].filter(
    (code) => !isRetiredAirportCode(code)
  );
  const region = (name: string) => {
    const found = REGIONS.filter(({ names }) => names.includes(name));
    expect(found.length, name).toBe(1);
    return found[0].airports;
  };

  test("holds every airport the search can offer, and no other", () => {
    const held = new Set(REGIONS.flatMap(({ airports }) => airports));
    const missing = offered.filter((code) => !held.has(code));
    expect(missing, "add each to its state or country in airport-regions.ts").toEqual([]);
    expect([...held].filter((code) => !offered.includes(code))).toEqual([]);
  });

  test("agrees with the planner's own table on the country", () => {
    // Airports held on both sides of a line: Basel/Mulhouse.
    const both = ["BSL", "MLH"];
    const inUs = new Set(region("usa"));
    const inCanada = new Set(region("canada"));
    const inUk = new Set(region("united kingdom"));
    for (const code of offered) {
      expect(inUs.has(code), code).toBe(airportCountry(code) === "US");
      expect(inCanada.has(code), code).toBe(airportCountry(code) === "CA");
      expect(inUk.has(code), code).toBe(airportCountry(code) === "GB");
    }
    // The rest: the airports of one row share one country.
    for (const { names, airports } of REGIONS) {
      const countries = new Set(
        airports.filter((code) => !both.includes(code)).map((code) => airportCountry(code))
      );
      expect(countries.size, names[0]).toBeLessThanOrEqual(1);
    }
  });

  test("names are spelled as the search reads them, and two rows share one only on purpose", () => {
    const rows = new Map<string, number>();
    for (const { names, airports } of REGIONS) {
      expect(new Set(airports).size, names[0]).toBe(airports.length);
      for (const name of names) {
        expect(foldPlace(name), name).toBe(name);
        expect(name, name).not.toMatch(/\bsaint\b/);
        rows.set(name, (rows.get(name) ?? 0) + 1);
      }
    }
    const shared = [...rows].filter(([, n]) => n > 1).map(([name]) => name);
    // The US state and the country; the two Congos.
    expect(shared.sort()).toEqual(["congo", "georgia"]);
    // Two letters are a state's or a province's, never a country's.
    const short = [...rows.keys()].filter((name) => name.length === 2);
    expect(short).toHaveLength(51 + 5 + 10 + 2);
  });

  test("rides in the picker's script, not in the planner's own", async () => {
    const script = async (name: "airport-picker" | "route-planner") =>
      (clientScriptResponse(clientScriptSrc(name) as string) as Response).text();
    expect(await script("airport-picker")).toContain("rhode island");
    expect(await script("route-planner")).not.toContain("rhode island");
  });
});

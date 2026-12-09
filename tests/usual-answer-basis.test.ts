// What a flight page's standing answer rests on. A page whose answer is the
// number's band share prints the same figure as every other number in the
// band, and a later build (noindex for such pages) reads that from here.

import { describe, expect, test } from "bun:test";
import type { FlightFacts } from "../src/components/check-flight/types";
import { answersByBand, usualAnswer } from "../src/components/check-flight/usual";

function facts(over: Partial<FlightFacts> = {}): FlightFacts {
  return {
    flightNumber: "AS1416",
    airlineName: "Alaska",
    observedTotal: 0,
    observedStarlink: 0,
    prediction: null,
    typeRule: null,
    aircraftTypes: [],
    lastStarlink: null,
    routes: [],
    upcoming: [],
    siblings: [],
    ...over,
  };
}

const band = { probability: 36 / 244, label: "Mainline (737/787)" };

describe("the usual answer's basis", () => {
  test("a band share with the airline's count says whose count, and is the band", () => {
    const a = usualAnswer(
      facts({ typeRule: { ...band, fleetWide: { per: "Alaska", asOf: "2026-12-01" } } })
    );
    expect(a.sentence).toBe(
      "About 14% of the mainline 737/787 aircraft that fly AS1416 have Starlink, per Alaska's own chart (Dec 1, 2026)."
    );
    expect(a.basis).toBe("band");
    expect(
      answersByBand(
        facts({ typeRule: { ...band, fleetWide: { per: "Alaska", asOf: "2026-12-01" } } })
      )
    ).toBe(true);
  });

  test("a band share from our own list names no source, and is the band", () => {
    const f = facts({ typeRule: { ...band, fleetWide: { per: null, asOf: null } } });
    expect(usualAnswer(f).sentence).toBe(
      "About 14% of the mainline 737/787 aircraft that fly AS1416 have Starlink."
    );
    expect(answersByBand(f)).toBe(true);
  });

  test("a fixed band's yes is the band too", () => {
    const f = facts({
      flightNumber: "AS850",
      typeRule: {
        probability: 1,
        label: "Hawaiian-operated (A330/A321neo)",
        fleetWide: { per: null, asOf: null },
      },
    });
    expect(usualAnswer(f).figure).toBe("Yes");
    expect(answersByBand(f)).toBe(true);
  });

  test("an answer from the aircraft, the flight's history, checks or nothing is not", () => {
    const aircraft = facts({
      typeRule: {
        probability: 0.6,
        label: "Mainline (737/787)",
        aircraft: "The 737 MAX 8 is on both.",
      },
    });
    expect(usualAnswer(aircraft).basis).toBe("aircraft");
    const model = facts({
      prediction: { probability: 0.4, n_observations: 12, confidence: "medium" },
    });
    expect(usualAnswer(model).basis).toBe("flight_history");
    expect(usualAnswer(facts({ observedTotal: 3, observedStarlink: 1 })).basis).toBe("checks");
    expect(usualAnswer(facts()).basis).toBe("none");
    for (const f of [aircraft, model, facts()]) expect(answersByBand(f)).toBe(false);
  });
});

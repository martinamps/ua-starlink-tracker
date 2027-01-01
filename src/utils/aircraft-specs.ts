/**
 * Static aircraft specs keyed by normalized family name
 * (see normalizeAircraftType in airlines/aircraft-families.ts).
 * Seat counts reflect the operating carrier's configuration (United for the
 * shared families, Hawaiian for A330/B717, Qatar for A380). United's are the
 * fleet table of its 10-K for 2025 (E175 as 70 or 76, the 777-200 as 276 or
 * 364), with the cabins that have flown since: the 787-9 of 222 and the
 * A321XLR of 150. Alaska's own are in SPECS_BY_AIRLINE.
 *
 * Range, wingspan, length and engines carry their source beside them: the
 * maker's own document, or an FAA or EASA one, all read December 30, 2026.
 *
 * A card has no range row where the range is left out until it is checked
 * against the version flown here: 787, A319, A320, A321, A330 and E170. No card
 * has a cruise speed: some makers print a top speed and others a typical one,
 * most as a Mach number, so the cards' speeds couldn't be compared.
 *
 * Sources that recur:
 * - "FAA characteristics": the FAA's Aircraft Characteristics Database,
 *   https://www.faa.gov/airports/engineering/aircraft_char_database/aircraft_data
 * - "EASA A.064", its data sheet for the A318 to A321, issue 63,
 *   https://www.easa.europa.eu/en/downloads/16507/en
 * - FAA type certificates by number, https://drs.faa.gov
 * A "–" spans the variants an airline here flies, shortest first.
 * The first flight is the family's, or, where that version was another than
 * the one flown here, it names the version it belongs to (first_flight_of).
 *
 * No page shows B747, B747F, B777F, A220, A318, A350, A380 or E190, so their
 * sizes and engines were not checked, and their unsourced ranges are gone.
 */

import { normalizeAircraftType } from "../airlines/aircraft-families";
import { fmt } from "../components/ui/format";

export interface AircraftSpec {
  seats: number | string;
  wingspan_ft: number | string;
  length_ft: number | string;
  /** The maker's longest range in nautical miles, as it prints it; pages show
   * rangeMiles(). Two numbers are the shortest and longest of the variants. */
  range_nmi?: number | readonly [number, number];
  /** The variants the range is for, where the family has others without one. */
  range_of?: string;
  first_flight: number;
  /** The version the year belongs to, where the card's name doesn't say. */
  first_flight_of?: string;
  engines: string;
  fun_fact: string;
}

export const AIRCRAFT_SPECS: Record<string, AircraftSpec> = {
  // Boeing narrowbody
  "B737-700": {
    seats: 126,
    // Boeing, https://www.boeing.com/commercial/737ng
    wingspan_ft: 117.4,
    length_ft: 110.3,
    range_nmi: 2900,
    first_flight: 1997,
    engines: "2× CFM56-7B",
    fun_fact:
      "The first Boeing Business Jet was this fuselage on the 737-800's wings and landing gear.",
  },
  "B737-800": {
    seats: 166,
    // Boeing, https://www.boeing.com/commercial/737ng
    wingspan_ft: 117.4,
    length_ft: 129.5,
    range_nmi: 2800,
    first_flight: 1997,
    engines: "2× CFM56-7B",
    fun_fact: "Nearly 5,000 built, the most-produced jet airliner variant ever.",
  },
  "B737-900": {
    seats: 179,
    // Boeing, https://www.boeing.com/commercial/737ng
    // Its range is at the 900ER's takeoff weight, not the first 900s'.
    wingspan_ft: 117.4,
    length_ft: 138.2,
    range_nmi: 2700,
    range_of: "900ER",
    first_flight: 2000,
    engines: "2× CFM56-7B",
    fun_fact:
      "The original -900 was longer than the -800 but couldn't seat more people. Not enough exits.",
  },
  "B737-MAX8": {
    seats: 166,
    // Boeing, https://www.boeing.com/commercial/737max
    wingspan_ft: 117.8,
    length_ft: 129.5,
    range_nmi: 3500,
    first_flight: 2016,
    engines: "2× CFM LEAP-1B",
    fun_fact:
      "Grounded in the U.S. for 20 months after two crashes, the longest grounding of a U.S. airliner.",
  },
  "B737-MAX9": {
    seats: 179,
    // Boeing, https://www.boeing.com/commercial/737max
    wingspan_ft: 117.8,
    length_ft: 138.2,
    range_nmi: 3300,
    first_flight: 2017,
    engines: "2× CFM LEAP-1B",
    fun_fact: "Yes, this is the type that lost a door plug mid-flight in January 2024.",
  },
  "B737-MAX10": {
    seats: 191,
    // Boeing, https://www.boeing.com/commercial/737max
    // No page shows this card until one is delivered.
    wingspan_ft: 117.8,
    length_ft: 143.7,
    range_nmi: 3100,
    first_flight: 2021,
    engines: "2× CFM LEAP-1B",
    fun_fact:
      "So long its landing gear stretches taller for takeoff, or the tail would hit the runway.",
  },
  B757: {
    seats: "176–234",
    // Boeing's airport planning manual, Rev H (wingspan without winglets),
    // https://www.boeing.com/content/dam/boeing/v2/airports/acaps/757_Rev_H.pdf
    // With winglets: https://www.aviationpartnersboeing.com/products_757_200.php
    // Engines: EASA IM.A.205, https://www.easa.europa.eu/en/downloads/7246/en
    // Range for the 757-300 and the 757-200, two classes, Rolls-Royce engines, at the
    // highest weight Boeing offers and without winglets,
    // https://www.boeing.com/content/dam/boeing/v2/company/startupboeing/historical/757_passenger.pdf
    wingspan_ft: "124.8–134.6",
    length_ft: "155.3–178.6",
    range_nmi: [3190, 3685],
    first_flight: 1982,
    engines: "2× RR RB211",
    fun_fact: "Pilots love how overpowered it is. Boeing stopped building it in 2004.",
  },
  B717: {
    seats: 128,
    // Boeing's airport planning manual, Rev B,
    // https://www.boeing.com/content/dam/boeing/v2/airports/acaps/717.pdf
    // Engines: FAA type certificate A6WE.
    // Range of the basic aircraft; Boeing's longer 2,055 nmi needs extra fuel tanks,
    // https://www.boeing.com/content/dam/boeing/v2/company/startupboeing/historical/717_passenger.pdf
    wingspan_ft: 93.3,
    length_ft: 124.0,
    range_nmi: 1415,
    first_flight: 1998,
    engines: "2× RR BR715",
    fun_fact:
      "Really a McDonnell Douglas MD-95. Boeing inherited it in the 1997 merger and renamed it.",
  },
  // Boeing widebody
  B747: {
    seats: "364–467",
    wingspan_ft: 224.4,
    length_ft: 250.2,
    first_flight: 1969,
    engines: "4× GEnx-2B67",
    fun_fact: "The original jumbo. Boeing built the world's largest building by volume to make it.",
  },
  B747F: {
    seats: "—",
    wingspan_ft: 224.4,
    length_ft: 250.2,
    first_flight: 2010,
    engines: "4× GEnx-2B67",
    fun_fact:
      "The nose swings up so cargo loads straight through the front. That's why the cockpit sits in the hump.",
  },
  B767: {
    seats: "167–231",
    // Boeing's airport planning manual, Rev K: the 300ER without winglets to the 400ER,
    // https://www.boeing.com/content/dam/boeing/v2/airports/acaps/767_REV_K.pdf
    // Engines: EASA IM.A.035, https://www.easa.europa.eu/en/downloads/7454/en
    // Range for the 767-400ER (GE) and the 767-300ER (Pratt & Whitney), two classes,
    // at the highest weight Boeing offers, pages 25 and 26,
    // https://www.boeing.com/content/dam/boeing/v2/company/startupboeing/historical/767_passenger.pdf
    wingspan_ft: "156.1–170.3",
    length_ft: "180.3–201.3",
    range_nmi: [5500, 5720],
    // September 26, 1981, by the 767-200, which no airline here flies,
    // https://aerospaceglobalnews.com/news/boeing-767-history-background-legacy-guide/
    first_flight: 1981,
    first_flight_of: "767-200",
    engines: "2× GE CF6-80C2 or PW4000",
    fun_fact:
      "One of the first widebodies flown by just two pilots. Flight engineers were not fans.",
  },
  B777: {
    seats: "276–364",
    // Boeing, https://www.boeing.com/commercial/777, gives 7,500 nmi for the 200ER
    // and the 300ER alike. United also flies 777-200s that aren't ERs; no figure
    // for those. Sizes are the 200 to the 300ER.
    // Engines: EASA IM.A.003, https://www.easa.europa.eu/en/downloads/7521/en
    wingspan_ft: "199.9–212.6",
    length_ft: "209.1–242.3",
    range_nmi: 7500,
    range_of: "ER models",
    first_flight: 1994,
    engines: "2× PW4000 or GE90",
    fun_fact:
      "The 777-300ER's GE90-115B is the most powerful jet engine in airline service, with a fan nearly as wide as a 737's cabin.",
  },
  B777F: {
    seats: "—",
    wingspan_ft: 212.6,
    length_ft: 209.1,
    first_flight: 2008,
    engines: "2× GE90-110B1",
    fun_fact:
      "Hauls 102 tonnes of freight on two engines, which made four-engine freighters a hard sell.",
  },
  B787: {
    seats: "222–318",
    // Boeing, https://www.boeing.com/commercial/787
    // Its ranges for the 787-9 and 787-10 are at takeoff weights the FAA cleared in
    // March 2026, for aircraft assembled since December 2025. Range left out until
    // it is checked against the version flown here.
    wingspan_ft: 197.3,
    length_ft: "186.1–224.1",
    // December 15, 2009, https://boeing.mediaroom.com/2009-12-15-Boeing-787-Dreamliner-Completes-First-Flight
    // That it was a 787-8: https://en.wikipedia.org/wiki/Boeing_787_Dreamliner
    first_flight: 2009,
    first_flight_of: "787-8",
    engines: "2× GEnx-1B",
    fun_fact:
      "Higher cabin humidity and a lower cabin altitude than older jets, so you land a little less wrecked.",
  },
  // Airbus
  A220: {
    seats: "120–160",
    wingspan_ft: 115.1,
    length_ft: 127.0,
    first_flight: 2015,
    engines: "2× PW1500G",
    fun_fact: "Designed by Bombardier as the CSeries. Airbus took it over in 2018 and renamed it.",
  },
  A318: {
    seats: "107–132",
    wingspan_ft: 111.9,
    length_ft: 103.2,
    first_flight: 2002,
    engines: "2× CFM56-5B or PW6000",
    fun_fact: "The smallest A320-family jet. Only 80 were built.",
  },
  A319: {
    seats: 126,
    // EASA A.064. The A319-131 has the V2522-A5 and the A319-132 the V2524-A5.
    // Wingspan without sharklets.
    wingspan_ft: 111.9,
    length_ft: 111.0,
    first_flight: 1995,
    engines: "2× IAE V2500-A5",
    fun_fact: "Shorter than the A320 but with more range: the same fuel, fewer people.",
  },
  A320: {
    seats: 150,
    // EASA A.064, for the A320-232. Wingspan without sharklets.
    wingspan_ft: 111.9,
    length_ft: 123.3,
    first_flight: 1987,
    engines: "2× IAE V2527-A5",
    fun_fact:
      "First airliner flown with a sidestick instead of a control yoke, which scandalized pilots in 1987.",
  },
  A321: {
    seats: "150–200",
    // EASA A.064, for the A321neo.
    wingspan_ft: 117.5,
    length_ft: 146.0,
    first_flight: 2016,
    engines: "2× PW1133G-JM",
    fun_fact: "Airbus's best-seller today, flying routes that once needed a widebody.",
  },
  A330: {
    seats: 278,
    // EASA A.004, for the A330-200, https://www.easa.europa.eu/en/downloads/7518/en
    wingspan_ft: 197.8,
    length_ft: 193.0,
    // 1992 was the A330-300,
    // https://airwaysmag.com/new-post/a330-200-takes-to-the-skies
    first_flight: 1997,
    first_flight_of: "A330-200",
    // Hawaiian's: 23 flying with Rolls-Royce engines and Trent 700s ordered for
    // one more in February 2017, and it flies 24,
    // https://www.adsgroup.org.uk/knowledge/industry-member-news/rolls-royce-wins-trent-700-order-from-hawaiian-airlines/
    engines: "2× RR Trent 700",
    fun_fact:
      "Same fuselage width as the 1972 A300. Airbus has been stretching that tube for 50 years.",
  },
  A350: {
    seats: "—",
    wingspan_ft: 212.4,
    length_ft: 219.2,
    first_flight: 2013,
    engines: "2× RR Trent XWB-84",
    fun_fact: "Over half the airframe is carbon fiber, which doesn't corrode like aluminum.",
  },
  A380: {
    seats: 517,
    wingspan_ft: 261.6,
    length_ft: 238.5,
    first_flight: 2005,
    engines: "4× RR Trent 900 or EA GP7200",
    fun_fact: "So big that airports rebuilt gates and taxiways for it. Airbus stopped after 251.",
  },
  // Regional jets
  E175: {
    seats: "70–76",
    // Embraer's airport planning manual: wingspan with the first winglets and with
    // the longer wingtips, https://www.embraer.com/media/g2tdpwcc/e175-apm_apm_175-1.pdf
    // Range for the LR with every seat taken, the version flown here (the heavier
    // AR's is 2,200 nmi), Embraer's data sheet,
    // https://www.embraer.com/media/5hun3qcb/e175_spec.pdf
    // Engines: FAA type certificate A56NM.
    wingspan_ft: "85.3–93.9",
    length_ft: 103.9,
    range_nmi: 2150,
    first_flight: 2003,
    engines: "2× GE CF34-8E",
    fun_fact:
      "Seated for 76 at most in the US, the cap in pilot scope clauses. One more seat and mainline pilots would have to fly it.",
  },
  E170: {
    seats: 70,
    // FAA characteristics; engines, FAA type certificate A56NM.
    wingspan_ft: 85.3,
    length_ft: 98.1,
    first_flight: 2002,
    engines: "2× GE CF34-8E",
    fun_fact: "The original E-Jet. The E175 and E190 are stretches of it.",
  },
  E190: {
    seats: "96–114",
    wingspan_ft: 94.3,
    length_ft: 118.9,
    first_flight: 2004,
    engines: "2× GE CF34-10E",
    fun_fact: "Seated 2-2 throughout, so there is no middle seat anywhere on board.",
  },
  "ERJ-145": {
    seats: 50,
    // For the ERJ-145XR, the one United Express flies; the others are 65.8 ft wide.
    // Embraer's airport planning manual, figure 2.2,
    // https://www.embraer.com/media/2q1d040a/erj-emb-145_apm_140.pdf
    // Range: https://www.embraer.com/erjs/erj145xr/en/ (its "3,057km" beside the
    // 2,000 nm is a slip: the manual's figure 3.2.1 shows 2,000 nm with 50 aboard)
    // Engines: EASA IM.A.032, https://www.easa.europa.eu/en/downloads/7461/en
    wingspan_ft: 68.9,
    length_ft: 98.0,
    range_nmi: 2000,
    // By July 9, 2001; 1995 was the first ERJ-145,
    // https://aviationweek.com/embraers-erj-145-xr-makes-first-flight-company-reports
    first_flight: 2001,
    first_flight_of: "145XR",
    engines: "2× RR AE 3007",
    fun_fact: "Seated 1-2, so a third of the cabin gets a window and an aisle to itself.",
  },
  "CRJ-200": {
    seats: 50,
    // Bombardier's airport planning manual CSP A-020, Rev 8,
    // https://customer.aero.bombardier.com/webd/BAG/CustSite/BRAD/RACSDocument.nsf/51aae8b2b3bfdf6685256c300045ff31/ec63f8639ff3ab9d85257c1500635bd8/$FILE/ATT1ES4H.pdf/CRJ200APMR8.pdf
    // Engines: EASA IM.A.673, https://www.easa.europa.eu/en/downloads/111186/en
    // Range: MHIRJ, which holds the CRJ's type certificate,
    // https://mhirj.com/en/products-and-services/crj-series
    wingspan_ft: 69.7,
    length_ft: 87.8,
    range_nmi: 1400,
    // November 13, 1995; 1991 was the CRJ100. Aircraft Commerce's CRJ guide,
    // https://www.aircraft-commerce.com/wp-content/uploads/aircraft-commerce-docs/Aircraft%20guides/CRJ%20FAMILY%20CF34%20FAMILY/ISSUE66_CRJGUIDE.pdf
    first_flight: 1995,
    engines: "2× GE CF34-3B1",
    fun_fact: "A stretched Challenger business jet, which is why the windows sit so low.",
  },
  // Seats from United's release (Dec 16, 2026); the rest is the CRJ200
  // airframe's, bar the first flight, which is the rebuilt type's own year.
  "CRJ-450": {
    seats: 41,
    // Range: MHIRJ's own figure for the CRJ450, https://mhirj.com/en/products-and-services/crj-series
    wingspan_ft: 69.7,
    length_ft: 87.8,
    range_nmi: 1800,
    first_flight: 2026,
    engines: "2× GE CF34-3B1",
    fun_fact: "United First has a luggage closet where the overhead bins would be.",
  },
  "CRJ-550": {
    seats: 50,
    // The CRJ700's airframe and engines, FAA type certificate A21EA-1.
    // Range at its takeoff weight of 65,000 lb: MHIRJ,
    // https://mhirj.com/en/products-and-services/crj-series
    wingspan_ft: 76.3,
    length_ft: 106.1,
    range_nmi: 1000,
    first_flight: 2019,
    engines: "2× GE CF34-8C",
    fun_fact:
      "United yanked 20 seats out of a 70-seater to make room for more first class and a snack bar.",
  },
  "CRJ-700": {
    seats: 70,
    // Bombardier's airport planning manual CSP B-020, Rev 15,
    // https://customer.aero.bombardier.com/webd/BAG/CustSite/BRAD/RACSDocument.nsf/51aae8b2b3bfdf6685256c300045ff31/ec63f8639ff3ab9d85257c1500635bd8/$FILE/ATTE8Q23.pdf/CRJ700APMR15.pdf
    // Engines (CF34-8C1 or -8C5B1): FAA type certificate A21EA-1.
    // Range: MHIRJ, which holds the CRJ's type certificate,
    // https://mhirj.com/en/products-and-services/crj-series
    wingspan_ft: 76.3,
    length_ft: 106.1,
    range_nmi: 1400,
    first_flight: 1999,
    engines: "2× GE CF34-8C",
    fun_fact: "Bigger overhead bins than the CRJ200, so your carry-on might actually fit.",
  },
};

/** What differs by airline where it flies a family above in versions or cabins
 * of its own. Alaska's seats are its fleet page's, "As of October 2026",
 * https://news.alaskaair.com/current-fleet/, Hawaiian's aircraft included. Of
 * the 787 it flies only the 787-9, and of the 737-900 only the 900ER. */
const ALASKA_AIR_GROUP_SPECS: Readonly<Record<string, Partial<AircraftSpec>>> = {
  "B737-700": { seats: 124 },
  "B737-800": { seats: 161 },
  // September 1, 2006, https://boeing.mediaroom.com/2006-09-05-Boeing-Next-Generation-737-900ER-Takes-Flight
  "B737-900": { seats: 178, first_flight: 2006, first_flight_of: "900ER" },
  "B737-MAX8": { seats: 161 },
  "B737-MAX9": { seats: 178 },
  // Length: https://www.boeing.com/commercial/787. First flight: September 17,
  // 2013, https://boeing.mediaroom.com/2013-09-17-Boeing-Flies-First-787-9-Dreamliner
  B787: { seats: 300, length_ft: 206.1, first_flight: 2013, first_flight_of: "787-9" },
  A321: { seats: 189 },
  E175: { seats: 76 },
};
const SPECS_BY_AIRLINE: Readonly<Record<string, Readonly<Record<string, Partial<AircraftSpec>>>>> =
  {
    AS: ALASKA_AIR_GROUP_SPECS,
    HA: ALASKA_AIR_GROUP_SPECS,
  };

const MILES_PER_NMI = 1.15078;

/** The range as pages print it, in statute miles to the nearest ten; null when
 * the spec has none, and the row is left out. */
export function rangeMiles(spec: AircraftSpec): { value: string; unit: string } | null {
  if (spec.range_nmi === undefined) return null;
  const value = [spec.range_nmi]
    .flat()
    .map((nmi) => fmt(Math.round((nmi * MILES_PER_NMI) / 10) * 10))
    .join("–");
  return { value, unit: spec.range_of ? `mi (${spec.range_of})` : "mi" };
}

/** The first flight as pages print it: the year, and the version where the
 * card's name doesn't say which it was. */
export function firstFlight(spec: AircraftSpec): string {
  return spec.first_flight_of
    ? `${spec.first_flight} (${spec.first_flight_of})`
    : String(spec.first_flight);
}

/** A family's specs as `airline` flies it; null for a family we hold none for. */
export function aircraftSpecFor(family: string, airline: string | null): AircraftSpec | null {
  const spec = AIRCRAFT_SPECS[family];
  if (!spec) return null;
  const own = airline ? SPECS_BY_AIRLINE[airline]?.[family] : undefined;
  return own ? { ...spec, ...own } : spec;
}

/**
 * Live TV on the seatback (United + DISH, Sept 2026) needs a Starlink jet AND
 * a seatback screen, and we hold no per-tail screen data. So this is a
 * type-level hedge, never a promise: the newer mainline types are built around
 * seatback screens, some older 737-800/-900 cabins lack them, and United
 * Express regional jets have none. Unlisted mainline types stay "possible"
 * rather than "no" — absence of data is not a verified negative.
 */
export type SeatbackLiveTv = "likely" | "possible" | "no";

export const SEATBACK_LIVE_TV_LIKELY_FAMILIES: readonly string[] = [
  "A321",
  "B737-MAX8",
  "B737-MAX9",
  "B737-MAX10",
  "B777",
  "B787",
];

export function seatbackLiveTv(
  fleet: string | null | undefined,
  aircraftType: string | null | undefined
): SeatbackLiveTv {
  if (fleet !== "mainline") return "no";
  return SEATBACK_LIVE_TV_LIKELY_FAMILIES.includes(normalizeAircraftType(aircraftType))
    ? "likely"
    : "possible";
}

export const SEATBACK_LIVE_TV_COPY: Record<SeatbackLiveTv, string> = {
  likely: "Live TV: likely on domestic flights (this type has seatback screens).",
  possible:
    "Live TV: possible on domestic flights (some older cabins of this type have no working seatback screen).",
  no: "Live TV: no seatback screens on United Express; stream on your own device.",
};

/**
 * The install pipeline's station codes, spelled out for readers: the /fleet
 * pipeline and the shop-exit notes (database/shop-exit.ts) word them alike.
 */

// Mod-line stations as the progress sheets abbreviate them. Only entries we're
// sure of — an unlisted code renders as the bare code rather than a guess.
export const STATION_NAMES: Record<string, string> = {
  MLB: "Melbourne, FL",
  MIA: "Miami, FL",
  LCQ: "Lake City, FL",
  BFM: "Mobile, AL",
  GSO: "Greensboro, NC",
  RFD: "Rockford, IL",
  MCO: "Orlando, FL",
  IAB: "Wichita, KS",
  PNS: "Pensacola, FL",
  GYR: "Goodyear, AZ",
  ROW: "Roswell, NM",
  ILN: "Wilmington, OH",
  INT: "Winston-Salem, NC",
  SAL: "San Salvador, El Salvador",
  BQN: "Aguadilla, Puerto Rico",
  XMN: "Xiamen, China",
  HKG: "Hong Kong",
  GIG: "Rio de Janeiro, Brazil",
  SFO: "San Francisco, CA",
  LAX: "Los Angeles, CA",
  IAH: "Houston, TX",
  EWR: "Newark, NJ",
  ORD: "Chicago, IL",
  GUM: "Guam",
  MDE: "Medellín, Colombia",
  PEK: "Beijing, China",
  SIN: "Singapore",
  FTW: "Fort Worth, TX",
  AMA: "Amarillo, TX",
  VCV: "Victorville, CA",
  CWF: "Lake Charles, LA",
  SAT: "San Antonio, TX",
  TPA: "Tampa, FL",
  PDX: "Portland, OR",
};

/**
 * The station a progress-workbook row may be said to be at, or null when the
 * workbook's label is not to be repeated. Its legend calls one line ILN, yet
 * every jet it put there that we could place was at Wichita: of 13 from 28 Nov
 * to 24 Dec 2026, 8 flew their ferry out of IAB, 1 flew in there, and the fleet
 * sheet's own shop notes put 2 more there. So those rows name no place.
 */
export function workbookStation(code: string | null): string | null {
  return code === "ILN" ? null : code;
}

// "MLB (Melbourne, FL)" — the code stays first so the vocabulary gets taught,
// not replaced; an unknown code renders bare.
export function stationPhrase(code: string): string {
  const name = STATION_NAMES[code];
  return name ? `${code} (${name})` : code;
}

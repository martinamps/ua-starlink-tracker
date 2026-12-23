/**
 * The three-letter ICAO designator of each airline the hub lists by IATA code
 * but doesn't answer by flight (rollout-facts.ts, untracked-airline.ts), to
 * that IATA code. People type the designator a flight tracker shows (SWA123,
 * UAE215, KLM641); hubFlightSpelling reads it as the airline's IATA number,
 * which gets the airline's dated card where it has a fact of its own. One
 * listed with none yet (JetSMART, Volaris on 22 Dec 2026) still gets the bare
 * refusal. The airlines the registry holds carry their own `icao` and
 * are not repeated here.
 *
 * Read from OpenFlights' airline list and, where that is out of date or
 * silent, the airline's Wikipedia infobox (Brussels, ITA, Discover, Lufthansa
 * City, LEVEL, JSX, Air Seoul, JetSMART, Norwegian, Gulf Air, Vietjet, TUI,
 * Wizz Air, LATAM; 20 Dec 2026). A sister company's designator is left out.
 * One with an IATA code of its own (Wizz Air Malta's WMT is W4, easyJet
 * Europe's EJU is EC) is not a spelling of the parent's numbers. One flying
 * the parent's numbers (LATAM Brasil's TAM on LA, Eurowings Europe's EWL on
 * EW) waits until the asked-airline log shows people typing it.
 */
export const CARD_AIRLINE_ICAO: Readonly<Record<string, string>> = {
  AAL: "AA",
  AAR: "OZ",
  AAY: "G4",
  ABL: "BX",
  ACA: "AC",
  AMX: "AM",
  ANA: "NH",
  ANZ: "NZ",
  ASV: "RS",
  AUA: "OS",
  AZU: "AD",
  BAW: "BA",
  BEL: "SN",
  BTI: "BT",
  CAL: "CI",
  CEB: "5J",
  CMP: "CM",
  CPA: "CX",
  DAL: "DL",
  DLA: "EN",
  DLH: "LH",
  EDW: "WK",
  ELY: "LY",
  ETD: "EY",
  ETH: "ET",
  EWG: "EW",
  EZY: "U2",
  FDB: "FZ",
  FFT: "F9",
  FIN: "AY",
  GFA: "GF",
  HVN: "VN",
  IBE: "IB",
  ITY: "AZ",
  JAT: "JA",
  JBU: "B6",
  JNA: "LJ",
  JST: "JQ",
  JSX: "XE",
  KAL: "KE",
  KLM: "KL",
  LAN: "LA",
  LHX: "VL",
  LOT: "LO",
  LVL: "LL",
  MAS: "MH",
  NOZ: "DY",
  OCN: "4Y",
  PAL: "PR",
  QFA: "QF",
  RAM: "AT",
  SIA: "SQ",
  SWA: "WN",
  SWR: "LX",
  TAP: "TP",
  THT: "TN",
  THY: "TK",
  TOM: "BY",
  UAE: "EK",
  VJC: "VJ",
  VLG: "VY",
  VOI: "Y4",
  WJA: "WS",
  WZZ: "W6",
};

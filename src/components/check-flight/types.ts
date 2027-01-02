import type { AheadNote } from "../../airlines/ahead-shares";
import type { StarlinkBasis } from "../../airlines/starlink-basis";
import type { CoveredFlight, LatestFlight } from "../../api/latest-flights";
import type { OddsNote } from "../../api/odds-note";
import type {
  AssignedLeg,
  CheckFlightBody,
  DayLeg,
  RouteDropped,
  RouteNext,
} from "../../client/flight-answer";
import type { NextFlightAnswer } from "../../client/next-flight";
import type { UsualPlane } from "../../client/usual-plane";
import type { RouteUnread } from "../../observability/view-words";
import type { TypeOutlookRef } from "../outlook-copy";
import type { UnseenFlight, UnseenRoute } from "./unseen";

export interface FlightRouteFact {
  departure_airport: string;
  arrival_airport: string;
  /** FlightRoutePair's count: for order only, never printed. */
  times: number;
  dur_sec: number | null;
  /** Newest evidence for this leg (unix seconds); null when the row carries none. */
  last_seen_at: number | null;
  /** The same as YYYY-MM-DD at the departure airport, the day the latest flights
   * give a departure. Only on a row `routesFlown` dates by a departure;
   * the list works out the others' (lastSeenDay). */
  last_seen_on?: string | null;
  /** The number flies it now: a departure on it is still to come, or it is one of
   * `covers`. Only on a row of `routesFlown`; absent on a route only seen earlier. */
  current?: "scheduled" | "seen";
  /** Whether /route-planner/{dep}/{arr} serves; false renders the pair unlinked. */
  linkable: boolean;
}

export interface FlightUpcomingDeparture {
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
  /** YYYY-MM-DD at the departure airport: the date a traveller books and the
   * date the lookup answers for. Null when the airport's zone is unknown. */
  departure_local_date?: string | null;
  /** IANA zone of the departure airport, for rendering local clock time. */
  departure_tz?: string | null;
  tail_number: string;
  aircraft_type: string | null;
  /** The slot's operating airline: a partner's plane (Hawaiian's, on an
   * Alaska number) has no page on this host. Absent on a stored no. */
  airline?: string;
  /** The slot's current tail passes the equipped test the verdict uses. */
  starlink: boolean;
  /** It passes on a listing our checks haven't verified. */
  probably?: boolean;
  /** It passes on our list alone, at an airline whose yes says so (yesBasis). */
  likely?: boolean;
  wifiLabel: string;
  /** Its label is "Not confirmed" because we hold neither its type nor a
   * settled reading of its Wi-Fi (getUnreadUntypedTails), not because a list names it. */
  unread?: boolean;
  /** When the schedule row that names the plane was read; absent on a
   * stored answer but for a `likely` one, which its age may turn to "planned". */
  last_updated?: number;
}

/** The next departure our own rows name an aircraft for, with that aircraft's
 * settled answer: what the undated page opens with instead of odds. The rows
 * are the schedule's or, for a plane it doesn't hold (yet), an earlier
 * lookup's log. */
export interface AssignedDeparture {
  hasStarlink: boolean;
  /** Observed on Starlink, as against listed and not yet observed. Always true on a no. */
  verified: boolean;
  /** What a yes rests on where the airline's site never shows Wi-Fi; absent
   * on a no, and where our check reads the Wi-Fi (United). */
  basis?: StarlinkBasis;
  /** On a plane counted by the community sheet's listing alone: the sentence
   * with the listing's day, and that we haven't verified it (listingNote). */
  listing?: string;
  /** On a no whose plane the community sheet lists with Starlink: its own page
   * says "Not confirmed", and so does this answer. The sentence that says why
   * (unconfirmedNote). */
  unconfirmed?: string;
  tail: string;
  aircraft: string | null;
  /** The Wi-Fi a no names ("Panasonic", "no", "non-Starlink"); null on a yes. */
  wifi: string | null;
  origin: string;
  destination: string;
  departure: number;
  /** IANA zone of the departure airport: the date printed is the traveller's. */
  departureZone: string;
  /** When our data last showed this aircraft on the departure (unix seconds). */
  seenAt: number;
  /** On an answer given hours ahead: how far to trust it (ahead-shares.ts). */
  ahead?: AheadNote;
  /** Set where no list of ours names the aircraft and the airline's own count
   * for its type is the answer (an unlisted Alaska 737 or 787): then
   * hasStarlink and verified are false and wifi is null, and the page words
   * it as that count, never as a no of our own. */
  byType?: {
    /** The type's share, below 1: none connected is 0. */
    probability: number;
    /** What the count says of this aircraft, in sentences. */
    counted: string;
    /** The airline's own line for the type that `counted` quotes; null where
     * its chart has no line for the type. For the search snippet, which has
     * no room for `counted` whole. */
    count: {
      airline: string;
      aircraft: string;
      connected: number;
      total: number;
      /** Of the type, how many our list names. */
      named: number;
      asOf: string;
    } | null;
  };
}

/**
 * A departure the number's times on the days we hold put before the assigned
 * one, for which we have no answer, or which is cancelled: the flight a reader
 * at the gate may be on while the page's settled answer is a later departure's.
 */
export interface UnheldDeparture {
  /** Both null when the days we know do not agree on the route this day
   * flies: the day is named and no airport is. */
  origin: string | null;
  destination: string | null;
  /** When we expect it to leave (unix seconds); with no route, the soonest
   * of the times it may. */
  expected: number;
  /** IANA zone of the departure airport; with no route, of the airport that
   * `expected` is read at. */
  zone: string;
  /** YYYY-MM-DD at the departure airport: the dated page that looks it up. */
  date: string;
  /** `expected` is this date's own logged time; otherwise the clock time the
   * number leaves this airport at on its nearest known day, which does not
   * show that it flies on this one. */
  scheduled: boolean;
  /** A lookup logged an aircraft off the Starlink list for it, which this
   * page has no settled answer to open with; the dated page says what we
   * hold of that plane. Never set without `scheduled`. */
  named: boolean;
  /** Listed as cancelled, as its dated page says; not `confirmed` where only
   * one plane's schedule has it so. Never `named`. */
  cancelled?: { confirmed: boolean };
  /** On a row with no route, on a date we hold another departure of the
   * number for: the leg its airport last flew, which our days no longer
   * settle. Its check asks about this leg, since the date alone answers the
   * held one and looks nothing up. */
  sameDayLeg?: { origin: string; destination: string };
}

/** One departure of a FlightDay: `unheld` or `cancelled` in place of an
 * answer, or none of the three where our rows name a plane whose Wi-Fi we
 * don't know. */
export interface DayDeparture {
  at: number;
  /** Null where the day's route isn't settled (UnheldDeparture). */
  origin: string | null;
  destination: string | null;
  answer?: AssignedDeparture | null;
  unheld?: UnheldDeparture;
  cancelled?: { confirmed: boolean };
}

/** A day the undated page answers for at its top (src/server/flight-days.ts). */
export interface FlightDay {
  /** YYYY-MM-DD at the departure airport. */
  date: string;
  /** IANA zone the date is read in. */
  zone: string;
  /** The leg the page was asked about, which its day's page is asked about too.
   * Null where one airport was given and more than one leg, or none, has it. */
  leg?: { origin: string; destination: string } | null;
  /** Soonest first; empty for a day we hold nothing for. */
  departures: DayDeparture[];
}

/** What a day's own page answers, worded for its line on the undated page. */
export interface DaySaid {
  word: string;
  /** Set where that page's answer is settled without another look-up: a plane,
   * every plane alike, or a cancelled flight. Absent beside odds. */
  found?: NextFlightAnswer;
}

/** Server-assembled facts for a /check-flight/{fn} permalink — the page's
 * unique crawlable substance; the client lookup flow layers on top. */
export interface FlightFacts {
  flightNumber: string;
  airlineName: string;
  /** United.com (or the carrier's verifier) checks of aircraft on this number,
   * whole log, not departures; see observedSince. */
  observedTotal: number;
  observedStarlink: number;
  /** Earliest check counted in observedTotal (unix seconds). */
  observedSince?: number | null;
  /** The site read, set where those readings show which aircraft flies and never its Wi-Fi:
   * observedStarlink then counts sightings of an aircraft whose type has Starlink
   * and the rest sightings of one whose type doesn't. A type still being fitted is
   * in neither, so the two never add up to "every time we looked". */
  aircraftSite?: string;
  /** The per-flight model's answer: the same number /api/predict-flight and
   * MCP predict_flight_starlink give. Null for carriers without a model. */
  prediction?: {
    probability: number;
    n_observations: number;
    /** Those of them still to leave, on the plane down to fly them. */
    n_planned?: number;
    confidence: "high" | "medium" | "low";
    /** Where the figure came from; a fleet_prior_* method with no
     * observations is the estimate for a new number. */
    method?: string;
    /** What the odds rest on, where that is no recent flights (src/api/odds-rest.ts). */
    rest?: string;
    /** None of those flights is recent. */
    old?: true;
    /** For a route the number has just got: how few flights the odds rest on. */
    fewNote?: string;
  } | null;
  /** The undated page says "Unlikely" in place of `prediction`'s odds: the
   * flight nearly always gets a type without Starlink (src/api/usual-plane.ts).
   * Set for the page alone, as on a dated answer. */
  usualPlane?: UsualPlane;
  /** For carriers whose flight-number band fixes the aircraft type (AS800–999
   * on Hawaiian widebodies): that band's Starlink share, the API's "type" answer. */
  typeRule?: {
    /** Null where the aircraft we know leaves no single share to quote. */
    probability: number | null;
    label: string;
    /** Set when the aircraft we know on this number, not the band alone,
     * decided the answer: the answer in prose. */
    aircraft?: string;
    /** The one fact of `aircraft` for a traveller choosing a day
     * (AircraftBasis.brief): the undated page's text opens with it, and keeps
     * `aircraft` in its history. */
    brief?: string;
    /** The airline's own count behind `probability`, with the chart's date. */
    count?: { connected: number; total: number; asOf: string };
    /** Set when `aircraft` already says when to check again (the CRJ450
     * route note), so the page adds no timing line of its own. */
    saysWhen?: true;
    /** Set when partners fly the number, or may, so `aircraft` is all there is
     * to say of it, for any date (partner-numbers.ts). */
    partner?: true;
    /** Set when `probability` is the band's own share, the same for every
     * number in the band: `per` names the airline whose chart counted it, on
     * `asOf`, or is null where the share is the tails we list. */
    fleetWide?: { per: string; asOf: string } | { per: null; asOf: null };
    /** Set beside a yes for a number we haven't seen lately. */
    unseen?: UnseenFlight;
  } | null;
  /** On a page opened for one route the number hasn't been seen on for a while:
   * in place of odds, which would be those of the routes it flies now. */
  unseenRoute?: UnseenRoute;
  aircraftTypes: string[];
  /** Newest flown departure of the number on a plane we held as Starlink when
   * it was logged (often our own poll of that plane): a dated fact, not odds.
   * Set only where the answer is priced by the airline's chart. */
  starlinkFlown?: {
    tail: string;
    airline: string;
    aircraftType: string | null;
    flightNumber: string;
    depDate: string;
    /** Our list alone counts the plane. */
    likely?: true;
  } | null;
  /** Newest check that found Starlink on this number: a check time, not a departure. */
  lastStarlink: { tail: string; checked_at: number } | null;
  routes: FlightRouteFact[];
  /** Set on a page opened for one leg alone: that leg as the page may name it,
   * null where the number isn't seen to fly it (askedLegFlown), or has left the
   * route the page would be named for. */
  askedLeg?: { origin?: string; destination?: string } | null;
  upcoming: FlightUpcomingDeparture[];
  /** The soonest departure whose aircraft's status is settled: the first
   * slot's, or a logged lookup's where that departs sooner. */
  nextAssigned?: AssignedDeparture | null;
  /** Departures expected before nextAssigned's that we have no answer for,
   * soonest first. Set on the undated page only, and only beside nextAssigned. */
  unheld?: UnheldDeparture[];
  /** The undated page's first lines, a day each: that of the departure it
   * opens with, and the one after. Set on that page only. */
  days?: FlightDay[];
  /** What each day's own page says for the lines `days` holds no plane for, by
   * that page's address (src/server/day-said.ts). */
  daySaid?: Record<string, DaySaid>;
  /** Other marketing flight numbers on this flight's primary route — sibling
   * permalinks, so the corpus links laterally instead of only via /routes. */
  siblings: string[];
  /** Newest sighting (unix sec) when the flight has gone quiet long enough to
   * say so on the page; null otherwise. */
  notObservedSince?: number | null;
  /** Departure airports of `routes` whose /routes/{airport} page serves, each once:
   * the page that answers "what else leaves from here with Starlink?". */
  airportLinks?: string[];
  /** aircraftTypes with their /fleet/{slug} page, each page linked once. */
  aircraftTypeLinks?: Array<{ label: string; href: string | null }>;
  /** The rollout outlook of the type seen on this number most recently, where
   * that type is still being fitted and its pace was backtested. */
  typeOutlook?: TypeOutlookRef | null;
  /** The number's latest departures, newest first, with the plane last seen
   * on each: the departures its odds rest on. Page only, history model only. */
  latestFlights?: LatestFlight[];
  /** The flights the number covers now, whichever one was asked about. */
  covers?: CoveredFlight[];
  /** Those of them the page was asked about: all, but for ?origin=&destination=. */
  coversAsked?: CoveredFlight[];
  /** `routes`, the first few of the route cache, with the flights of `covers`
   * and the legs of the departures to come that they lack: what the page lists. */
  routesFlown?: FlightRouteFact[];
  /** The odds are priced from one leg's departures, those latestFlights lists. */
  oddsFromLatest?: boolean;
  /** The leg the undated page was asked about (?origin=&destination=), or the
   * one the number still flies of several this week, set only where that leg
   * priced the odds: the opening then names it. */
  oddsLeg?: { origin: string; destination: string };
  /** That the number has left that leg with a move of many numbers, or got it
   * with one and the odds rest on few flights there (prediction.fewNote), or
   * that the odds go by its other routes alone (offRouteNote). */
  leftNote?: string;
  /** Said beside the undated odds where they rest mostly on other planes than
   * one now flying the route (src/api/odds-note.ts). */
  oddsNote?: OddsNote;
  /** Beside `unheld`: as DatedAnswer's, for what the page's own look-up finds. */
  unfinishedTypes?: string[];
}

/** A permalink segment that is not a flight number this site can answer for.
 * `query` is the offending segment (null when it could not be decoded), never
 * trusted — React escapes it at render. */
export interface InvalidFlightQuery {
  query: string | null;
  /** "tail": a registration, and not one of this site's aircraft. "place":
   * a route or an airport, read, that this site has no flights on record for,
   * or an airport whose board doesn't cover the typed day. "ship": a ship
   * number no plane of ours carries. */
  reason: "not-a-flight-number" | "other-carrier" | "tail" | "place" | "ship";
  /** For "place": what the text was read as, and its codes (IATA); `board`,
   * the airport's page, when it has one but not for the typed `date`. */
  place?: {
    kind: "route" | "airport";
    codes: string[];
    board?: { href: string; date: string };
  };
  /** For "ship": the digits read. */
  ship?: string;
  /** A regional airline's own code for this site's flight (G74174), with no
   * stored flight under it: the site's number with the same digits and its
   * page (the typed day kept), offered as a link. `sole` when no other airline
   * we track flies under that code, so the number is surely the site's. */
  operatedAs?: { flight: string; href: string; sole: boolean };
  airportHint: boolean;
  /** Another airline's flight: the page of ours that answers it or lists who we track. */
  elsewhere?: FlightElsewhere;
  /** This site's own flight that a look-alike code most likely meant (US852 → UA852):
   * a canonical permalink the server built, offered as a link. */
  didYouMean?: string;
  /** A retired code this site's airline sells today (HA on Alaska's): the note
   * that says which number to use stands in for the plain refusal. */
  numberNote?: string;
  /** Five digits behind the site's code: longer than any flight number. */
  tooManyDigits?: boolean;
  /** The airport the segment names, on record, for the planner link's origin. */
  airportCode?: string;
}

/** A link off a single-airline site, built by the server from the registry
 * alone. "sister" names a live tracker of ours; "hub" and "airlines" name none. */
export interface FlightElsewhere {
  kind: "sister" | "hub" | "airlines";
  href: string;
  label: string;
}

/** The dated permalink's answer: the /api/check-flight body the server built
 * from the database, rendered by the same function the browser re-check uses. */
export interface DatedAnswer {
  flightNumber: string;
  date: string;
  daysOut: number;
  /** Said under odds for a date months ahead: the installs they leave out
   * (src/api/far-date-note.ts). */
  laterInstalls?: string;
  /** Aircraft families that count by their type and are not whole today
   * (getUnfinishedTypes), so the card never says "every one"; absent for none. */
  unfinishedTypes?: string[];
  /** The leg the page was asked about (?origin=&destination=), when it parsed;
   * the browser re-check asks the API for the same leg. */
  leg?: { origin?: string; destination?: string };
  body: CheckFlightBody;
  /** With no leg chosen: the date's legs the answer may not cover (flightDayLegs). */
  dayLegs?: DayLeg[];
  /** A change of aircraft on the answered departure, from our own log. */
  swap?: PlaneSwap | null;
  /** Changes on the card's other legs (a number of two legs asked with no
   * leg chosen), each naming its leg; absent when there are none. */
  legSwaps?: PlaneSwap[];
  /** A no that names its plane in a sentence: the leg that plane flies. */
  assignedLeg?: AssignedLeg;
  /** The body's aircraft is a logged sighting read back (storedTailSightings),
   * last seen then: the card dates it and the browser still re-checks it. */
  seenAt?: number;
  /** The legs asked about that our log shows gone, with their planes (AnswerContext.leftOn). */
  leftOn?: string[];
  /** Routes with flights likely to have Starlink, for the line under a no or
   * odds answer (src/api/route-next.ts); pages only, absent where none has one. */
  routeNext?: RouteNext[];
  /** Routes read for that line and left out, with why; absent where none was. */
  routeDropped?: RouteDropped[];
  /** Why no route was read for the line; absent where they were read. */
  routeUnread?: RouteUnread;
  /** Said under odds that rest mostly on other planes than one now flying the
   * route (src/api/odds-note.ts); never beside a plane's own answer. */
  oddsNote?: OddsNote;
  /** Said under odds that may be for a route the number has left, or rest on few
   * flights of one it got: the airline just moved many numbers to other routes
   * (src/outlook/renumbering.ts). Or under odds from the number's other routes
   * alone (offRouteNote). */
  movedNote?: string;
  /** What the odds rest on, where that is no recent flights (src/api/odds-rest.ts). */
  oddsRest?: string;
  /** The type rule's yes, or the estimate for a new number, is for one we
   * never saw fly, or not lately. */
  unseen?: UnseenFlight;
  /** Why the odds are lower than the flight's usual ones: no Starlink plane is
   * down to fly it (src/outlook/unassigned-odds.ts). */
  lowOddsNote?: string;
  /** The page says "Unlikely" in place of the odds (src/api/usual-plane.ts):
   * for the whole ask, and by leg ("SFO-EWR") for those whose plane we don't
   * know. Set for the page alone: its title, description and share picture
   * keep the odds. */
  usualPlane?: UsualPlane;
  usualPlanes?: Record<string, UsualPlane>;
}

/** "gained"/"lost" when one side is known to have Starlink and the other known
 * not to; "same" when both are known alike; "unknown" when either isn't known. */
export type SwapStarlinkChange = "gained" | "lost" | "same" | "unknown";

export interface PlaneSwap {
  /** The first tail logged on the departure; the Starlink change is measured from it. */
  from: string;
  /** Tails logged after `from` and before `to`, in the order first seen. */
  between: string[];
  to: string;
  /** When we first logged `to` on the departure (unix seconds). */
  seenAt: number;
  /** IANA zone of the departure airport; null renders UTC. */
  zone: string | null;
  /** Whether `from` and `to` have Starlink: `to` as the answer card says it. */
  toStarlink: boolean;
  fromStarlink: boolean | null;
  change: SwapStarlinkChange;
  /** Which of the two count on a listing our checks haven't verified. */
  probably?: "from" | "to" | "both";
  /** Which of the two our list alone counts, where no check can confirm it (yesBasis). */
  likely?: "from" | "to" | "both";
  /** The swapped leg's airports (IATA), set only when the flight flies more
   * than one leg that day, so the note can say which one changed. */
  leg?: { dep: string; arr: string | null } | null;
}

/** One departure of a past flight, from our stored assignment rows. */
export interface FlownDeparture {
  /** IATA. */
  origin: string;
  destination: string | null;
  /** Scheduled departure as last logged (unix seconds). */
  departure: number | null;
  /** IANA zone of the departure airport; null renders UTC. */
  zone: string | null;
  /** The aircraft we last saw assigned. */
  tail: string;
  aircraft: string | null;
  /** Its page on this host, for a plane the host has one for. */
  href: string | null;
  /** The Starlink flag stored with the row, as our tables read when it was
   * written; null for an aircraft we had no record of in either fleet table. */
  starlink: boolean | null;
  /** When that flag was read (unix seconds). */
  starlinkReadAt: number;
  /** The flag was read on the flight's day: no later than the scheduled
   * departure and within a day before it. Only then does it say what the
   * plane was on the flight; a later reading can be of a later install. */
  starlinkAsOfFlight: boolean;
  /** The day we found the aircraft on a Starlink list, from its listing as it
   * stands now; set only where the flag does not settle the flight's day. */
  listedSince: string | null;
  /** The flag was a shop-exit count since taken back (AssignmentLogRow's
   * starlink_taken_back): `starlink` is null, and the card says why. `on` is
   * the day the count ended, at the fit line's calendar. Absent otherwise. */
  starlinkTakenBack?: { on: string | null };
  /** `starlink` is true for a plane that was listed and that no check of ours
   * has verified since (AssignmentLogRow's starlink_unverified). */
  probably?: true;
  /** When we last saw it assigned (unix seconds). */
  lastSeen: number;
  /** Still the assignment close to departure, by the calendar feed's rule,
   * and not withdrawn by a later lookup. */
  confirmed: boolean;
  /** Confirmed, and last seen close enough to departure to say so in words:
   * inside the flight updater's own re-read interval, or after departure. */
  near: boolean;
  /** We know that it left: a read showed it gone, or it is a day past due in. */
  left: boolean;
  /** A later lookup returned the departure without this aircraft. */
  withdrawn: boolean;
  swap: PlaneSwap | null;
}

/**
 * What a dated page says once its date has passed. "none": the date is inside
 * our records and the number is known, but no aircraft was logged for it.
 */
export interface FlownAnswer {
  flightNumber: string;
  date: string;
  state: "record" | "none" | "before_records" | "unknown_number";
  /** Earliest first; empty unless `state` is "record". */
  departures: FlownDeparture[];
  /** Airports the number left more than once that date, by our rows. */
  repeated: string[];
  /** Earliest local date our assignment rows reach; null on an empty store. */
  recordsSince: string | null;
  /**
   * Legs the dated page names beside these that we hold no aircraft for on
   * the date, in travel order. Absent on a page asked about one leg.
   */
  unheld?: { origin: string; destination: string }[];
  /** Legs of the number that were listed as cancelled that date, beside these.
   * Absent where there are none, and on a page asked about one leg. */
  cancelled?: { origin: string; destination: string; confirmed: boolean }[];
}

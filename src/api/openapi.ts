/**
 * The OpenAPI 3.1 description of the public JSON API, one document per host,
 * listing only the operations that host answers. Written by hand from the
 * handlers in src/server/app.ts; tests/openapi.test.ts holds it to them (every
 * described operation answers on its host with a body that fits its schema,
 * every other API path is a 404 there, and the contract goldens fit too).
 *
 * The schemas name the keys every answer of a kind carries as `required` and
 * the rest as optional. Objects stay open: the flight-check contracts only ever
 * gain keys, so a client must ignore keys it doesn't know.
 *
 * Served at OPENAPI_PATH, inside the /static family so it adds no `route`
 * metric tag (docs/OBSERVABILITY.md).
 */

import {
  AIRLINES,
  type AirlineConfig,
  SITES,
  type SiteConfig,
  hubLookupAirlines,
  publicAirlines,
} from "../airlines/registry";

export const OPENAPI_PATH = "/static/openapi.json";

/** Per caller address, per minute: the limiter's API_RATE_LIMIT. */
const RATE_LIMIT_NOTE = "100 requests a minute per address";

type Schema = Record<string, unknown>;

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str = (description?: string): Schema => ({
  type: "string",
  ...(description ? { description } : {}),
});
const num = (description?: string): Schema => ({
  type: "number",
  ...(description ? { description } : {}),
});
const int = (description?: string): Schema => ({
  type: "integer",
  ...(description ? { description } : {}),
});
const bool = (description?: string): Schema => ({
  type: "boolean",
  ...(description ? { description } : {}),
});
/** The same schema, or null. */
const orNull = (s: Schema): Schema => ({ ...s, type: [s.type, "null"] });
const arr = (items: Schema, description?: string): Schema => ({
  type: "array",
  items,
  ...(description ? { description } : {}),
});
const obj = (
  properties: Record<string, Schema>,
  required: string[] = [],
  description?: string
): Schema => ({
  type: "object",
  ...(description ? { description } : {}),
  ...(required.length ? { required } : {}),
  properties,
});

const UNIX = "Unix time, seconds";

const PART_LEGS =
  "Set beside a `hasStarlink` of `true` or `false` that is not the answer for every leg the number flies, or may fly, that day: every leg we know of, in the order they fly. The answer is for the legs marked the same. Also set where every leg is `false` and `not_confirmed` names the aircraft of only some. Absent on an answer for the whole flight.";

const SCHEDULE_READ_AT = (): Schema =>
  int(
    "Unix seconds: when we last read the schedule behind a `hasStarlink` of `true` or `false`, set only where that is half a day ago or more. The aircraft may have been swapped since. Absent otherwise."
  );

const NOT_CONFIRMED = (): Schema =>
  arr(
    obj(
      {
        tail_number: str(),
        last_read_at: orNull(int("Unix seconds: our newest check of it, whatever that read.")),
        note: str("What the sheet lists and what our check read, in a sentence."),
      },
      ["tail_number", "last_read_at", "note"]
    ),
    "The aircraft in the answer, on any of its legs, that a community sheet lists with Starlink, or as fitted and awaiting verification, and our own checks don't confirm. `hasStarlink` stays `false` for them: don't count on Starlink there. Absent when there are none."
  );

const FLOWN = (): Schema =>
  obj(
    {
      answer: str(
        "`yes` / `no`: the aircraft last seen on the flight close to departure had Starlink that day, or did not. `assigned_yes` / `assigned_no`: the same aircraft, last seen on it hours before it left. `unconfirmed`: we can't confirm which aircraft flew it. `unknown` / `undated`: we know the aircraft, not its Wi-Fi that day. `every_plane`: every aircraft that flies the number has Starlink, and we can't confirm which one did. `mixed`: the day's legs differ, and `note` tells each. `none`: no aircraft on record. `before_records`: the date is before our records begin. `unknown_number`: we have never seen the number."
      ),
      note: str("The same in a few sentences, as the flight's page tells it."),
    },
    ["answer", "note"],
    "Set once the date is over where the flight leaves from: what our stored records say of the aircraft that flew it. Any odds beside it are the number's usual ones, not this flight's. Beside `unconfirmed`, `unknown` and `undated`, `hasStarlink` is `null`. Absent before that, and for airlines whose answers don't come from aircraft records."
  );

const ODDS_FLIGHTS =
  "Departures the odds rest on: past ones, and on a route the flight number has just got also those still to leave with an aircraft assigned.";

/** Beside n_observations, on a route the number got with a move of many of them. */
const NEW_ROUTE = () => ({
  n_planned: int("Those of the departures counted that are still to leave. Absent for none."),
  new_route_since: str(
    "`YYYY-MM-DD`: the day the airline moved many flight numbers to other routes, where the odds are for one this number got with it and rest on its flights since then alone. Absent otherwise."
  ),
});

const LAST_SEEN = (): Schema =>
  orNull({
    type: "string",
    format: "date",
    description:
      "Set beside a `probability` of 1 by aircraft type, for a flight number we have no recent record of: the day we last saw it fly (UTC), or `null` where we never have. The share is of the aircraft that would fly it, not the chance that it flies. Absent otherwise.",
  });

const PARTNER_NOTE = (): Schema =>
  str(
    "Set beside odds for a flight number that a partner airline may fly too: the odds are only for the airline's own aircraft. One or more sentences to show with the odds. Absent otherwise."
  );

const SCHEMAS: Record<string, Schema> = {
  Error: obj(
    {
      error: str("What was wrong with the request, or that this host does not answer it."),
      airline_info: obj(
        {},
        [],
        "Hub only, beside an untracked airline's error: what is known of that airline's Starlink plans, dated and sourced. Never a verdict for the flight."
      ),
      flight_number_note: str("Which number is sold today, for a retired flight-number code."),
    },
    ["error"]
  ),
  OtherLeg: obj(
    {
      origin: str(),
      destination: orNull(str()),
      departure_time: orNull(int(UNIX)),
      tail_number: orNull(str()),
      hasStarlink: orNull(bool()),
    },
    ["origin", "destination", "departure_time", "tail_number", "hasStarlink"]
  ),
  Leg: obj(
    {
      origin: orNull(str()),
      destination: orNull(str()),
      match: {
        type: "string",
        enum: ["exact", "origin", "unmatched", "no_data", "unscoped"],
        description:
          "How the asked leg met the flight: `unscoped` means the airports could not be used and the answer is for the whole flight number (see `reason`).",
      },
      reason: {
        type: "string",
        enum: ["invalid_airport", "same_airport", "no_timezone", "ambiguous_leg"],
      },
      otherLegs: arr(
        ref("OtherLeg"),
        "Other legs of the number that we hold assignments for. Not a complete itinerary."
      ),
      not_seen_since: str(
        "YYYY-MM-DD, the day we last saw the number fly the leg asked for. Present only beside odds, where that is at least two weeks ago, or before the airline last moved many numbers to other routes, and the number flies other routes now. The odds are then not about this leg."
      ),
      flies_now: arr(
        obj({ origin: str(), destination: str() }, ["origin", "destination"]),
        "Beside `not_seen_since`: the routes our latest records have the number on, flown in the past week or, shortly before the airline moves many numbers, planned from then."
      ),
    },
    ["origin", "destination", "match", "otherLegs"],
    "Present only when `origin` or `destination` was sent."
  ),
  DayLeg: obj(
    {
      origin: str("IATA code"),
      destination: str("IATA code"),
      scheduled: bool(
        "`false`: we know this leg only from the number's other days, and it may not fly on this one."
      ),
      cancelled: bool("`true`: the leg is listed as cancelled that date. Absent otherwise."),
      possibly_cancelled: bool(
        "`true`, in place of `cancelled`: one plane's schedule lists the leg as cancelled, but another plane may fly it. Absent otherwise."
      ),
      left: bool(
        "`true`: the leg has already left, and we no longer hold its aircraft. Absent otherwise."
      ),
      departure_time: orNull(int(UNIX)),
      tail_number: orNull(str("`null` while we hold no aircraft for the leg.")),
      hasStarlink: orNull(
        bool(
          "`true`: its aircraft has Starlink. `false`: it has none. `null`: no aircraft yet, or one not checked."
        )
      ),
      probability: num(
        "0 to 1: the leg's own odds if it flies, where its aircraft is not known yet."
      ),
      n_observations: int(ODDS_FLIGHTS),
    },
    ["origin", "destination", "scheduled", "departure_time", "tail_number", "hasStarlink"]
  ),
  CheckFlightFlight: obj(
    {
      tail_number: str(),
      aircraft_type: orNull(str()),
      flight_number: str(),
      ua_flight_number: str("The number as the airline markets it."),
      departure_airport: str("IATA code"),
      arrival_airport: str("IATA code"),
      departure_time: int(UNIX),
      arrival_time: int(UNIX),
      departure_time_formatted: { type: "string", format: "date-time" },
      arrival_time_formatted: { type: "string", format: "date-time" },
      operated_by: orNull(str()),
      fleet_type: orNull(str("Subfleet, such as `mainline` or `express`.")),
    },
    [
      "tail_number",
      "aircraft_type",
      "flight_number",
      "ua_flight_number",
      "departure_airport",
      "arrival_airport",
      "departure_time",
      "arrival_time",
      "departure_time_formatted",
      "arrival_time_formatted",
      "operated_by",
      "fleet_type",
    ],
    "A Starlink-equipped aircraft assigned to the flight."
  ),
  QatarHostFlight: obj(
    {
      flight_number: str("Absent on the scheduled leg of an answer by odds (`basis` set)."),
      tail_number: { type: "null", description: "Only on an answer by odds: never named." },
      aircraft_type: orNull(str()),
      equipment_code: orNull(str("The equipment code Qatar Airways publishes.")),
      wifi_verdict: orNull(str()),
      starlink: str("Only on an answer by odds: the scheduled type's Starlink class."),
      departure_airport: orNull(str("IATA code")),
      arrival_airport: orNull(str("IATA code")),
      departure_time: orNull(int(UNIX)),
      arrival_time: orNull(int(UNIX)),
      departure_time_formatted: orNull({ type: "string", format: "date-time" }),
      arrival_time_formatted: orNull({ type: "string", format: "date-time" }),
      flight_status: orNull(str()),
    },
    ["aircraft_type", "equipment_code", "departure_airport", "arrival_airport", "departure_time"],
    "One scheduled leg, by aircraft type: Qatar Airways names no aircraft ahead of time. A firm answer by type gives the leg with its number and times; an answer by odds (a number Qatar often swaps aircraft on, two or more days out) gives the leg as /api/check-any-flight does."
  ),
  AnyFlightLeg: obj(
    {
      tail_number: orNull(str()),
      aircraft_type: orNull(str()),
      departure_airport: str("IATA code"),
      arrival_airport: str("IATA code"),
      departure_time: orNull(int(UNIX)),
    },
    ["tail_number", "aircraft_type", "departure_airport", "arrival_airport", "departure_time"]
  ),
  CheckFlightAnswer: obj(
    {
      hasStarlink: orNull(
        bool(
          "`true`: a Starlink-equipped aircraft is assigned. `false`: the aircraft assigned is one we know has no Starlink. `null`: we can't say yes or no, so don't read it as a no; see `message` and, where there is one, `prediction`."
        )
      ),
      airline: str("The airline the number was read as. Hub host only."),
      confidence: orNull(
        str(
          "What the answer rests on: `verified` for an aircraft our own checks read, `type` for an answer by aircraft type, `likely` for an aircraft that is only listed with Starlink, or another word such as `statement` or `predicted`. Absent beside `method` on a no from a live lookup. The model's own grade is in `prediction.confidence`."
        )
      ),
      prediction: obj(
        {
          probability: num("0 to 1"),
          confidence: str(
            "The model's grade: `high`, `medium` or `low`. Also `low` for a near date whose live lookup was refused or failed; `message` then says so."
          ),
          n_observations: int(ODDS_FLIGHTS),
          n_recent_observations: int(),
          ...NEW_ROUTE(),
        },
        ["probability"],
        "Odds from the flight's history or its aircraft types, where there is no yes or no."
      ),
      last_seen: LAST_SEEN(),
      partner_note: PARTNER_NOTE(),
      message: str("The answer in one or two sentences."),
      method: str(
        "`fr24_tail_lookup` when a lookup named the aircraft: a live one or, on the hub or beside `read_back`, an earlier one."
      ),
      read_back: obj(
        { seen_at: int(UNIX), lookup: str("`busy` or `failed`") },
        ["seen_at", "lookup"],
        "Set when the live lookup was refused by our own limits (`busy`) or failed, and the answer is from the last one that worked: when that one saw the aircraft on the flight. Absent otherwise."
      ),
      first_read: obj(
        {},
        [],
        "Set when the aircraft is counted on a single Starlink reading so far."
      ),
      shop_exit: obj({}, [], "Set when the count rests on the aircraft leaving a fit shop."),
      listing: obj(
        { tail_number: str(), listed_at: orNull(int("Unix seconds.")), note: str() },
        ["tail_number", "listed_at", "note"],
        "Set when the yes rests on the community fleet sheet listing the aircraft with Starlink, unverified by our own checks: it probably has it. `listed_at` is since when the sheet has listed it."
      ),
      airline_count: obj({}, [], "The airline's own published count behind the odds."),
      fallback: obj({}, [], "The legs a live lookup found, none of them on Starlink."),
      sameDayAlternatives: arr(
        obj(
          {
            flight_number: str(),
            departure_time: int(UNIX),
            tail_number: str(),
            aircraft_type: orNull(str()),
            probably: bool(
              "`true` where the aircraft is listed with Starlink and our own checks haven't verified it: it probably has it. Absent otherwise."
            ),
            likely: bool(
              "`true` where our list alone counts the aircraft and no check can confirm it: it likely has it. Absent otherwise."
            ),
            planned: bool(
              "`true` beside `likely` where the flight is far enough ahead that such planes are often swapped: a Starlink aircraft is planned, not certain. Absent otherwise."
            ),
          },
          ["flight_number", "departure_time", "tail_number", "aircraft_type"]
        ),
        "Other flights on the same route that day with a Starlink aircraft, beside a no: up to three that haven't left, those nearest in time to the flight asked about, in order of departure."
      ),
      cancelled: bool(
        "`true`: the flight, or the leg asked for, is listed as cancelled that date; no aircraft and no odds apply. Absent otherwise."
      ),
      possibly_cancelled: bool(
        "`true`, in place of `cancelled`: one plane's schedule lists the flight, or the leg asked for, as cancelled that date, but another plane may fly it. No aircraft and no odds are given. Absent otherwise."
      ),
      cancelled_legs: arr(
        obj(
          {
            origin: str(),
            destination: str(),
            departure_time: int(UNIX),
            arrival_time: orNull(int(UNIX)),
            confirmed: bool(
              "`false` where one plane's schedule alone lists it as cancelled, and another plane may fly it."
            ),
          },
          ["origin", "destination", "confirmed"]
        ),
        "The flight's legs listed as cancelled that date. Without `cancelled` or `possibly_cancelled`, the answer is about its other legs. Absent when there are none."
      ),
      not_listed: obj(
        { previous: str("YYYY-MM-DD"), next: str("YYYY-MM-DD") },
        ["previous", "next"],
        "Set when a live lookup lists the flight number on days before and after the date asked and not on it, with the nearest of each. The flight may not run that day, so no odds are given. Absent otherwise."
      ),
      leg: ref("Leg"),
      legs: arr(ref("DayLeg"), PART_LEGS),
      not_confirmed: NOT_CONFIRMED(),
      schedule_read_at: SCHEDULE_READ_AT(),
      flown: FLOWN(),
      flights: arr(
        ref("CheckFlightFlight"),
        "Starlink-equipped aircraft assigned to the flight; empty when there is none, or none yet."
      ),
    },
    ["hasStarlink", "flights"]
  ),
  QatarHostAnswer: obj(
    {
      hasStarlink: orNull(
        bool(
          "By the scheduled aircraft type: `true` for a type fully fitted, `false` for a type outside Qatar's Starlink programme, `null` for a type still being fitted or not confirmed, mixed equipment, or an answer by odds."
        )
      ),
      airline: str(),
      probability: num("0 to 1, for a type that is partly fitted, or an answer by odds."),
      confidence: str(),
      basis: str(
        "Set on an answer by odds: `schedule` (a scheduled type Qatar often swaps) or `history`."
      ),
      reason: str("The answer in one or two sentences."),
      leg: ref("Leg"),
      flights: arr(ref("QatarHostFlight")),
    },
    ["hasStarlink", "airline", "confidence", "reason", "flights"]
  ),
  CheckAnyFlightAnswer: obj(
    {
      hasStarlink: orNull(
        bool(
          "`true`: a Starlink aircraft is assigned, or the scheduled aircraft type is fully fitted. `false`: the aircraft assigned is one we know has no Starlink, or the scheduled type has none (`confidence` `type`). `null`: no yes or no yet, never a no; read `probability` and `reason`."
        )
      ),
      airline: str("Display name of the airline detected from the flight number."),
      confidence: str(
        "`verified`, a model grade (`high`, `medium`, `low`), `type` for an answer by aircraft type, `likely` for an aircraft that is only listed with Starlink, or another word naming what the answer rests on."
      ),
      probability: num("0 to 1, when the answer is odds rather than an assignment."),
      last_seen: LAST_SEEN(),
      partner_note: PARTNER_NOTE(),
      basis: str(
        "What an answer by type or odds rests on, such as `schedule` or `history` for Qatar Airways, or `airline_statement` for a Virgin Australia number Qatar Airways flies."
      ),
      n_recent_observations: int(),
      ...NEW_ROUTE(),
      reason: str("The answer in one sentence, or one for each leg beside `legs`."),
      cancelled: bool(
        "`true`: the flight, or the leg asked for, is listed as cancelled that date; no aircraft and no odds apply. Absent otherwise."
      ),
      possibly_cancelled: bool(
        "`true`, in place of `cancelled`: one plane's schedule lists the flight, or the leg asked for, as cancelled that date, but another plane may fly it. No aircraft and no odds are given. Absent otherwise."
      ),
      cancelled_legs: arr(
        obj(
          {
            origin: str(),
            destination: str(),
            departure_time: int(UNIX),
            arrival_time: orNull(int(UNIX)),
            confirmed: bool(
              "`false` where one plane's schedule alone lists it as cancelled, and another plane may fly it."
            ),
          },
          ["origin", "destination", "confirmed"]
        ),
        "The flight's legs listed as cancelled that date. Without `cancelled` or `possibly_cancelled`, the answer is about its other legs. Absent when there are none."
      ),
      leg: ref("Leg"),
      legs: arr(ref("DayLeg"), PART_LEGS),
      not_confirmed: NOT_CONFIRMED(),
      schedule_read_at: SCHEDULE_READ_AT(),
      flown: FLOWN(),
      flights: arr(ref("AnyFlightLeg")),
      flight_number_note: str("Which number is sold today, for a retired flight-number code."),
    },
    ["hasStarlink", "airline", "flights"]
  ),
  FlightPrediction: obj(
    {
      flight_number: str(),
      probability: num("0 to 1"),
      last_seen: LAST_SEEN(),
      partner_note: PARTNER_NOTE(),
      confidence: str(),
      method: str("What the odds rest on."),
      n_observations: int(ODDS_FLIGHTS),
      n_recent_observations: int(),
      ...NEW_ROUTE(),
      message: str("Set where the airline is answered by aircraft type."),
      page: orNull(
        str(
          "The flight's answer page: a path on this host, or the full address on the airline's own site."
        )
      ),
    },
    ["flight_number", "confidence"]
  ),
  ItineraryLeg: obj(
    {
      flight_number: str(),
      route: str("`ORIGIN-DESTINATION`"),
      probability: num("0 to 1"),
      confidence: str(),
      method: str(),
      n_observations: int(ODDS_FLIGHTS),
      ...NEW_ROUTE(),
      duration_hours: orNull(num()),
      confirmed: bool("From an aircraft already assigned, not from history."),
      typical_departure: str("Usual local departure, such as `8:15 AM`."),
      typical_arrival: str(),
      arrival_day_offset: int(
        "Days from the local date the leg leaves on to the one it lands on, such as 1 for a night flight. Absent when they are the same date."
      ),
      date: str("Local date the leg flies on, given a searched date."),
      seen_on_date: bool(
        "True: an aircraft is down to fly it on `date`, and the times are that day's. False: the Starlink aircraft's schedule is in for the hours it leaves in and none is down to fly it: it may fly on another aircraft or not at all. Absent undated and while those hours aren't in."
      ),
      usual_probability: num(
        "The flight's usual odds, 0 to 1, where `probability` is lower because no Starlink aircraft is down to fly it on `date`."
      ),
      odds_note: str("Beside `usual_probability`: why the odds are lower, in a sentence."),
      page: str("This host's answer page for the leg's flight."),
    },
    ["flight_number", "route", "probability"]
  ),
  Itinerary: obj(
    {
      via: arr(str(), "Connection airports in order; empty for a nonstop."),
      legs: arr(ref("ItineraryLeg")),
      joint_probability: num("Chance that every leg has Starlink."),
      at_least_one_probability: num("Chance that at least one leg has Starlink."),
      coverage: { type: "string", enum: ["full", "partial"] },
      total_flight_hours: orNull(num()),
      expected_starlink_hours: orNull(
        num("Each leg's hours by its odds; none for a leg on a plane known to have no Starlink.")
      ),
      coverage_ratio: orNull(num("Expected Starlink hours over total flight hours.")),
      schedule: { type: "string", enum: ["same_day", "unknown"] },
      connection_minutes: arr(orNull(int())),
      elapsed_hours: orNull(num()),
    },
    [
      "via",
      "legs",
      "joint_probability",
      "at_least_one_probability",
      "coverage",
      "total_flight_hours",
      "expected_starlink_hours",
      "coverage_ratio",
    ]
  ),
  PlanRouteAnswer: obj(
    {
      origin: str(),
      destination: str(),
      itineraries: arr(
        ref("Itinerary"),
        "The nonstop first when our current schedule has a Starlink aircraft on it and its odds are 30% or more, then connections by coverage ratio less a little per stop and per hour of the trip: up to 12 in all, then up to 3 with Starlink odds on one leg only (`coverage` `partial`). A leg with no connecting flight on record has the flight number `(any)` and is offered only when nothing else is."
      ),
      baseline: orNull(
        obj(
          {
            route: str(),
            flight_number: orNull(str()),
            probability: num(),
            n_observations: int(),
            duration_hours: num(),
            last_flown: obj(
              {
                month: str("The newest month the airline is known to have flown it, as YYYY-MM."),
                note: str("The same in a few sentences, as the planner's page says it."),
              },
              ["month", "note"],
              "Only where we hold no nonstop this way round but the airline is known to have flown one, and never beside `starlink_unseen`."
            ),
            starlink_unseen: bool(
              "Only true: a nonstop is on record, and in the past week we saw none of the airline's Starlink aircraft on the pair, either way. `probability` and `expected_starlink_hours` are then the mainline fleet's share, not odds of this nonstop. Aircraft without Starlink may still fly it."
            ),
            expected_starlink_hours: num("0 on a plane known to have no Starlink."),
            departed: bool(
              "Only true, on a search for today: every nonstop on record was due to leave by now."
            ),
          },
          ["route", "probability", "duration_hours"],
          "The best nonstop, which connections are measured against. Where we saw none in the past week, `flight_number` is null and the odds are the mainline fleet's share."
        )
      ),
      message: str(
        "Why nothing is offered, or the answer in words for an airline without a flight-history model."
      ),
      date_note: str(
        "Set where the date asked is not used, as it is too far ahead, over or unreadable: why, in a sentence. The plan is then for flights around now."
      ),
      moved_note: str(
        "Set where the airline has moved many of its flight numbers to other routes by the date asked, and a flight of the plan, or a nonstop on the pair, is known on its route only from before that: a sentence that says so. Our records show such a day about two days ahead."
      ),
      page: orNull(str("This host's route planner, searching the same trip.")),
    },
    ["origin", "destination", "itineraries"]
  ),
  RouteFlight: obj(
    {
      flight_number: str(),
      typical_departure: orNull(str("Local clock time at the origin, such as `8:15 AM`.")),
      departure_label: orNull(str()),
      arrival_label: str(
        "When it lands, on the destination's clock, such as `lands 8:40 PM` or `lands 6:10 AM the next day`. Absent when not on record."
      ),
      weekdays: arr(str()),
      departures_logged: int(),
      established: bool(),
      not_seen_since: orNull(
        str(
          "The local date the number last flew this leg, when it no longer does by the board's date, or may only be pausing; else null."
        )
      ),
      on_another_route_since: str(
        "Beside `not_seen_since`: the day the airline moved the number to another route, which can be ahead. Absent where it didn't."
      ),
      operates_on_date: orNull(bool()),
      probability: orNull(num("0 to 1")),
      n_observations: orNull(int(ODDS_FLIGHTS)),
      ...NEW_ROUTE(),
      confidence: orNull(str()),
      basis: { type: "string", enum: ["flight_history", "aircraft_type"] },
      enough_history: bool(),
      odds_label: str("The odds as shown, such as `93%` or `Not enough history`."),
      usual_probability: num(
        "With a date: the flight's usual odds, where `probability` is lower because no Starlink aircraft is down to fly it that day."
      ),
      odds_note: str("Beside `usual_probability`: why the odds are lower, in a sentence."),
      aircraft_types: arr(str(), "Most frequent first."),
      assignment: orNull(
        obj(
          {
            date: str(),
            departure_time: int(UNIX),
            tail_number: str(),
            aircraft_type: orNull(str()),
            aircraft_name: orNull(str("`aircraft_type` as the board names it, such as `CRJ450`.")),
            starlink: str(),
            unconfirmed: bool(
              "Only true: a community sheet lists the aircraft with Starlink, or as fitted and awaiting verification, and our own checks don't confirm it. Absent otherwise."
            ),
            past: bool(),
            schedule_read_at: int(
              "Unix seconds: when we last read this aircraft down for the flight, set only where that is half a day ago or more. It may have been swapped since. Absent otherwise."
            ),
            label: str(),
          },
          ["date", "departure_time", "tail_number", "starlink", "past"]
        )
      ),
      history: orNull(obj({}, [], "Weekly tallies; the latest departures only with `history=1`.")),
      page: str("This host's answer page for the flight."),
      summary: str("The row in one line."),
    },
    [
      "flight_number",
      "typical_departure",
      "weekdays",
      "probability",
      "basis",
      "enough_history",
      "odds_label",
      "aircraft_types",
      "assignment",
      "page",
      "summary",
    ]
  ),
  RouteFlightsAnswer: obj(
    {
      origin: str(),
      destination: str(),
      airline: str(),
      date: orNull(str()),
      weekday: orNull(str()),
      nonstop: bool("Any nonstop seen on the pair recently."),
      min_observations: int(),
      flights: arr(ref("RouteFlight")),
      note: str(),
      utc_times: bool("Present only when every clock time on the board is UTC."),
      origin_city: str("The origin's city, where one is known; absent otherwise."),
      odds_note: obj(
        {
          text: str("Why the odds are too low for the plane it names."),
          name: str("That plane's name, as the text has it."),
          href: orNull(str("Its section on this site, which cites the airline.")),
        },
        ["text", "name", "href"],
        "Beside odds that rest mostly on other planes than one the airline flies on this route by the asked day; absent otherwise."
      ),
      starlink_unseen: bool(
        "Only true, with no flights: none of the airline's Starlink aircraft was seen on the pair in the past week, either way. Aircraft without Starlink may still fly it."
      ),
      page: orNull(str("This host's route page for the pair, on the date asked.")),
    },
    ["origin", "destination", "airline", "date", "nonstop", "flights", "note"]
  ),
  CompareRouteAnswer: obj(
    {
      origin: str(),
      destination: str(),
      results: arr(
        obj(
          {
            airline: str("IATA code"),
            name: str(),
            shortName: str(),
            canonicalHost: str("That airline's tracker."),
            routePlannerBase: orNull(
              str("That tracker's route planner, where it has one that plans connections.")
            ),
            kind: {
              type: "string",
              enum: ["type_rule", "observed_single", "observed_mixed", "no_data"],
            },
            probability: num(
              "0 to 1; -1 with `no_data`. With `lo` and `hi`, the middle of the two, which no flight has."
            ),
            lo: num("The lowest share in `breakdown`."),
            hi: num("The highest share in `breakdown`."),
            breakdown: arr(
              obj({}),
              "The kinds of aircraft seen on the pair, or that may fly it, each with the share of its whole fleet that has Starlink, not of this route's flights."
            ),
            flightsAverage: num(
              "0 to 1: the average Starlink odds of the airline's regular flights from origin to destination, each weighted by the weekdays it flies. Absent with `type_rule` and `no_data`, and where we know no regular flight."
            ),
            flightsSummary: str("`flightsAverage` in a sentence; absent with it."),
            reason: str(),
            flownMonth: str(
              "Only with `no_data`: the newest month the airline is known to have flown the pair nonstop, as YYYY-MM."
            ),
            starlinkUnseen: bool(
              "Only true, with `no_data`: the pair has nonstops on record, and none of the airline's Starlink aircraft was seen on it in the past week. `reason` says so."
            ),
            page: orNull(str("The pair's route page on that airline's own site.")),
          },
          ["airline", "name", "kind", "probability", "reason"]
        ),
        "Best first, by `flightsAverage`, or `probability` where it is absent; empty when no airline has data on the pair."
      ),
      flights_page: orNull(str("The pair's flight-by-flight page on the hub, where one serves.")),
      page: orNull(
        str(
          "The same page as `flights_page`, where search also indexes it: a pair with nothing this week, or an airport only the register places, has none."
        )
      ),
    },
    ["origin", "destination", "results", "flights_page"]
  ),
  RoutesAnswer: obj(
    {
      rows: arr(
        obj(
          {
            origin: str(),
            destination: str(),
            departures: int(),
            flight_numbers: int(
              "Distinct marketed flight numbers; a regional codeshare's operating spelling is the same number."
            ),
            next_departure: int(UNIX),
            page: orNull(str("This host's route page for the pair.")),
          },
          ["origin", "destination", "departures", "flight_numbers", "next_departure"]
        )
      ),
      totalDepartures: int("Every departure in the window, not only the rows listed."),
      windowLabel: str(),
    },
    ["rows", "totalDepartures", "windowLabel"]
  ),
  FleetSummary: obj(
    {
      airlines: arr(
        obj(
          {
            code: str(),
            name: str(),
            installed: int("Aircraft we name as Starlink-equipped."),
            total: int(),
            percentage: orNull(int("Whole percent; null where no share is published.")),
            families: arr(
              obj(
                {
                  family: str(),
                  body: str(),
                  installed: int(),
                  total: int(),
                  percentage: orNull(int()),
                },
                ["family", "installed", "total", "percentage"]
              )
            ),
            airlineCount: obj(
              {},
              [],
              "The airline's own published count, where it counts more than the aircraft we name."
            ),
            airlineOperatedCount: obj(
              {},
              [],
              "The same published count over only the aircraft the airline operates itself, the ones `installed` and `total` count, where it counts more of them."
            ),
          },
          ["code", "name", "installed", "total", "percentage", "families"]
        )
      ),
      generatedAt: { type: "string", format: "date-time" },
    },
    ["airlines", "generatedAt"]
  ),
  FleetData: obj(
    {
      totalCount: int("Fleet size, as we count it."),
      starlinkPlanes: arr(
        obj(
          {
            TailNumber: str(),
            Aircraft: orNull(str("Null for a newly found aircraft whose type we don't hold yet.")),
            WiFi: str(),
            DateFound: orNull(
              str(
                "Day the aircraft joined this tracker's list; its antenna can have gone on before or after it."
              )
            ),
            OperatedBy: str(),
            fleet: str(),
          },
          ["TailNumber", "Aircraft", "OperatedBy", "fleet"]
        ),
        "The Starlink aircraft we count."
      ),
      lastUpdated: orNull(
        str(
          "Held at the last good read of any source that has stopped answering us; on the hub, the latest of its airlines' dates."
        )
      ),
      countedAt: orNull(
        str(
          "The date of the counts: the newest day a source that decides them was read, or, once United's list has stood still for over a week, the last day it grew. On the hub, the latest of its airlines' dates."
        )
      ),
      fleetStats: orNull(
        obj(
          {},
          [],
          "Per subfleet: `total`, `starlink`, `unverified`, `percentage`. Null on the hub."
        )
      ),
      unverifiedTails: arr(
        str(),
        "Tails in `starlinkPlanes` that are only listed with Starlink: our own checks of the airline's site have not verified them, so they probably have it."
      ),
      flightsByTail: {
        type: "object",
        description: "Upcoming flights of each Starlink aircraft, by tail number.",
        additionalProperties: arr(
          obj(
            {
              tail_number: str(),
              flight_number: str(),
              departure_airport: str(),
              arrival_airport: str(),
              departure_time: int(UNIX),
              arrival_time: int(UNIX),
            },
            [
              "tail_number",
              "flight_number",
              "departure_airport",
              "arrival_airport",
              "departure_time",
              "arrival_time",
            ]
          )
        ),
      },
    },
    ["totalCount", "starlinkPlanes", "lastUpdated", "fleetStats", "flightsByTail"]
  ),
};

interface Op {
  path: string;
  operationId: string;
  summary: string | ((cfg: AirlineConfig | null) => string);
  description: string | ((cfg: AirlineConfig | null) => string);
  /** Whether this host answers the path at all (else a 404 for every query). */
  on: (site: SiteConfig) => boolean;
  parameters: (cfg: AirlineConfig | null) => Schema[];
  /** The 200 body's schema on this host. */
  answer: (site: SiteConfig) => string;
  errors: number[];
  /** A 200 that may carry an `error` body instead (an airline we don't track). */
  answersErrors?: boolean;
  cache?: string;
}

const isHub = (site: SiteConfig) => site.scope === "ALL";
const airlineOf = (site: SiteConfig): AirlineConfig | null =>
  isHub(site) ? null : AIRLINES[site.scope];

const query = (
  name: string,
  required: boolean,
  description: string,
  schema: Schema,
  example?: string
): Schema => ({
  name,
  in: "query",
  required,
  description,
  schema,
  ...(example !== undefined ? { example } : {}),
});

/** The hub's example number: any tracked airline's would do, since the hub
 * reads the airline from the code. United's is the one its llms.txt shows. */
const HUB_EXAMPLE_FLIGHT = "UA4680";

/** The airlines a hub operation answers, named. check-any-flight looks up more
 * of them than check-flight and predict-flight do. */
const hubAirlines = (pool: "public" | "lookup") =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(
    (pool === "lookup" ? hubLookupAirlines() : publicAirlines()).map((a) => `${a.name} (${a.iata})`)
  );

const flightNumberParam = (cfg: AirlineConfig | null, pool: "public" | "lookup" = "public") =>
  query(
    "flight_number",
    true,
    cfg
      ? `${cfg.name} flight number: the airline code and 1 to 4 digits.`
      : `Flight number: the airline code and 1 to 4 digits. The airline is read from the code, among ${hubAirlines(pool)}${pool === "lookup" ? ", and the Virgin Australia numbers Qatar Airways flies" : ""}.`,
    { type: "string" },
    cfg ? `${cfg.iata}4680` : HUB_EXAMPLE_FLIGHT
  );
const dateParam = query("date", true, "Departure date, YYYY-MM-DD.", {
  type: "string",
  format: "date",
});
const legParams = [
  query(
    "origin",
    false,
    "Departure airport of one leg (IATA; K/P ICAO accepted), to answer that leg of a multi-leg flight number. Bad input never errors: the answer is for the whole flight, with `leg.match` `unscoped` and a `reason`.",
    { type: "string" },
    "DEN"
  ),
  query(
    "destination",
    false,
    "Arrival airport of that leg (IATA; K/P ICAO accepted).",
    { type: "string" },
    "SAN"
  ),
];
const aircraftTypeParam = query(
  "aircraft_type",
  false,
  "The aircraft type the booking names, such as `Boeing 777-300ER`, for airlines answered by type. Anything that is not a short type name is ignored.",
  { type: "string" }
);
const pairParams = (what: string) => [
  query("origin", true, `${what} airport, IATA code.`, { type: "string" }, "SFO"),
  query("destination", true, "Arrival airport, IATA code.", { type: "string" }, "EWR"),
];

const OPS: Op[] = [
  {
    path: "/api/check-flight",
    operationId: "checkFlight",
    summary: "Does this flight have Starlink on this date?",
    description:
      "One flight on one date. Answers from the aircraft assigned to it once one is known, else from the flight's history or its aircraft types. Its keys only ever grow: a browser extension reads them.",
    on: () => true,
    parameters: (cfg) => [
      flightNumberParam(cfg),
      dateParam,
      ...legParams,
      ...(cfg ? [] : [aircraftTypeParam]),
    ],
    answer: (site) => (site.scope === "QR" ? "QatarHostAnswer" : "CheckFlightAnswer"),
    errors: [400, 404],
  },
  {
    path: "/api/check-any-flight",
    operationId: "checkAnyFlight",
    summary: "Does this flight have Starlink, on any tracked airline?",
    description:
      "The flight check for every airline the hub looks up, detected from the flight number. A number of an airline we don't look up, or one we can't read, answers 200 with an `error` key, not a 404.",
    on: isHub,
    parameters: () => [
      flightNumberParam(null, "lookup"),
      dateParam,
      ...legParams,
      aircraftTypeParam,
    ],
    answer: () => "CheckAnyFlightAnswer",
    answersErrors: true,
    errors: [400],
  },
  {
    path: "/api/predict-flight",
    operationId: "predictFlight",
    summary: "Starlink odds for a flight number, before an aircraft is assigned",
    description:
      "Odds from the aircraft that have lately flown the number, by whether each has Starlink now, and from the fleet they are drawn from. An airline without a flight-history model answers in words, in `message`, with `probability` where there is a figure. Takes no date.",
    on: () => true,
    parameters: (cfg) => [flightNumberParam(cfg)],
    answer: () => "FlightPrediction",
    errors: [400, 404],
  },
  {
    path: "/api/plan-route",
    operationId: "planRoute",
    // Trips are planned on the flight-history model (planRouteAnswer).
    summary: (cfg) =>
      cfg?.flightHistoryModel
        ? "Itineraries between two airports, ranked by Starlink coverage"
        : "Starlink odds between two airports, in words",
    description: (cfg) =>
      cfg?.flightHistoryModel
        ? "The nonstop first when our current schedule has a Starlink aircraft on it and its odds are 30% or more, then connections ranked by the expected share of flying time on Starlink, less a little for each stop and hour of the trip. Times are each flight's usual ones from its history, or the searched day's where it is on record: confirm them with the airline before booking."
        : "Answers in words, in `message`: `itineraries` is always empty for this airline.",
    on: (site) => !isHub(site),
    parameters: () => [
      ...pairParams("Departure"),
      query(
        "date",
        false,
        "Travel date, YYYY-MM-DD: lets aircraft already assigned that day count.",
        { type: "string", format: "date" }
      ),
      query("max_stops", false, "Most connections, 0 to 3. Default 2; more than 3 counts as 3.", {
        type: "integer",
        minimum: 0,
        maximum: 3,
      }),
    ],
    answer: () => "PlanRouteAnswer",
    errors: [400],
  },
  {
    path: "/api/route-flights",
    operationId: "routeFlights",
    summary: "The nonstops we have seen on an airport pair, with their Starlink odds",
    description:
      "Each flight number seen flying the pair: usual departure time, weekdays, aircraft types, odds, and the assigned aircraft where one is known.",
    on: (site) => !isHub(site) && site.features.routePlannerPage,
    parameters: () => [
      ...pairParams("Departure"),
      query("date", false, "YYYY-MM-DD, from yesterday to 330 days ahead.", {
        type: "string",
        format: "date",
      }),
      query("history", false, "`1` adds each flight's latest departures.", {
        type: "string",
        enum: ["1"],
      }),
    ],
    answer: () => "RouteFlightsAnswer",
    errors: [400],
    cache: "five minutes",
  },
  {
    path: "/api/compare-route",
    operationId: "compareRoute",
    summary: "Starlink odds per airline on one nonstop route",
    description: `The odds of each of ${hubAirlines("public")} on the pair, best first: by the average odds of its regular flights there, where we know any.`,
    on: isHub,
    parameters: () => pairParams("Departure"),
    answer: () => "CompareRouteAnswer",
    errors: [400],
  },
  {
    path: "/api/routes",
    operationId: "listRoutes",
    summary: "Routes flown by Starlink aircraft in the current schedule window",
    description: "Departures on Starlink-equipped aircraft, for the routes with the most of them.",
    on: (site) => site.features.routesPage,
    parameters: () => [],
    answer: () => "RoutesAnswer",
    errors: [],
    cache: "five minutes",
  },
  {
    path: "/api/fleet-summary",
    operationId: "fleetSummary",
    summary: "Starlink installs and fleet totals, per airline and aircraft family",
    description: `The counts our pages print, for ${hubAirlines("public")}.`,
    on: () => true,
    parameters: () => [],
    answer: () => "FleetSummary",
    errors: [],
    cache: "five minutes",
  },
  {
    path: "/api/data",
    operationId: "fleetData",
    summary: "Every Starlink aircraft this site counts, with its upcoming flights",
    description:
      "The equipped aircraft, the fleet totals, and each aircraft's upcoming flights. Read `countedAt` with the counts.",
    on: () => true,
    parameters: () => [],
    answer: () => "FleetData",
    errors: [],
  },
];

const ERROR_WORDS: Record<number, string> = {
  400: "A parameter is missing or can't be used.",
  404: "An airline this host does not answer.",
};

function operation(op: Op, site: SiteConfig): Schema {
  const cfg = airlineOf(site);
  const words = (w: Op["summary"]) => (typeof w === "string" ? w : w(cfg));
  const description = words(op.description);
  return {
    operationId: op.operationId,
    summary: words(op.summary),
    description: op.cache ? `${description} Cached for ${op.cache}.` : description,
    ...(op.parameters(cfg).length ? { parameters: op.parameters(cfg) } : {}),
    responses: {
      200: {
        description: op.answersErrors
          ? "The answer, or an `error` body for an airline this host does not track."
          : "The answer.",
        content: {
          "application/json": {
            schema: op.answersErrors
              ? { anyOf: [ref(op.answer(site)), ref("Error")] }
              : ref(op.answer(site)),
          },
        },
      },
      ...Object.fromEntries(
        op.errors.map((status) => [
          status,
          {
            description: ERROR_WORDS[status],
            content: { "application/json": { schema: ref("Error") } },
          },
        ])
      ),
      429: {
        description: `Over the rate limit (${RATE_LIMIT_NOTE}). Wait for Retry-After.`,
        content: { "application/json": { schema: ref("Error") } },
      },
    },
  };
}

/** The operations this host answers, in document order. */
export function openApiOperations(site: SiteConfig): { path: string; operationId: string }[] {
  return OPS.filter((op) => op.on(site)).map(({ path, operationId }) => ({ path, operationId }));
}

/** Every path the document can describe, on some host. */
export const OPENAPI_PATHS: readonly string[] = OPS.map((op) => op.path);

export function openApiDocument(site: SiteConfig): Schema {
  const cfg = airlineOf(site);
  const hub = SITES.airline.canonicalHost;
  const ops = OPS.filter((op) => op.on(site));
  const used = new Set<string>(["Error"]);
  const visit = (name: string) => {
    if (used.has(name)) return;
    used.add(name);
    JSON.stringify(SCHEMAS[name]).replace(/#\/components\/schemas\/(\w+)/g, (_, dep) => {
      visit(dep);
      return "";
    });
  };
  for (const op of ops) visit(op.answer(site));
  const scope = cfg
    ? `${cfg.name} flights and aircraft. Other airlines' flights, and the comparison of airlines on a route, are on the multi-airline tracker: https://${hub}${OPENAPI_PATH}.`
    : "Every airline this tracker looks up, detected from the flight number.";
  return {
    openapi: "3.1.0",
    info: {
      title: `${site.brand.title} API`,
      version: "1",
      description: [
        `Read-only JSON about Starlink Wi-Fi on airline flights: ${scope}`,
        `No key and no sign-in. CORS is open. Limit: ${RATE_LIMIT_NOTE}.`,
        "Answers can gain keys, so ignore keys you don't know. /api/check-flight and /api/check-any-flight never drop or rename one.",
        `For assistants that speak MCP, the same data is at https://${site.canonicalHost}/mcp.`,
      ].join("\n\n"),
    },
    servers: [{ url: `https://${site.canonicalHost}` }],
    paths: Object.fromEntries(ops.map((op) => [op.path, { get: operation(op, site) }])),
    components: {
      schemas: Object.fromEntries([...used].sort().map((name) => [name, SCHEMAS[name]])),
    },
  };
}

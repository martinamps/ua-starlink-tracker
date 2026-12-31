/**
 * The on-board banner's answer: the plane our stored schedule puts on the
 * flight a visitor typed, for the leg in the air now. Read only from what the
 * flight updater already stored (the departure slots the flight page reads,
 * worded through slotVerdict and verdictSummary), never a live lookup: the
 * typed number is a visitor's claim, and the answer must cost no upstream call.
 * Where nothing is stored for the leg, or the read behind it is old, it says
 * so instead of naming a plane.
 *
 * Many who type a number here are on another flight and ask about a later one,
 * so a flight that isn't in the air is answered for another stored leg: one
 * that should have landed, which a late flight may still be on, or the next
 * departure we have a plane for. Its plane is told in the sentence alone,
 * never in `tail`: the speed check ties its result to `tail`, and only the leg
 * in the air is the visitor's.
 */
import { aircraftName } from "../airlines/aircraft-families";
import { canonicalFlightInput } from "../airlines/flight-input";
import { buildAirlineFlightNumberVariants, ensureAirlinePrefix } from "../airlines/flight-number";
import type { AirlineConfig, SiteConfig } from "../airlines/registry";
import {
  basisSentence,
  countNoteSentence,
  decideCarrier,
  isPlausibleFlightNumber,
  listedWording,
  saysProbably,
  slotVerdict,
  unconfirmedPlane,
  verdictSummary,
} from "../api/check-flight-core";
import { tailHref } from "../components/tail-link";
import { ageLabel, shortDate, zonedDeparture } from "../components/ui/format";
import type { DepartureSlot } from "../database/database";
import { DEPARTURE_WINDOW_HOURS, DEPARTURE_WINDOW_SEC } from "../database/sql/windows";
import { airportTimezone } from "../utils/airport-tz";
import type { ScopedReader } from "./context";

/** A leg counts as the one a visitor is on from boarding until a late arrival. */
const BOARDING_LEAD_SEC = 60 * 60;
export const LATE_ARRIVAL_SEC = 90 * 60;
/** The longest leg we look back over for a departure still in the air. */
const LONGEST_LEG_SEC = 20 * 60 * 60;
/** The updater re-reads every listed tail's schedule within one lap (about
 * 7.4 h for United); a row whose last read is older than this means reads of
 * that plane have stopped. It does not bound a swap onto an unlisted plane,
 * which nothing reads: that row looks fresh until the listed plane's next read,
 * which is why every answer says planes can be swapped. */
export const ONBOARD_STALE_SEC = 12 * 60 * 60;

/** Past the late landing, how long a landed leg is still worth naming to
 * someone whose flight runs later still. */
const VERY_LATE_SEC = 6 * 60 * 60;

/** Which stored leg an answer speaks of: the one in the air, the next to
 * leave, one that should have landed, or `several` where more than one could
 * be the visitor's. Null where no stored leg could be told. */
export type OnboardLeg = "in_air" | "next" | "landed" | "several";

export type OnboardStatus = "plane" | "none" | "stale" | "invalid" | "not_tracked";

export interface OnboardAnswer {
  status: OnboardStatus;
  leg: OnboardLeg | null;
  /** The number as we read it ("UA2019"); null where it isn't one. */
  flight: string | null;
  /** The answer in one or two sentences. */
  text: string;
  /** A caveat that belongs with the answer, or null. */
  note: string | null;
  /** Where the answer comes from, and how old that read is. */
  record: string | null;
  tail: string | null;
  /** This host's page for the plane, or null. */
  tail_href: string | null;
  has_starlink: boolean | null;
}

const answer = (
  status: OnboardStatus,
  flight: string | null,
  text: string,
  extra: Partial<OnboardAnswer> = {}
): OnboardAnswer => ({
  status,
  leg: null,
  flight,
  text,
  note: null,
  record: null,
  tail: null,
  tail_href: null,
  has_starlink: null,
  ...extra,
});

const onlyOne = <T>(xs: readonly T[]): T | null => (xs.length === 1 ? xs[0] : null);

/**
 * The departure a visitor typing the number now is on. A leg between its
 * scheduled times answers first: on a through flight with a short stop, the
 * next leg's boarding window overlaps the leg still in the air, and the
 * visitor is on the one in the air. Only with none between its times do the
 * boarding hour and a late landing count. Two legs that still both qualify
 * name none: we can't tell which plane the visitor is on.
 */
export function legInAir<T extends Pick<DepartureSlot, "departure_time" | "arrival_time">>(
  slots: readonly T[],
  now: number
): T | null {
  return onlyOne(legsNow(slots, now));
}

/** Every leg legInAir chooses from; more than one is why it names none. */
function legsNow<T extends Pick<DepartureSlot, "departure_time" | "arrival_time">>(
  slots: readonly T[],
  now: number
): T[] {
  const flying = slots.filter((s) => s.departure_time <= now && now <= s.arrival_time);
  if (flying.length > 0) return flying;
  return slots.filter(
    (s) => s.departure_time - BOARDING_LEAD_SEC <= now && now <= s.arrival_time + LATE_ARRIVAL_SEC
  );
}

type OtherLeg = { leg: "next" | "landed"; slot: DepartureSlot };

/** With no leg now, the stored legs worth naming, the likeliest first. That is
 * one a read made after its due time still listed, since the source drops a leg
 * once it lands; after it, the nearest to now. */
function otherLegs(slots: readonly DepartureSlot[], now: number): OtherLeg[] {
  const ranked = slots.flatMap((slot): Array<OtherLeg & { away: number }> => {
    const { departure_time: dep, arrival_time: due, last_updated: read } = slot;
    if (dep > now) return [{ leg: "next", slot, away: dep - now }];
    // No arrival after its departure: the row has no due time to tell.
    if (due <= dep || now - due > VERY_LATE_SEC) return [];
    return [{ leg: "landed", slot, away: read > due ? 0 : now - due }];
  });
  return ranked.sort((a, b) => a.away - b.away);
}

const SWAP_NOTE = "Planes can be swapped, so the one you're on may differ.";
const NEXT_SWAP_NOTE =
  "Before departure the plane can be swapped, or the flight moved or cancelled.";

function sinceListed(reader: ScopedReader, tail: string): string | null {
  const listing = reader.getTailRecord(tail)?.listing;
  if (!listing?.found) return null;
  return `on our list since ${shortDate(listing.found)}${listing.foundApprox ? " or earlier" : ""}`;
}

/** "N37502, an A321neo", or the bare tail with no type. */
function planeName(tail: string, raw: string | null): string {
  if (!raw) return tail;
  const name = aircraftName(raw);
  return `${tail}, ${/^[AEIOU8]/i.test(name) ? "an" : "a"} ${name}`;
}

/** planeName before "on UA2019": its type, once opened by a comma, closes with one. */
const planeOn = (plane: string) => (plane.includes(",") ? `${plane},` : plane);

/** The plane's page here, only where this host serves one for that tail. */
function pageFor(
  site: SiteConfig,
  reader: ScopedReader,
  tail: string,
  airline: string
): string | null {
  const href = tailHref(site, tail, airline);
  return href && reader.resolveTail(tail) === tail ? href : null;
}

export function onboardAnswer(
  cfg: AirlineConfig,
  site: SiteConfig,
  reader: ScopedReader,
  typed: string,
  now: number
): OnboardAnswer {
  const raw = canonicalFlightInput(typed).slice(0, 8);
  if (!/^[A-Z]{2,3}\d{1,4}$/.test(raw)) {
    return answer("invalid", null, "That doesn't look like a flight number. Try one like UA2019.");
  }
  const decision = decideCarrier(cfg, raw);
  if (decision.outcome !== "resolved") {
    return answer(
      "not_tracked",
      raw,
      `We hold no stored planes for ${raw}: this site follows ${cfg.shortName} flights.`
    );
  }
  const flight = ensureAirlinePrefix(cfg, raw);
  if (!isPlausibleFlightNumber(cfg, flight)) {
    return answer("invalid", null, "That doesn't look like a flight number. Try one like UA2019.");
  }
  const slots = reader.getDepartureSlots({
    from: now - LONGEST_LEG_SEC,
    to: now + DEPARTURE_WINDOW_SEC,
    partners: true,
    flightNumbers: buildAirlineFlightNumberVariants(cfg, flight),
  });
  const slot = legInAir(slots, now);
  if (!slot) return notInAir(cfg, reader, flight, slots, now);
  const record = recordLine(slot, now);
  if (now - slot.last_updated > ONBOARD_STALE_SEC) {
    return answer(
      "stale",
      flight,
      `Our last read of ${flight}'s plane is ${ageLabel(slot.last_updated, now).replace(/ ago$/, "")} old, too old to name your plane.`,
      { leg: "in_air", record }
    );
  }
  const route = `${slot.departure_airport} to ${slot.arrival_airport}`;
  const told = tellPlane(cfg, reader, flight, slot, now);
  if (!told) {
    return answer(
      "none",
      flight,
      `Our stored schedule has no settled plane for ${flight} right now, so we can't name it.`,
      { leg: "in_air", record }
    );
  }
  return answer(
    "plane",
    flight,
    `Our schedule has ${planeOn(told.plane)} on ${flight} (${route}). ${told.wifi}`,
    {
      leg: "in_air",
      record,
      note: told.note,
      tail: told.tail,
      tail_href: pageFor(site, reader, told.tail, slot.airline),
      has_starlink: told.hasStarlink,
    }
  );
}

const recordLine = (slot: DepartureSlot, now: number, swap = SWAP_NOTE) =>
  `From our stored schedule, read ${ageLabel(slot.last_updated, now)}. ${swap}`;

/** The answer where no single leg of the flight is in the air by our times. */
function notInAir(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flight: string,
  slots: readonly DepartureSlot[],
  now: number
): OnboardAnswer {
  if (legsNow(slots, now).length > 1) {
    return answer(
      "none",
      flight,
      `Our stored schedule has more than one leg of ${flight} around now, so we can't name your plane.`,
      { leg: "several" }
    );
  }
  // The first that can be named: an old read or rows that disagree on one leg
  // don't hide the plane we hold for another.
  for (const { leg, slot } of otherLegs(slots, now)) {
    if (now - slot.last_updated > ONBOARD_STALE_SEC) continue;
    const told = tellPlane(cfg, reader, flight, slot, now);
    if (!told) continue;
    const route = `${slot.departure_airport} to ${slot.arrival_airport}`;
    // A visitor in the air reads this too, so the next departure's plane comes
    // only after the words that it isn't theirs.
    const text =
      leg === "next"
        ? `Our stored schedule has no ${flight} in the air right now, so we can't name the plane you're on. The next ${flight} we have a plane for is ${route}, due to leave ${zonedDeparture(slot.departure_time, airportTimezone(slot.departure_airport)).full}, with ${told.plane}. ${told.wifi}`
        : `By our stored times ${flight} (${route}) was due in on ${zonedDeparture(slot.arrival_time, airportTimezone(slot.arrival_airport)).full}. If it's running late and you're on it, the plane we have for it is ${told.plane}. ${told.wifi}`;
    const record = recordLine(slot, now, leg === "next" ? NEXT_SWAP_NOTE : SWAP_NOTE);
    return answer("none", flight, text, { leg, note: told.note, record });
  }
  return answer(
    "none",
    flight,
    `Our stored schedule can't name a plane for ${flight}, now or in the next ${DEPARTURE_WINDOW_HOURS} hours: it follows the planes on our Starlink list. If you're on ${flight} now, your plane may not be on that list, or we haven't matched it to this flight yet. For a later flight, the "Check a flight" page can look further ahead.`
  );
}

const unconfirmedWords = (note: string) => `Its Starlink is not confirmed. ${note}`;

interface ToldPlane {
  tail: string;
  plane: string;
  /** What our record says of its Wi-Fi, as a sentence. */
  wifi: string;
  note: string | null;
  /** Null: no settled reading of the plane, only how it is listed. */
  hasStarlink: boolean | null;
}

/** A stored leg's plane in words; null where our rows disagree about it. */
function tellPlane(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flight: string,
  slot: DepartureSlot,
  now: number
): ToldPlane | null {
  const verdict = slotVerdict(cfg, reader, flight, slot, now);
  if (!verdict) {
    // A slot that is equipped yet gives no verdict is rows disagreeing: name
    // nothing. Otherwise the plane isn't counted: either our list doesn't hold
    // it, or it holds it and the count doesn't (held for its fit by a hangar
    // note, say), and the two read differently.
    if (slot.equipped === 1) return null;
    const open = unconfirmedPlane(cfg, reader, slot.tail_number, now);
    const listed = reader.assignedTails.getStarlinkPlaneByTail(slot.tail_number) !== null;
    return {
      tail: slot.tail_number,
      plane: planeName(slot.tail_number, slot.aircraft_type),
      wifi: open
        ? unconfirmedWords(open.note)
        : listed
          ? "It is on our Starlink list, but our records don't count it as equipped."
          : "It is not on our Starlink list.",
      note: null,
      // Not a no: we hold no settled reading of the plane, only how it is listed.
      hasStarlink: null,
    };
  }
  const summary = verdictSummary(verdict);
  const a = summary.assignment;
  if (!a || summary.hasStarlink === null) return null;
  const since = sinceListed(reader, a.tail);
  let status: string;
  if (summary.hasStarlink) {
    status =
      summary.confidence === "verified"
        ? `It has Starlink${since ? `, ${since}` : ""}.`
        : summary.confidence === "type" && verdict.kind === "scheduled"
          ? `It has Starlink. ${basisSentence(verdict.restsOn)}`
          : saysProbably(cfg, summary.confidence)
            ? "It probably has Starlink: it is listed, not yet verified."
            : `Starlink: ${listedWording(cfg).status}${since ? ` (${since})` : ""}.`;
  } else {
    status = summary.unconfirmed
      ? unconfirmedWords(summary.unconfirmed.note)
      : a.wifi === "no"
        ? "It has no Wi-Fi on our record."
        : a.wifi && a.wifi !== "non-Starlink"
          ? `It has ${a.wifi} Wi-Fi, not Starlink.`
          : "It does not have Starlink on our record.";
  }
  return {
    tail: a.tail,
    plane: planeName(a.tail, a.aircraft),
    wifi: status,
    note:
      (countNoteSentence(verdict, cfg) || null) ??
      (summary.hasStarlink && summary.confidence === "likely"
        ? listedWording(cfg).siteLimit
        : null),
    hasStarlink: summary.hasStarlink,
  };
}

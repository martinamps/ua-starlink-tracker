/**
 * The on-board banner's answer: the plane our stored schedule puts on the
 * flight a visitor typed, for the leg in the air now. Read only from what the
 * flight updater already stored (the departure slots the flight page reads,
 * worded through slotVerdict and verdictSummary), never a live lookup: the
 * typed number is a visitor's claim, and the answer must cost no upstream call.
 * Where nothing is stored for the leg, or the read behind it is old, it says
 * so instead of naming a plane.
 */
import { aircraftName } from "../airlines/aircraft-families";
import { canonicalFlightInput } from "../airlines/flight-input";
import { buildAirlineFlightNumberVariants, ensureAirlinePrefix } from "../airlines/flight-number";
import type { AirlineConfig, SiteConfig } from "../airlines/registry";
import {
  decideCarrier,
  firstReadField,
  isPlausibleFlightNumber,
  listedWording,
  shopExitField,
  slotVerdict,
  verdictSummary,
} from "../api/check-flight-core";
import { tailHref } from "../components/tail-link";
import { ageLabel, shortDate } from "../components/ui/format";
import type { DepartureSlot } from "../database/database";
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

export type OnboardStatus = "plane" | "none" | "stale" | "invalid" | "not_tracked";

export interface OnboardAnswer {
  status: OnboardStatus;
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
  const flying = slots.filter((s) => s.departure_time <= now && now <= s.arrival_time);
  if (flying.length > 0) return onlyOne(flying);
  return onlyOne(
    slots.filter(
      (s) => s.departure_time - BOARDING_LEAD_SEC <= now && now <= s.arrival_time + LATE_ARRIVAL_SEC
    )
  );
}

const SWAP_NOTE = "Planes can be swapped, so the one you're on may differ.";

function sinceListed(reader: ScopedReader, tail: string): string | null {
  const listing = reader.getTailRecord(tail)?.listing;
  if (!listing?.found) return null;
  return `on our list since ${shortDate(listing.found)}${listing.foundApprox ? " or earlier" : ""}`;
}

/** ", an A321neo," between the tail and the verb; empty with no type. */
function typeClause(raw: string | null): string {
  if (!raw) return "";
  const name = aircraftName(raw);
  return `, ${/^[AEIOU8]/i.test(name) ? "an" : "a"} ${name},`;
}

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
    to: now + BOARDING_LEAD_SEC,
    partners: true,
    flightNumbers: buildAirlineFlightNumberVariants(cfg, flight),
  });
  const slot = legInAir(slots, now);
  if (!slot) {
    return answer(
      "none",
      flight,
      `Our stored schedule has no ${flight} in the air right now, so we can't name your plane.`
    );
  }
  const record = `From our stored schedule, read ${ageLabel(slot.last_updated, now)}. ${SWAP_NOTE}`;
  if (now - slot.last_updated > ONBOARD_STALE_SEC) {
    return answer(
      "stale",
      flight,
      `Our last read of ${flight}'s plane is ${ageLabel(slot.last_updated, now).replace(/ ago$/, "")} old, too old to name your plane.`,
      { record }
    );
  }
  const route = `${slot.departure_airport} to ${slot.arrival_airport}`;
  const verdict = slotVerdict(cfg, reader, flight, slot, now);
  if (!verdict) {
    // A slot that is equipped yet gives no verdict is rows disagreeing: name
    // nothing. Otherwise the plane isn't counted: either our list doesn't hold
    // it, or it holds it and the count doesn't (held for its fit by a hangar
    // note, say), and the two read differently.
    if (slot.equipped === 1) {
      return answer(
        "none",
        flight,
        `Our stored schedule has no settled plane for ${flight} right now, so we can't name it.`,
        { record }
      );
    }
    const type = typeClause(slot.aircraft_type);
    const listed = reader.assignedTails.getStarlinkPlaneByTail(slot.tail_number) !== null;
    const status = listed
      ? "It is on our Starlink list, but our records don't count it as equipped."
      : "It is not on our Starlink list.";
    return answer(
      "plane",
      flight,
      `Our schedule has ${slot.tail_number}${type} on ${flight} (${route}). ${status}`,
      {
        record,
        tail: slot.tail_number,
        tail_href: pageFor(site, reader, slot.tail_number, slot.airline),
        // Not a no: we hold no settled reading of the plane, only how it is listed.
        has_starlink: null,
      }
    );
  }
  const summary = verdictSummary(verdict);
  const a = summary.assignment;
  if (!a || summary.hasStarlink === null) {
    return answer("none", flight, `Our stored schedule can't name ${flight}'s plane right now.`, {
      record,
    });
  }
  const type = typeClause(a.aircraft);
  const lead = `Our schedule has ${a.tail}${type} on ${flight} (${a.origin} to ${a.destination}).`;
  const since = sinceListed(reader, a.tail);
  let status: string;
  if (summary.hasStarlink) {
    status =
      summary.confidence === "verified"
        ? `It has Starlink${since ? `, ${since}` : ""}.`
        : `Starlink: ${listedWording(cfg).status}${since ? ` (${since})` : ""}.`;
  } else {
    status =
      a.wifi === "no"
        ? "It has no Wi-Fi on our record."
        : a.wifi && a.wifi !== "non-Starlink"
          ? `It has ${a.wifi} Wi-Fi, not Starlink.`
          : "It does not have Starlink on our record.";
  }
  const firstRead = firstReadField(summary, cfg).first_read as { note: string } | undefined;
  const shopExit = shopExitField(summary, cfg).shop_exit as { note: string } | undefined;
  return answer("plane", flight, `${lead} ${status}`, {
    record,
    note:
      firstRead?.note ??
      shopExit?.note ??
      (summary.hasStarlink && summary.confidence !== "verified"
        ? listedWording(cfg).siteLimit
        : null),
    tail: a.tail,
    tail_href: pageFor(site, reader, a.tail, slot.airline),
    has_starlink: summary.hasStarlink,
  });
}

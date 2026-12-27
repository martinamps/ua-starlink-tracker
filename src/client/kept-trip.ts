/**
 * What /check-trip keeps of a check, so that Back from a flight's page draws
 * the trip again: each flight's number, date and airports, and nothing else.
 * The pasted text holds names and confirmation codes, so it is never kept.
 *
 * They are held in the page's own entry in this tab's history (history.state).
 * That is in no address and in no request, and no other page can read it. The
 * browser keeps it with the tab: a copied tab, a closed one that is reopened
 * and a session restored after a restart bring it along, as Back and a reload
 * do. A link, a typed address or a new tab starts a visit that holds nothing
 * (isNewVisit).
 */
import {
  TRIP_MAX_LEGS,
  type TripLeg,
  type TripRead,
  type TripReadRules,
} from "../airlines/booking-text";
import { isRealIsoDate } from "../utils/board-date";

/** Dates: one, two where the text could mean either day, none where it gave none. */
interface KeptFlight {
  flight: string;
  dates: string[];
  airports?: [string, string];
}

/** What to keep of a check; null, which clears the entry, where it found no flight. */
export function keptTrip(read: TripRead): { trip: KeptFlight[] } | null {
  const trip = [...read.legs, ...read.elsewhere].map((l) => ({
    flight: l.flight,
    dates: l.date ? [l.date] : (l.dates ?? []),
    ...(l.origin && l.destination
      ? { airports: [l.origin, l.destination] as [string, string] }
      : {}),
  }));
  return trip.length > 0 ? { trip } : null;
}

/**
 * Whether this page was opened by a link or an address, not by Back or a
 * reload. Opening the address the tab is already on takes over its history
 * entry with what that holds, so the entry alone can't tell.
 */
export function isNewVisit(): boolean {
  const [opened] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return opened?.type === "navigate";
}

const isAirport = (v: unknown) => typeof v === "string" && /^[A-Z]{3}$/.test(v);

/** A kept flight as the reader gave it, or null for anything off-shape. */
function legOf(v: unknown): TripLeg | null {
  const k = v as Partial<KeptFlight> | null;
  if (typeof k?.flight !== "string" || !/^[A-Z0-9]{2}\d{1,4}$/.test(k.flight)) return null;
  if (!Array.isArray(k.dates) || k.dates.length > 2) return null;
  if (!k.dates.every((d) => typeof d === "string" && isRealIsoDate(d))) return null;
  const [first, second] = k.dates;
  const airports = Array.isArray(k.airports) && k.airports.every(isAirport) ? k.airports : [];
  return {
    flight: k.flight,
    carrier: k.flight.slice(0, 2),
    date: second ? null : (first ?? null),
    ...(second ? { dates: [first, second] } : {}),
    ...(airports.length === 2 ? { origin: airports[0], destination: airports[1] } : {}),
  };
}

/** The check a visit's history entry holds, or null where it holds none. */
export function tripFrom(state: unknown, rules: TripReadRules): TripRead | null {
  const trip = (state as { trip?: unknown } | null)?.trip;
  if (!Array.isArray(trip)) return null;
  const answered = new Map(rules.carriers.map((c) => [c.iata, c.answered]));
  const flights = trip.map(legOf).filter((l): l is TripLeg => !!l && answered.has(l.carrier));
  if (flights.length === 0) return null;
  return {
    legs: flights.filter((l) => answered.get(l.carrier)).slice(0, TRIP_MAX_LEGS),
    elsewhere: flights.filter((l) => !answered.get(l.carrier)),
    over: 0,
  };
}

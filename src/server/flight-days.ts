/**
 * The two days an undated flight page answers for at its top.
 *
 * A search engine sends most readers to a page with no date in its address,
 * and that page can only answer for the departures ahead. Someone who flies
 * tomorrow reads today's yes as theirs unless the day stands in front of it
 * and tomorrow has a line of its own. So the first day is that of the
 * departure the page opens with, and where that is today at its airport, the
 * second is tomorrow whatever we hold of it: with nothing held, the line says
 * so and links to that day's check. Otherwise the second is the next day we
 * hold an answer for, if there is one.
 *
 * Our own rows only: no look-up is made for either day.
 */
import type { CancelledLeg } from "../api/check-flight-core";
import type {
  AssignedDeparture,
  DayDeparture,
  FlightDay,
  UnheldDeparture,
} from "../components/check-flight/types";
import { airportTimezone, localDateISO } from "../utils/airport-tz";

/** A departure our rows name a plane for. `answer` reads what we hold of that
 * plane's Wi-Fi, and is called only for a day the page shows. */
export interface HeldDeparture {
  origin: string;
  destination: string;
  departure: number;
  answer: () => AssignedDeparture | null;
}

const DAY_MS = 86_400_000;
const dayAfter = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

type Dated = DayDeparture & { date: string; zone: string };

const unknown = (u: UnheldDeparture): Dated => ({
  date: u.date,
  zone: u.zone,
  at: u.expected,
  origin: u.origin,
  destination: u.destination,
  unheld: u,
});

/** Another leg of the day, named also where it may not fly that day: beside
 * its number's yes for a different leg, silence reads as the same yes. */
const otherLeg = (u: UnheldDeparture): Dated => ({ ...unknown(u), ...(u.sameDayLeg ?? {}) });

export function flightDays(q: {
  now: number;
  /** The departure the page has an answer to open with. */
  lead: AssignedDeparture | null;
  /** Those expected before it that we have none for. */
  unheld: readonly UnheldDeparture[];
  held: readonly HeldDeparture[];
  /** Those expected on either side of the lead, of a number that flies several
   * legs: a day that names one leg's answer names the leg we have none for. */
  otherLegs: readonly UnheldDeparture[];
  /** The leg the page was asked about, when it was: see FlightDay. */
  leg?: FlightDay["leg"];
  /** The legs listed as cancelled on a local date. */
  cancelledOn: (date: string) => readonly CancelledLeg[];
}): FlightDay[] {
  const { now, lead, unheld } = q;
  const first = Math.min(
    lead?.departure ?? Number.POSITIVE_INFINITY,
    unheld[0]?.expected ?? Number.POSITIVE_INFINITY
  );
  if (!Number.isFinite(first)) return [];

  const known: Dated[] = unheld.map(unknown);
  const taken = new Set(unheld.map((u) => `${u.origin}|${u.date}`));
  const pending: Array<HeldDeparture & { date: string; zone: string }> = [];
  for (const h of q.held) {
    const zone = airportTimezone(h.origin);
    if (!zone || h.departure < first) continue;
    const date = localDateISO(h.departure, zone);
    if (taken.has(`${h.origin}|${date}`)) continue;
    taken.add(`${h.origin}|${date}`);
    pending.push({ ...h, date, zone });
  }

  const soonest = [
    ...known.map((k) => ({ at: k.at, date: k.date, zone: k.zone })),
    ...pending.map((p) => ({ at: p.departure, date: p.date, zone: p.zone })),
  ].sort((a, b) => a.at - b.at);
  const opening = soonest[0];
  if (!opening) return [];
  // Not later than today: a late flight can still open the page past midnight.
  const near = opening.date <= localDateISO(now, opening.zone);
  const later = near
    ? dayAfter(opening.date)
    : soonest
        .map((s) => s.date)
        .filter((d) => d > opening.date)
        .sort()[0];

  // Beside a departure whose route isn't settled, any leg may be that one.
  const legsLeft = q.otherLegs
    .map(otherLeg)
    .filter(
      (u) =>
        u.origin &&
        !u.unheld?.cancelled &&
        u.at > first &&
        !taken.has(`${u.origin}|${u.date}`) &&
        !known.some((k) => k.date === u.date && !k.origin)
    );

  return [opening.date, later].flatMap((date): FlightDay[] => {
    if (!date) return [];
    const off = q.cancelledOn(date).flatMap((c): Dated[] => {
      const zone = airportTimezone(c.origin);
      if (!zone || c.departure_time < first) return [];
      if (known.some((k) => k.unheld?.cancelled && k.date === date && k.origin === c.origin))
        return [];
      return [
        {
          date,
          zone,
          at: c.departure_time,
          origin: c.origin,
          destination: c.destination,
          cancelled: { confirmed: c.confirmed },
        },
      ];
    });
    const isOff = (origin: string | null) => off.some((c) => c.origin === origin);
    const departures = [
      ...off,
      ...known.filter((k) => k.date === date && !isOff(k.origin)),
      ...pending
        .filter((p) => p.date === date && !isOff(p.origin))
        .map(
          (p): Dated => ({
            date,
            zone: p.zone,
            at: p.departure,
            origin: p.origin,
            destination: p.destination,
            answer: p.answer(),
          })
        ),
      ...legsLeft.filter((u) => u.date === date && !isOff(u.origin)),
    ].sort((a, b) => a.at - b.at);
    return [
      {
        date,
        zone: departures[0]?.zone ?? opening.zone,
        ...(q.leg !== undefined ? { leg: q.leg } : {}),
        departures: departures.map(({ date: _d, zone: _z, ...d }) => d),
      },
    ];
  });
}

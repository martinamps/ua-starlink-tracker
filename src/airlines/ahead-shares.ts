/**
 * How often an answer given ahead of time was still true when the flight left,
 * by the type of the plane we had named. THE one table of these figures:
 * whatever says or ranks by how sure such an answer is reads it here.
 *
 * `yes` is measured: once a day over its dates, every United departure our
 * schedule rows put on a listed Starlink plane, against the plane that public
 * ADS-B data (adsb.lol) then saw leave under that number. It lasted if it left
 * on a listed plane, the one we named or another. A cell needs 100 flights, 40
 * planes-and-days and 5 days; anything thinner is null and nothing is said for
 * it. United swaps regional jets more often than mainline, but there nearly
 * every plane it swaps in has Starlink too.
 *
 * To re-measure: replace a side's dates and every figure of it together. A
 * type is fitted fast enough that figures stop being quoted after MAX_AGE_DAYS.
 *
 * Bundled for the browser: keep the imports light.
 */
import { SURE_FROM, monthDay, probLabel, shortDate } from "../components/ui/format";
import { article } from "../utils/grammar";
import { normalizeAircraftType } from "./aircraft-families";

/** Flights that left on a Starlink plane, of those scored. */
type Lasted = readonly [lasted: number, scored: number] | null;

const HOUR = 3600;

/** The columns below, by hours from the answer to the listed departure. */
const BANDS = [
  { from: 0, words: "less than 12 hours ahead" },
  { from: 12, words: "12 to 24 hours ahead" },
  { from: 24, words: "24 to 48 hours ahead" },
  { from: 48, words: "more than 48 hours ahead" },
] as const;

/** The measurement reached no further ahead than this. */
const MEASURED_TO_HOURS = 72;

type Row = readonly [Lasted, Lasted, Lasted, Lasted];

/** Where a side's figures come from, and the days they cover. */
interface Side {
  basis: "measured";
  from: string;
  to: string;
}

export const AHEAD_SHARES: {
  airline: string;
  yes: Side;
  types: ReadonlyArray<{ name: string; families: readonly string[]; yes: Row }>;
} = {
  airline: "UA",
  yes: { basis: "measured", from: "2026-12-13", to: "2026-12-25" },
  types: [
    {
      name: "737 MAX 8",
      families: ["B737-MAX8"],
      yes: [
        [500, 544],
        [313, 381],
        [533, 783],
        [103, 254],
      ],
    },
    {
      name: "737 MAX 9",
      families: ["B737-MAX9"],
      yes: [
        [2016, 2184],
        [877, 1037],
        [1967, 2636],
        [638, 1037],
      ],
    },
    {
      name: "737-800",
      families: ["B737-800"],
      yes: [
        [3428, 3583],
        [1048, 1109],
        [3766, 4162],
        [1904, 2153],
      ],
    },
    {
      name: "737-900",
      families: ["B737-900"],
      yes: [
        [2669, 2815],
        [683, 756],
        [2581, 2971],
        [943, 1164],
      ],
    },
    {
      name: "777, 787 or 767",
      families: ["B777", "B787", "B767"],
      yes: [null, null, [95, 131], null],
    },
    {
      name: "A321neo",
      families: ["A321"],
      yes: [
        [1889, 1903],
        [754, 761],
        [2178, 2210],
        [562, 574],
      ],
    },
    {
      name: "CRJ550",
      families: ["CRJ-550"],
      yes: [
        [4057, 4091],
        [1101, 1115],
        [4420, 4476],
        [2419, 2462],
      ],
    },
    {
      name: "E175",
      families: ["E175"],
      yes: [
        [9094, 9145],
        [2565, 2574],
        [10345, 10403],
        [7581, 7630],
      ],
    },
  ],
};

/** Past this the figures are no longer quoted; the words stay. */
const MAX_AGE_DAYS = 60;

/** From this many hours ahead a yes says how often such a yes lasted. Closer
 * in, nine in ten last on every type and the plane is usually on its way. */
const NOTE_FROM_HOURS = 12;

/** The A321XLR shares the A321neo's family and had too few flights to score. */
const XLR = /XLR|\dNY\b/i;

const bandOf = (hours: number) => Math.max(1, BANDS.filter((b) => hours >= b.from).length) - 1;

function rowOf(type: string | null | undefined) {
  if (type && XLR.test(type)) return undefined;
  const family = normalizeAircraftType(type);
  return AHEAD_SHARES.types.find((t) => t.families.includes(family));
}

const ratio = (cell: Lasted) => (cell ? cell[0] / cell[1] : null);

function quotable({ from, to }: Side, nowSec: number): boolean {
  const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000;
  return nowSec >= day(from) && nowSec < day(to) + MAX_AGE_DAYS * 24 * HOUR;
}

const datesOf = ({ from, to }: Side) => `${monthDay(from)} to ${shortDate(to)}`;

/** Said of a yes in place of a figure: a type not scored, or figures too old. */
export const SWAP_CAVEAT_ON_DAY =
  "Aircraft can be swapped before departure, so check again on the day you fly.";

export interface AheadNote {
  /** What to say beside the answer. */
  note: string;
  /** Too many such answers broke for this one to be worded as a fact. */
  unsure: boolean;
}

interface NamedLeg {
  aircraft_type?: string | null;
  departure_time?: number | null;
}

/**
 * How far to trust a yes for the legs it names, or null when none leaves
 * NOTE_FROM_HOURS or more from now. Over several legs the least certain one
 * speaks for the answer. Only for AHEAD_SHARES.airline's flights.
 */
export function yesAhead(legs: readonly NamedLeg[], nowSec: number): AheadNote | null {
  const ahead = legs.flatMap((l) => {
    const hours = l.departure_time ? (l.departure_time - nowSec) / HOUR : 0;
    return hours >= NOTE_FROM_HOURS
      ? [{ hours, band: bandOf(hours), row: rowOf(l.aircraft_type) }]
      : [];
  });
  if (ahead.length === 0) return null;
  // A band too thin to score is no surer than the one before it.
  const unsure = ahead.some(({ row, band }) => {
    const share = ratio(row?.yes[band] ?? row?.yes[band - 1] ?? null);
    return share !== null && share < SURE_FROM;
  });
  const scored = ahead.flatMap(({ row, band, hours }) => {
    const share = ratio(row?.yes[band] ?? null);
    return row && share !== null && hours <= MEASURED_TO_HOURS
      ? [{ name: row.name, band, share }]
      : [];
  });
  if (scored.length === 0 || !quotable(AHEAD_SHARES.yes, nowSec))
    return { note: SWAP_CAVEAT_ON_DAY, unsure };
  const least = scored.reduce((a, b) => (b.share < a.share ? b : a));
  const share = probLabel(least.share).replace(">", "over ");
  const again = least.band >= 2 ? "on the day you fly" : "before you leave for the airport";
  return {
    note: `This can still change. When we named ${article(least.name)} ${least.name} with Starlink ${BANDS[least.band].words}, ${share} of those flights left with Starlink (${datesOf(AHEAD_SHARES.yes)}). Check again ${again}.`,
    unsure,
  };
}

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
 * `no` is estimated, since nothing we can read kept our past noes: of flights
 * down for a plane without Starlink, the share that left with it after all.
 * Each figure is the middle one of three counts from the same daily schedule
 * reads and departures, which 24 to 42 hours ahead differ by 13 points on the
 * 737-800 and at most 5 elsewhere. Null where too few such flights leave to
 * count. Beyond 48 hours only one of the counts reaches, so nothing is given.
 *
 * To re-measure: replace a side's dates and every figure of it together. A
 * type is fitted fast enough that figures stop being quoted after MAX_AGE_DAYS.
 *
 * AHEAD_SHARES is United's. ALASKA_SHARES has the one type of Alaska's whose
 * yes lasts too seldom; an airline or type in neither has no figure.
 *
 * Bundled for the browser: keep the imports light.
 */
import { SURE_FROM, monthDay, probLabel, shortDate, utcDayTime } from "../components/ui/format";
import { article } from "../utils/grammar";
import { normalizeAircraftType } from "./aircraft-families";

/** Flights that left on a Starlink plane, of those scored. */
type Lasted = readonly [lasted: number, scored: number];

const HOUR = 3600;

/** The columns below, by hours from the answer to the listed departure.
 * `short`: the same hours as the pages say them (AheadNote.brief), the last
 * no further than MEASURED_TO_HOURS. */
const BANDS = [
  { from: 0, words: "less than 12 hours ahead", short: "less than 12 hours ahead" },
  { from: 12, words: "12 to 24 hours ahead", short: "12 to 24 hours ahead" },
  { from: 24, words: "24 to 48 hours ahead", short: "a day or two ahead" },
  { from: 48, words: "more than 48 hours ahead", short: "two or three days ahead" },
] as const;

/** The measurement reached no further ahead than this. */
const MEASURED_TO_HOURS = 72;

type Row<T> = readonly [T, T, T, T];

/** Where a side's figures come from, and the days they cover. */
interface Side {
  basis: "measured" | "estimated";
  from: string;
  to: string;
}

interface Band {
  from: number;
  words: string;
  short: string;
}

/** What yesAhead reads of a table. */
interface YesTable {
  yes: Side;
  bands: readonly Band[];
  types: ReadonlyArray<{
    name: string;
    families: readonly string[];
    yes: ReadonlyArray<Lasted | null>;
    /** Said in place of a percentage where the count is too small for one. */
    yesWords?: string;
  }>;
}

export const AHEAD_SHARES: {
  airline: string;
  yes: Side;
  no: Side;
  types: ReadonlyArray<{
    name: string;
    families: readonly string[];
    yes: Row<Lasted | null>;
    no: Row<number | null>;
    /** `no` 12 to 24 and 24 to 48 hours ahead as the sentence says it, where it is told. */
    noWords?: readonly [string, string];
  }>;
  /** `yes` for every scored type together, for one with no figure of its own. */
  fleets: Record<"mainline" | "express", Row<Lasted>>;
} = {
  airline: "UA",
  yes: { basis: "measured", from: "2026-12-13", to: "2026-12-25" },
  no: { basis: "estimated", from: "2026-12-14", to: "2026-12-25" },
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
      no: [0.02, 0.06, 0.1, null],
      noWords: ["about 1 in 15", "about 1 in 10"],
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
      no: [0.08, 0.15, 0.24, null],
      noWords: ["about 1 in 7", "about 1 in 4"],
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
      no: [0.21, 0.38, 0.53, null],
      noWords: ["about 1 in 3", "about half"],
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
      no: [0.15, 0.28, 0.38, null],
      noWords: ["about 3 in 10", "about 4 in 10"],
    },
    {
      name: "777, 787 or 767",
      families: ["B777", "B787", "B767"],
      yes: [null, null, [95, 131], null],
      no: [0.01, 0.01, 0.01, null],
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
      no: [null, null, null, null],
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
      no: [null, null, null, null],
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
      no: [null, null, null, null],
    },
    {
      name: "A319, A320, 757, 737-700, CRJ200 or E170",
      families: ["A319", "A320", "B757", "B737-700", "CRJ-200", "E170"],
      yes: [null, null, null, null],
      no: [0.01, 0.01, 0.01, null],
    },
  ],
  fleets: {
    mainline: [
      [10586, 11123],
      [3775, 4158],
      [11149, 12922],
      [4160, 5198],
    ],
    express: [
      [13178, 13264],
      [3672, 3695],
      [14798, 14913],
      [10019, 10111],
    ],
  },
};

/**
 * Alaska's 737 MAX 8s, measured the same way for eight days over Christmas:
 * each flight counted once a column, on the twelve listed planes. Its other
 * yeses are for types every plane of which has Starlink, where a swap for
 * another of them changes nothing, so nothing is said of those.
 *
 * One step only, at 12 hours. Under 6 hours 114 of 127 lasted and from 6 to 12
 * hours 94 of 121, too few to tell the second from SURE_FROM, and "likely" is
 * already the word there. From 12 to 24, 24 to 48 and 48 to 72 hours it was
 * 65%, 66% and 56%, which can't be told apart. Twelve planes over eight days
 * put 157 of 252 anywhere from 53% to 73%, so it is said in words.
 */
const ALASKA_SHARES: YesTable & { airline: string; planes: number } = {
  airline: "AS",
  planes: 12,
  yes: { basis: "measured", from: "2026-12-23", to: "2026-12-30" },
  bands: [
    { from: 0, words: "less than 12 hours ahead", short: "less than 12 hours ahead" },
    { from: 12, words: "12 hours or more ahead", short: "12 hours or more ahead" },
  ],
  types: [
    {
      name: "737 MAX 8",
      families: ["B737-MAX8"],
      yes: [
        [170, 204],
        [157, 252],
      ],
      yesWords: "about 6 in 10",
    },
  ],
};

/** Past this the figures are no longer quoted; the words stay. */
const MAX_AGE_DAYS = 60;

/** From this many hours ahead a yes says how often such a yes lasted. Closer
 * in, most last on every type and the plane is usually on its way. */
const NOTE_FROM_HOURS = 12;

/** From this many hours ahead a no says that it can still change. */
export const NO_NOTE_FROM_HOURS = 12;

/** Far past a read's usual age. An answer resting on an older one is as sure as
 * it was when we read it, not as one given now. */
export const OLD_READ_HOURS = 12;

/** From this share of noes that turned, a no isn't worded as final. */
const TURNS_FROM = 1 / 3;

/** The A321XLR shares the A321neo's family and had too few flights to score. */
const XLR = /XLR|\dNY\b/i;

const bandOf = (hours: number, bands: readonly Band[] = BANDS) =>
  Math.max(1, bands.filter((b) => hours >= b.from).length) - 1;

function rowIn<T extends { families: readonly string[] }>(
  types: readonly T[],
  type: string | null | undefined
): T | undefined {
  if (type && XLR.test(type)) return undefined;
  const family = normalizeAircraftType(type);
  return types.find((t) => t.families.includes(family));
}

const rowOf = (type: string | null | undefined) => rowIn(AHEAD_SHARES.types, type);

const ratio = ([lasted, scored]: Lasted) => lasted / scored;

/** A band too thin to count is no surer than the one before it, so it takes
 * that one's figure; null where neither was counted. */
const cellOf = <T>(row: ReadonlyArray<T | null> | undefined, band: number): T | null =>
  row?.[band] ?? row?.[band - 1] ?? null;

function quotable({ from, to }: Side, nowSec: number): boolean {
  const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000;
  return nowSec >= day(from) && nowSec < day(to) + MAX_AGE_DAYS * 24 * HOUR;
}

const datesOf = ({ from, to }: Side) => `${monthDay(from)} to ${shortDate(to)}`;

/** Said of a yes in place of a figure: a type not scored, or figures too old. */
export const SWAP_CAVEAT_ON_DAY =
  "Aircraft can be swapped before departure, so check again on the day you fly.";

/** What every note but SWAP_CAVEAT_ON_DAY opens with. */
const CHANGES = "This can still change";

/** The brief note for a page that has named another day beside this answer's
 * own: "Saturday's plane can still change". */
export const aheadOn = (brief: string, weekday: string): string =>
  brief.replace(CHANGES, `${weekday}'s plane can still change`);

export interface AheadNote {
  /** What to say beside the answer, with the days its figure was measured on:
   * for an assistant, which quotes it with nothing around it. */
  note: string;
  /** The same for a page, whose methodology gives the days (aheadFigures). */
  brief: string;
  /** Too many such answers broke for this one to be worded as a fact. */
  unsure: boolean;
  /** When we read the plane, where that is OLD_READ_HOURS ago: both notes say it. */
  oldRead?: number;
}

interface NamedLeg {
  aircraft_type?: string | null;
  departure_time?: number | null;
  /** When we last read the plane down to fly it; absent where that isn't known. */
  last_updated?: number | null;
}

/** When a leg still to come was read, if too long ago to answer as of now. */
function oldReadOf({ departure_time, last_updated }: NamedLeg, nowSec: number): number | undefined {
  if (!last_updated || !departure_time || departure_time <= nowSec) return undefined;
  return nowSec - last_updated >= OLD_READ_HOURS * HOUR ? last_updated : undefined;
}

/** The oldest such read among an answer's legs. */
export function oldestRead(legs: readonly NamedLeg[], nowSec: number): number | undefined {
  const reads = legs.flatMap((l) => oldReadOf(l, nowSec) ?? []);
  return reads.length > 0 ? Math.min(...reads) : undefined;
}

/** The same rule for a list of flights still to come, or for having none to
 * list: when its schedule was read, if too long ago to speak of now. */
export const oldScheduleRead = (readAt: number | null, nowSec: number): number | undefined =>
  oldestRead([{ departure_time: nowSec + 1, last_updated: readAt }], nowSec);

/** Hours from when we knew a leg's plane to its departure: now, or an old read. */
export const hoursAhead = (leg: NamedLeg, nowSec: number): number =>
  leg.departure_time ? (leg.departure_time - (oldReadOf(leg, nowSec) ?? nowSec)) / HOUR : 0;

/** Planes are read one at a time, so a flight's own read is hours from the
 * airline's last. A page can link to the other's, so each says whose it is. */
const readClause = (oldRead: number, of: "the" | "this flight's" = "this flight's") =>
  `our last look at ${of} schedule was ${utcDayTime(oldRead)}`;

/** For a page with flights to count but no schedule younger than `oldRead` to
 * count them in: what it says in place of a "none". */
export const noScheduleNote = (flights: string, oldRead: number): string =>
  `We have no fresh schedule for ${flights}: ${readClause(oldRead, "the")}.`;

/** A count from an old read, dated in one short sentence. */
export const datedCount = (sentence: string, oldRead: number): string =>
  `${sentence.replace(/\.$/, "")}; ${readClause(oldRead, "the")}.`;

const BEFORE_LEAVING = "before you leave for the airport";
const THAT_DAY = "on the day you fly";

/** When to check again, by the hours left. */
const againBy = (legs: readonly NamedLeg[], nowSec: number) =>
  legs.some((l) => (l.departure_time ?? 0) - nowSec < 24 * HOUR) ? BEFORE_LEAVING : THAT_DAY;

/** What an answer resting on an old read says where no share goes with it, for
 * any airline; null where no read is old. It names `seenAt` instead, where the
 * answer is dated from an earlier sighting, so that it gives one time. */
export function oldReadNote(
  legs: readonly NamedLeg[],
  nowSec: number,
  seenAt = Number.POSITIVE_INFINITY
): AheadNote | null {
  const oldest = oldestRead(legs, nowSec);
  if (oldest === undefined) return null;
  const oldRead = Math.min(oldest, seenAt);
  const said = `${CHANGES}: ${readClause(oldRead)}. Check again ${againBy(legs, nowSec)}.`;
  return { note: said, brief: said, unsure: false, oldRead };
}

/** The same note for a list of flights, by when the first of them leaves. */
export const oldListNote = (firstLeaves: number, oldRead: number, nowSec: number): string =>
  `${CHANGES}: ${readClause(oldRead, "the")}. Check again ${againBy([{ departure_time: firstLeaves }], nowSec)}.`;

/** Whether we have figures for an airline's answers given hours ahead. */
export const hasAheadShares = (airline: string): boolean =>
  airline === AHEAD_SHARES.airline || airline === ALASKA_SHARES.airline;

/** The airline's table, and the legs it speaks for: United has a caveat for
 * every type, scored or not, and Alaska only for its scored one. */
function yesTableFor(
  airline: string | undefined,
  legs: readonly NamedLeg[]
): { table: YesTable; legs: readonly NamedLeg[] } | null {
  if (airline === AHEAD_SHARES.airline) return { table: { ...AHEAD_SHARES, bands: BANDS }, legs };
  if (airline !== ALASKA_SHARES.airline) return null;
  return {
    table: ALASKA_SHARES,
    legs: legs.filter((l) => rowIn(ALASKA_SHARES.types, l.aircraft_type)),
  };
}

/**
 * How far to trust an airline's yes for the legs it names, or null when none
 * leaves NOTE_FROM_HOURS or more from now, or from an old read of its plane.
 * Over several legs the least certain one speaks for the answer. An airline or
 * type we have no figures for gets oldReadNote's words alone.
 */
export function yesAhead(
  airline: string | undefined,
  legs: readonly NamedLeg[],
  nowSec: number,
  seenAt?: number
): AheadNote | null {
  const old = oldReadNote(legs, nowSec, seenAt);
  const own = yesTableFor(airline, legs);
  if (!own) return old;
  const { bands, types, yes } = own.table;
  const ahead = own.legs.flatMap((l) => {
    const hours = hoursAhead(l, nowSec);
    return hours >= NOTE_FROM_HOURS
      ? [{ hours, band: bandOf(hours, bands), row: rowIn(types, l.aircraft_type) }]
      : [];
  });
  if (ahead.length === 0) return old;
  const unsure = ahead.some(({ row, band }) => {
    const cell = cellOf(row?.yes, band);
    return cell !== null && ratio(cell) < SURE_FROM;
  });
  const scored = ahead.flatMap(({ row, band, hours }) => {
    const cell = row?.yes[band];
    return cell && hours <= MEASURED_TO_HOURS
      ? [{ name: row.name, words: row.yesWords, band, hours, share: ratio(cell) }]
      : [];
  });
  if (scored.length === 0 || !quotable(yes, nowSec))
    return { note: SWAP_CAVEAT_ON_DAY, brief: SWAP_CAVEAT_ON_DAY, ...old, unsure };
  const least = scored.reduce((a, b) => (b.share < a.share ? b : a));
  const share = least.words ?? probLabel(least.share).replace(">", "over ");
  const again = old ? againBy(legs, nowSec) : least.hours >= 24 ? THAT_DAY : BEFORE_LEAVING;
  const read = old?.oldRead ? readClause(old.oldRead) : null;
  return {
    ...old,
    note: `${CHANGES}${read ? `: ${read}` : ""}. When we named ${article(least.name)} ${least.name} with Starlink ${bands[least.band].words}, ${share} of those flights left with Starlink (${datesOf(yes)}). Check again ${again}.`,
    brief: `${CHANGES}: ${read ? `${read}, and ` : ""}of ${least.name.replace(" or ", " and ")} flights planned with Starlink ${bands[least.band].short}, ${share} left with it. Check again ${again}.`,
    unsure,
  };
}

/**
 * How far to trust a no for the legs it names, or null when none leaves
 * NO_NOTE_FROM_HOURS or more from now on a type whose noes turn, or may: over
 * several legs the likeliest to turn speaks for the answer. One resting on an
 * old read is dated on every type, and for every airline: only
 * AHEAD_SHARES.airline's noes have figures.
 */
export function noAhead(
  airline: string | undefined,
  legs: readonly NamedLeg[],
  nowSec: number,
  seenAt?: number
): AheadNote | null {
  const old = oldReadNote(legs, nowSec, seenAt);
  if (airline !== AHEAD_SHARES.airline) return old;
  const ahead = legs.flatMap((l) => {
    const hours = hoursAhead(l, nowSec);
    const row = rowOf(l.aircraft_type);
    if (hours < NO_NOTE_FROM_HOURS || !row || (row.no[2] !== null && !row.noWords)) return [];
    const band = bandOf(hours);
    return [{ row, band, share: row.no[Math.min(band, 2)] ?? 0 }];
  });
  if (ahead.length === 0) return old;
  const { row, band, share } = ahead.reduce((a, b) => (b.share > a.share ? b : a));
  const turn = band < 3 && quotable(AHEAD_SHARES.no, nowSec) ? row.noWords?.[band - 1] : undefined;
  const said = turn
    ? ` We estimate that ${turn}${turn.endsWith("half") ? " of the" : ""} flights assigned ${article(row.name)} ${row.name} without Starlink ${band === 1 ? BANDS[1].words : "a day or two ahead"} leave with Starlink after all (${datesOf(AHEAD_SHARES.no)}).`
    : "";
  const briefly = turn
    ? `of ${row.name} flights planned without Starlink ${BANDS[band].short}, we estimate that ${turn} leave with it after all`
    : "";
  const again = old ? againBy(legs, nowSec) : band === 1 ? BEFORE_LEAVING : THAT_DAY;
  const read = old?.oldRead ? readClause(old.oldRead) : "";
  const why = [read, briefly].filter(Boolean).join(", and ");
  return {
    ...old,
    note: `${CHANGES}${read ? `: ${read}` : ""}.${said} Check again ${again}.`,
    brief: `${CHANGES}${why ? `: ${why}` : ""}. Check again ${again}.`,
    unsure: share >= TURNS_FROM,
  };
}

/** What the methodology page says of the figures above: the days each side
 * covers, null once it is no longer quoted, the types whose noes turn, and the
 * hours ahead at which noAhead gives a figure for one. */
export const aheadFigures = (nowSec: number) => ({
  yes: quotable(AHEAD_SHARES.yes, nowSec) ? datesOf(AHEAD_SHARES.yes) : null,
  no: quotable(AHEAD_SHARES.no, nowSec) ? datesOf(AHEAD_SHARES.no) : null,
  turning: AHEAD_SHARES.types.filter((t) => t.noWords).map((t) => t.name),
  noHours: { from: BANDS[1].from, to: BANDS[3].from },
  maxAgeDays: MAX_AGE_DAYS,
});

/** The same of Alaska's one type, null once it is no longer quoted. */
export function alaskaAheadFigure(nowSec: number) {
  const { yes, bands, types, planes } = ALASKA_SHARES;
  if (!quotable(yes, nowSec)) return null;
  const [{ name, yesWords, yes: cells }] = types;
  const [near, far] = cells;
  return {
    dates: datesOf(yes),
    name,
    words: yesWords,
    from: bands[1].from,
    near,
    far,
    planes,
    maxAgeDays: MAX_AGE_DAYS,
  };
}

/**
 * The shares themselves, for weighing one plane against another. They do not
 * lapse with the quoted figures: the planner has to weigh an assigned plane by
 * something, and the last measurement is nearer than a guess. Only for
 * AHEAD_SHARES.airline's planes.
 *
 * Of flights down for a Starlink plane like this one, the share that leaves on
 * one: the type's own, else its fleet's.
 */
export function yesShare(
  type: string | null | undefined,
  hoursAhead: number,
  fleet: "mainline" | "express"
): number {
  const band = bandOf(hoursAhead);
  return ratio(cellOf(rowOf(type)?.yes, band) ?? AHEAD_SHARES.fleets[fleet][band]);
}

/** Of flights down for a plane like this one without Starlink, the share that
 * leaves with it after all; null for a type not counted. */
export const noShare = (type: string | null | undefined, hoursAhead: number): number | null =>
  cellOf(rowOf(type)?.no, bandOf(hoursAhead));

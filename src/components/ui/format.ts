/**
 * Number, date and duration formatting for every page and client bundle.
 * Dates are pinned to UTC (or to a named airport zone): a formatter without a
 * timeZone renders in whatever zone the server runs in, which belongs to
 * neither the traveller nor the data. Dependency-free, so browser bundles
 * import it too.
 */

// toLocaleString with options builds a new Intl.NumberFormat on every call
// (~20 µs each); home calls fmt hundreds of times a render.
const numberFormats = new Map<number, Intl.NumberFormat>();

/** Thousands-separated integer or decimal, the one number format pages use. */
export function fmt(n: number, maximumFractionDigits = 0): string {
  let nf = numberFormats.get(maximumFractionDigits);
  if (!nf) {
    nf = new Intl.NumberFormat("en-US", { maximumFractionDigits });
    numberFormats.set(maximumFractionDigits, nf);
  }
  return nf.format(n);
}

/** A speed: "48 Mbps", with one decimal under 10. */
export const mbps = (v: number) => `${fmt(v, v < 10 ? 1 : 0)} Mbps`;

/**
 * The one rule that turns a count into a percent, on every page, feed, JSON
 * field and tool answer: the whole number below the share, so no surface says
 * a share before it is reached. 100 only when every aircraft has it.
 * Multiplied before dividing: (29 / 100) * 100 is 28.999… in floating point.
 */
export function pctWhole(n: number, total: number): number {
  if (total <= 0 || n <= 0) return 0;
  if (n >= total) return 100;
  return Math.floor((n * 100) / total);
}

/** pctWhole as "35%" for people, with ">99%" and "<1%" at the edges where the
 * bare number would read as all or none. */
export function pct(n: number, total: number): string {
  const whole = pctWhole(n, total);
  if (whole === 99 && n * 100 > total * 99) return ">99%";
  if (whole === 0 && n > 0 && total > 0) return "<1%";
  return `${whole}%`;
}

/** pct to one decimal, "97.3%", by the same rule: the tenth below the share,
 * and "100.0%" only when every one counts. For a share whose tenths carry
 * meaning, like an accuracy figure, where whole percents would flip on noise. */
export function pctTenths(n: number, total: number): string {
  if (total <= 0 || n <= 0) return "0.0%";
  if (n >= total) return "100.0%";
  return `${(Math.floor((n * 1000) / total) / 10).toFixed(1)}%`;
}

/** pctWhole for a share that arrives as a ratio with no counts beside it (a
 * subfleet's share inside a flight answer, a rule-set band). The nudge undoes
 * the division: 29 / 100 * 100 is 28.999…, and no real share sits that close
 * under a whole number. */
export function shareWhole(p: number): number {
  if (!(p > 0)) return 0;
  if (p >= 1) return 100;
  return Math.floor(p * 100 + 1e-9);
}

/** pct() for a share given as a ratio: the same number and the same edges, so
 * a flight answered by its subfleet's share prints the fleet page's percent. */
export function shareLabel(p: number): string {
  if (p >= 1) return "100%";
  if (!(p > 0)) return "0%";
  const whole = shareWhole(p);
  if (whole >= 99 && p * 100 - 99 > 1e-9) return ">99%";
  if (whole === 0) return "<1%";
  return `${whole}%`;
}

const inWords = (label: string, exact: boolean) =>
  label.startsWith(">")
    ? `over ${label.slice(1)}`
    : label.startsWith("<")
      ? `under ${label.slice(1)}`
      : exact
        ? label
        : `about ${label}`;

/** shareLabel in words, for prose: "about 32%", "over 99%", "under 1%". */
export const sharePhrase = (p: number) => inWords(shareLabel(p), p >= 1 || !(p > 0));

/** shareLabel with the "~" flight answers lead with: "~32%". "<1%" and ">99%"
 * are bounds already and take none. */
export function approxShare(p: number): string {
  const label = shareLabel(p);
  return /^\d/.test(label) ? `~${label}` : label;
}

/** approxShare, but a plain "0%": a hedge on zero reads as a maybe on a no.
 * Rounded down like the fleet pages, so a route or flight answered by its
 * subfleet never says more than /fleet does. */
export function approxFleetPct(p: number): string {
  return p > 0 ? approxShare(p) : "0%";
}

/** A flight's own number. With history behind it (tracked > 0) it is odds, to
 * the nearest percent; with none it is the share of the aircraft that fly such
 * flights, and a share rounds down like every fleet percent on the site. */
export const flightLabel = (p: number, tracked: number | null | undefined) =>
  tracked ? probLabel(p) : shareLabel(p);

/** flightLabel in words: "about 74%". */
export const flightPhrase = (p: number, tracked: number | null | undefined) =>
  tracked ? probPhrase(p) : sharePhrase(p);

/** A 0..1 probability as a whole percent, clamped. */
export const probPct = (p: number) => Math.round(Math.max(0, Math.min(1, p)) * 100);

/** A probability as "74%", with pct()'s edges: "100%" and "0%" only when
 * certain, ">99%" and "<1%" for everything short of that. */
export function probLabel(p: number): string {
  if (p >= 1) return "100%";
  if (p <= 0) return "0%";
  const n = p * 100;
  if (n > 99) return ">99%";
  if (n < 1) return "<1%";
  return `${Math.round(n)}%`;
}

/** A printed odds label back in words: "74%" → "about 74%", "≥40%" → "at
 * least 40%", "<1%" → "under 1%". For a figure kept as it was shown. */
export function labelPhrase(label: string): string {
  if (label.startsWith("≥")) return `at least ${label.slice(1)}`;
  return inWords(label, label === "100%" || label === "0%");
}

/** probLabel with the "~" an assistant's flight answer leads with: "~74%".
 * ">99%" and "<1%" are bounds already, and "100%" and "0%" certain: none takes one. */
export function approxProb(p: number): string {
  const label = probLabel(p);
  return /^\d/.test(label) && p > 0 && p < 1 ? `~${label}` : label;
}

/** probLabel in words, for prose: "about 74%", "over 99%", "under 1%". */
export const probPhrase = (p: number) => inWords(probLabel(p), !(p > 0 && p < 1));

/** A flight number's history odds, worded and rounded one way on the page,
 * the card, the APIs and the calendar feed: "about 12% Starlink odds, weighted
 * to recent UA1932 flights (49 tracked)". Odds, not a share: the estimate is
 * recency-weighted and smoothed, so "12% of 49 had it" would be a count it
 * isn't. Lowercase, no period, so callers can lead with it. Where all `n` are
 * `planned`, still to leave with a plane assigned, none of them is recent. */
export function flightShare(p: number, fn: string, n?: number, planned = 0): string {
  const which = n && planned >= n ? "assigned" : "recent";
  return `${probPhrase(p)} Starlink odds, weighted to ${which} ${fn} flights${n ? ` (${fmt(n)} tracked)` : ""}`;
}

/** A number's odds and what they rest on (src/api/odds-rest.ts), in place of
 * flightShare where its flights aren't recent. */
export const oddsWithRest = (p: number, fn: string, rest: string): string =>
  `${capitalize(probPhrase(p))} Starlink odds for ${fn}. ${rest}`;

/** The estimate for a flight number with no history, never called an install
 * rate: the express prior sits far below express penetration on purpose. */
export function coldShare(p: number, fn: string, group?: string): string {
  return `No history for ${fn} yet; ${sharePhrase(p)} is our estimate for new ${group ? `${group} ` : ""}flight numbers`;
}

/** coldShare for the model's cold-start answer, worded by the subfleet prior
 * it came from: the one sentence the dated answer and the undated page give
 * for a number with no history. `method` is the prediction's method. Never
 * "fleet-wide install rate": the express cold prior is deliberately far below
 * express penetration, because a flight number with no history is
 * structurally a flight on unequipped regional jets. */
export function coldEstimate(p: number, method: string | undefined, fn: string): string {
  if (method === "fleet_prior_express") {
    return `${coldShare(p, fn)}, which mostly fly older regional jets.`;
  }
  return `${coldShare(p, fn, method === "fleet_prior_mainline" ? "mainline" : undefined)}.`;
}

/** A subfleet label for prose: "Mainline (737/787)" → "mainline 737/787",
 * "Hawaiian-operated (A330/A321neo)" → "Hawaiian-operated A330/A321neo". */
export const bandLabel = (label: string) =>
  label.replace(/\s*\((.*)\)$/, " $1").replace(/^(Mainline|Regional)\b/, (w) => w.toLowerCase());

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A sentence's first letter lowered so it reads mid-sentence, unless its first
 * word is a code or name that keeps its capitals: a flight number (AS11), an
 * airport (SEA), a tail (N491AS). Only a plain capitalized word, or "A", is lowered. */
export const lowerFirst = (s: string) =>
  /^[A-Z][a-z'’]*(?![\w])/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s;

export type ProbTier = "likely" | "maybe" | "unlikely";

/** The one likely / maybe / unlikely cut: 70% and 40%. */
export function probTier(p: number): ProbTier {
  const n = probPct(p);
  return n >= 70 ? "likely" : n >= 40 ? "maybe" : "unlikely";
}

/** Under this share a yes for an assigned plane is worded as a plan, not as a
 * fact (src/airlines/ahead-shares.ts). Here, so that the planner's bundle has
 * the cut without the table. */
export const SURE_FROM = 0.8;

// Built once per zone and shape: toLocale*String({timeZone}) constructs a
// formatter per call, which dominated SSR time on pages with thousands of dates.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${timeZone}|${JSON.stringify(options)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
    formatters.set(key, f);
  }
  return f;
}

type ZoneOffset = (zone: string, epochSec: number) => number | null;
let zoneOffset: ZoneOffset = () => null;

/**
 * Where a zone's offset comes from. The server hands in the operating
 * system's table (utils/zone-table.ts), which is newer than Bun's; a browser
 * has only its own, and leaves this alone.
 */
export function setZoneOffsets(source: ZoneOffset): void {
  zoneOffset = source;
}

/** The zone as a fixed offset at an instant ("-07:00"), or its name where no table was handed in. */
function zoneAt(zone: string, epochSec: number): string {
  const offset = zone === "UTC" ? null : zoneOffset(zone, epochSec);
  if (offset === null) return zone;
  const minutes = Math.abs(Math.round(offset / 60));
  const two = (n: number) => String(n).padStart(2, "0");
  return `${offset < 0 ? "-" : "+"}${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}

/** A formatter for a zone as it stands at `epochSec`. */
const zoned = (zone: string, epochSec: number, options: Intl.DateTimeFormatOptions) =>
  formatter(zoneAt(zone, epochSec), options);

const CLOCK = { hour: "numeric", minute: "2-digit" } as const;
const HALF_YEAR_SEC = 182 * 86_400;

/**
 * "8:00 AM PDT". Only Intl knows a zone's short name, and only for the offset
 * its own table gives. Where that table is behind, the name is the one it has
 * half a year away for the offset now in force: Vancouver's in January is
 * "PDT", as newer tables print it. Failing that, the offset names itself.
 */
function zonedTime(epochSec: number, zone: string): string {
  const withName = { ...CLOCK, timeZoneName: "short" } as const;
  const offset = zoneAt(zone, epochSec);
  const now = new Date(epochSec * 1000);
  for (const shift of [0, HALF_YEAR_SEC, -HALF_YEAR_SEC]) {
    const at = new Date((epochSec + shift) * 1000);
    const clock = formatter(offset, CLOCK).format(at);
    const named = formatter(zone, withName).format(at);
    if (named.startsWith(clock)) {
      return formatter(offset, CLOCK).format(now) + named.slice(clock.length);
    }
  }
  return formatter(offset, withName).format(now);
}

/** Unix seconds, an ISO timestamp, or a bare YYYY-MM-DD (read as that UTC day). */
type DateInput = number | string;

function toDate(input: DateInput): Date | null {
  const d =
    typeof input === "number"
      ? new Date(input * 1000)
      : new Date(/^\d{4}-\d{2}-\d{2}$/.test(input) ? `${input}T12:00:00Z` : input);
  return Number.isNaN(d.getTime()) ? null : d;
}

function utc(input: DateInput, options: Intl.DateTimeFormatOptions): string {
  const d = toDate(input);
  return d ? formatter("UTC", options).format(d) : String(input);
}

/** "September 20, 2026"; undefined when the input doesn't parse. */
export function longDate(input: DateInput | null | undefined): string | undefined {
  if (input === null || input === undefined || input === "") return undefined;
  const d = toDate(input);
  return d
    ? formatter("UTC", { month: "long", day: "numeric", year: "numeric" }).format(d)
    : undefined;
}

/** "September 2026" for the month a date falls in: a figure that drifts over
 * weeks, in copy read long after it was written. */
export const longMonth = (input: DateInput) => utc(input, { month: "long", year: "numeric" });

/** "Sep 21, 2026". */
export const shortDate = (input: DateInput) =>
  utc(input, { month: "short", day: "numeric", year: "numeric" });

/** "Thursday, Nov 26" for a bare date: a day named in a sentence. */
export const weekdayDate = (input: DateInput) =>
  utc(input, { weekday: "long", month: "short", day: "numeric" });

/**
 * "Sep 21"; with `nowSec`, the year is added when it isn't the current one, or
 * when the day is over half a year off: read on New Year's Eve, a bare "Jan 2"
 * is the one two days on, not the one 363 days back.
 */
export function monthDay(input: DateInput, nowSec?: number): string {
  const d = toDate(input);
  if (!d) return String(input);
  const sec = +d / 1000;
  const now = nowSec ?? sec;
  const namesYear =
    d.getUTCFullYear() !== toDate(now)?.getUTCFullYear() || Math.abs(sec - now) > HALF_YEAR_SEC;
  return formatter("UTC", {
    month: "short",
    day: "numeric",
    year: namesYear ? "numeric" : undefined,
  }).format(d);
}

/** "Saturday" for a YYYY-MM-DD calendar day. */
export function weekdayName(input: DateInput): string {
  const d = toDate(input);
  if (!d) return String(input);
  return formatter("UTC", { weekday: "long" }).format(d);
}

/** "seen on 1 day only" / "seen on 2 days only": a time short of usual, in the planner's words. */
export function seenOnDays(days: number | undefined): string {
  const n = days ?? 0;
  return `seen on ${fmt(n)} day${n === 1 ? "" : "s"} only`;
}

const SHORT_DATE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})(?:, (\d{4}))?\b/g;

/**
 * The text with each "Oct 26" or "Oct 26, 2026" held together by no-break
 * spaces, so a narrow line never ends inside a date. For text about to be
 * drawn on a page; an API's or a description's sentence keeps plain spaces.
 */
export const wholeDates = (text: string): string =>
  text.replace(
    SHORT_DATE,
    (_, month: string, day: string, year?: string) =>
      `${month}\u00a0${day}${year ? `,\u00a0${year}` : ""}`
  );

/**
 * The text cut at each short date, words and spaces unchanged, so a page can
 * hold a date on one line by wrapping it where no-break spaces would change
 * the text a reader copies or a test reads.
 */
export function dateRuns(text: string): Array<{ text: string; date: boolean }> {
  const runs: Array<{ text: string; date: boolean }> = [];
  let from = 0;
  for (const m of text.matchAll(SHORT_DATE)) {
    if (m.index > from) runs.push({ text: text.slice(from, m.index), date: false });
    runs.push({ text: m[0], date: true });
    from = m.index + m[0].length;
  }
  if (from < text.length) runs.push({ text: text.slice(from), date: false });
  return runs;
}

/** A source's date in a sentence: "September 20, 2026", or "September 2026"
 * where the source gives only the month, never a made-up day. */
export const longSourceDate = (asOf: string) =>
  /^\d{4}-\d{2}$/.test(asOf)
    ? utc(`${asOf}-01`, { month: "long", year: "numeric" })
    : (longDate(asOf) ?? asOf);

/** All we can say of a nonstop that only the government's monthly file holds
 * (`month` is YYYY-MM): the comparison, the planner and the assistant tools
 * give this one answer, so none says there is no nonstop where another names one. */
export const lastFlownNonstop = (airline: string, month: string) =>
  `${airline} flew this nonstop in ${utc(`${month}-01`, { month: "long", year: "numeric" })}. We don't know which planes it used, so we can't give its Starlink odds. Check with ${airline} whether it still flies.`;

/** All the week says of a nonstop we have on record and saw no plane on: the
 * route page, the planner, the comparison and the assistant tools give this
 * one answer, so none says it isn't flown or gives it the whole fleet's share. */
export const noStarlinkPlaneSeen = (airline: string) =>
  `We saw none of ${airline}'s Starlink planes on this route in the past week. Its planes without Starlink may still fly it: we don't see all of those.`;

/** "Sep 2026" for a YYYY-MM month key. */
export const monthYear = (month: string) => utc(`${month}-01`, { month: "short", year: "numeric" });

/** "SAT 8:35 AM MST": the homepage pill clock, at the departure airport like
 * the flight page's own time (zonedDeparture). A null zone reads UTC, named. */
export function formatPillTime(epochSec: number, zone: string | null | undefined): string {
  const tz = zone ?? "UTC";
  const d = new Date(epochSec * 1000);
  const day = zoned(tz, epochSec, { weekday: "short" }).format(d).toUpperCase();
  return `${day} ${zonedTime(epochSec, tz)}`;
}

/**
 * Wall-clock time in an airport's zone: "Sep 21", "Sun, Sep 21", "7:05 AM PDT"
 * and all of it together. Absolute, never "in 7h": pages are cached and a
 * relative time goes stale with them. A null zone renders UTC, labelled.
 */
export function zonedDeparture(
  sec: number,
  zone: string | null | undefined
): { date: string; day: string; time: string; full: string } {
  const tz = zone ?? "UTC";
  const d = new Date(sec * 1000);
  const day = zoned(tz, sec, { weekday: "short", month: "short", day: "numeric" }).format(d);
  const time = zonedTime(sec, tz);
  return {
    date: zoned(tz, sec, { month: "short", day: "numeric" }).format(d),
    day,
    time,
    // Joined here, not by Intl: ICU versions differ on "at" vs ",".
    full: `${day}, ${time}`,
  };
}

/** "Thursday, November 26, 2026" at `zone`: a departure's date in a sentence
 * that has to stay true when quoted without the page around it. */
export function zonedLongDate(sec: number, zone: string): string {
  return zoned(zone, sec, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(new Date(sec * 1000));
}

/** "Nov 26, 2026" at `zone`: the same day as zonedLongDate, for copy with a
 * length budget (a search description). */
export function zonedShortDate(sec: number, zone: string): string {
  return zoned(zone, sec, { month: "short", day: "numeric", year: "numeric" }).format(
    new Date(sec * 1000)
  );
}

/** "Dec 12" at `zone`, with the year when it isn't `nowSec`'s there: a day a
 * reader lived through, in their own clock (the since-your-last-visit line). */
export function zonedMonthDay(sec: number, zone: string, nowSec?: number): string {
  const otherYear =
    nowSec !== undefined &&
    zoned(zone, sec, { year: "numeric" }).format(new Date(sec * 1000)) !==
      zoned(zone, nowSec, { year: "numeric" }).format(new Date(nowSec * 1000));
  return zoned(zone, sec, {
    month: "short",
    day: "numeric",
    ...(otherYear ? { year: "numeric" } : {}),
  }).format(new Date(sec * 1000));
}

/** "8:15 AM" at `zone`, no zone name: for lists whose header names the zone
 * once, so a row never carries a daylight label from the wrong season. */
export function zonedClock(sec: number, zone: string | null | undefined): string {
  return zoned(zone ?? "UTC", sec, CLOCK).format(new Date(sec * 1000));
}

/** Minutes after local midnight at `zone`, for ordering by time of day. */
export function zonedMinutes(sec: number, zone: string | null | undefined): number {
  const parts = zoned(zone ?? "UTC", sec, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(sec * 1000));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** "Monday" at `zone`. */
export function zonedWeekdayName(sec: number, zone: string): string {
  return zoned(zone, sec, { weekday: "long" }).format(new Date(sec * 1000));
}

/** "Mon" at `zone`. */
export function zonedWeekday(sec: number, zone: string | null | undefined): string {
  return zoned(zone ?? "UTC", sec, { weekday: "short" }).format(new Date(sec * 1000));
}

/** YYYY-MM-DD at `zone` for an epoch: the calendar day a traveller there is on. */
export function zonedIsoDate(sec: number, zone: string): string {
  const parts = zoned(zone, sec, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(sec * 1000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** "Sep 21, 2026, 14:05 UTC": a data timestamp, never request time. */
export const utcDateTime = (input: DateInput) =>
  `${utc(input, { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })} UTC`;

/** "Sep 21, 14:05 UTC": utcDateTime without the year, for a sentence whose
 * next date carries it. */
export const utcDayTime = (input: DateInput) =>
  `${utc(input, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })} UTC`;

/** "2h 5m", "45m", "3h"; null for a missing or non-positive duration. Minutes
 * are rounded before splitting, so 2h59m30s reads "3h", never "2h 60m". */
export function formatDuration(sec: number | null | undefined): string | null {
  if (!sec || sec <= 0) return null;
  const mins = Math.round(sec / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** "under an hour ago", "47 hours ago", "5 days ago": whole hours under two
 * days, whole days after. Never "today" or "yesterday": a 24-hour block read
 * as a calendar day made a read 47 h old sound one day back, and the page
 * knows no reader's zone to count calendar days in. */
export function ageLabel(checkedAtSec: number, nowSec: number): string {
  const hours = Math.floor((nowSec - checkedAtSec) / 3600);
  if (hours < 1) return "under an hour ago";
  if (hours < 48) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

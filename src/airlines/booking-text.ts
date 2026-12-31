/**
 * A booking's text as a traveller pastes it (the airline's confirmation
 * email, a trip copied from its app, a travel agent's itinerary) read into
 * the flights it holds: each one's number, date and, where the text gives
 * them, its two airports.
 *
 * Dependency-free like flight-input.ts: /check-trip reads the text in the
 * browser, and nothing of it leaves the page but the flights found. Which
 * codes and names count, and which operating codes are sold under one
 * airline alone, come from the server as plain data (tripReadRules in
 * src/server/check-trip.ts), built from the registry flight-number.ts reads,
 * so the numbers this mints are the ones the flight pages answer.
 *
 * Confirmations put the date before the flights it heads, or after each
 * flight number, and the airports usually under the number. Neither is
 * guessed per flight: the text as a whole says which way it runs (a vote over
 * its flights), and each flight takes the date and airports on that side of
 * it, short of the next flight. A date or airports on the flight's own line
 * come first, and those on another flight's line are that flight's alone.
 *
 * No regular expression here looks behind: Safari before 16.4 can't parse
 * one, and the whole bundle would fail to load.
 */
import type { AirportReader } from "../utils/typed-route";

export interface TripCarrier {
  /** Marketing IATA code: "UA". */
  iata: string;
  /** ICAO code, as schedule feeds and some itineraries print it: "UAL". */
  icao: string;
  /** What a booking calls the airline before a number: "United Airlines", "United". */
  names: string[];
  /** This page answers its flights; another tracked airline's are only named. */
  answered: boolean;
  /** Its bookings write a slashed date month first (05/01 is May 1), as
   * American airlines do. Absent, a slashed date both ways round could be is
   * read neither way unless the text itself shows its order. */
  monthFirst?: boolean;
}

export interface TripReadRules {
  carriers: TripCarrier[];
  /** Operating code → the IATA code its numbers are sold under, for a code
   * sold under one airline alone here (on United's site SkyWest's OO, as the
   * flight check maps it; on the hub GoJet's G7, never SkyWest's). */
  operators: Record<string, string>;
  /** The airline a "Flight 1234" with no code is: the site's own. */
  home?: string;
}

export interface TripLeg {
  /** The marketing number in its permalink spelling: "UA1234". */
  flight: string;
  /** Its airline's IATA code. */
  carrier: string;
  /** YYYY-MM-DD; null where the text gives no date we can read for it. */
  date: string | null;
  /** Where `date` is null since the text's date could be either of two days,
   * both: for 05/01/2027 on an airline that may write either way, day first
   * then month first; for a date written after an overnight flight's times,
   * the night before, then that day. The page asks for each. */
  dates?: [string, string];
  /** Both or neither: a leg's airports go to the lookup only as a pair. */
  origin?: string;
  destination?: string;
}

export interface TripRead {
  /** Flights this page answers, in the text's order, at most `max`. */
  legs: TripLeg[];
  /** Flights of tracked airlines this page doesn't answer. */
  elsewhere: TripLeg[];
  /** Flights this page answers past `max`, left out. */
  over: number;
}

/** A trip has a few flights; a whole statement of them is not one trip. */
export const TRIP_MAX_LEGS = 12;

/** Longer than any confirmation's text; the rest is not read. */
export const TRIP_MAX_CHARS = 60_000;

/** How far ahead airlines sell seats (United about 337 days): a date with
 * no year is the next one inside it, else the one just gone. */
const BOOKING_WINDOW_DAYS = 340;

type Span = { start: number; end: number; line: number };
type FlightHit = Span & { carrier: string; digits: string };
/** `alt` is the day-first reading of a slashed date that reads both ways;
 * `iso` is then its month-first one. */
type DateHit = Span & { iso: string; alt?: string };
type AirportHit = Span & { codes: string[] };

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};
const MONTH =
  "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec";
const WEEKDAYS: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  weds: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};
const WEEKDAY =
  "Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tues|Tue|Weds|Wed|Thurs|Thur|Thu|Fri|Sat|Sun";

/** A date on such a line is the booking's, not a flight's. */
const NOT_TRAVEL_DATE =
  /\b(?:issued|issue date|date of issue|booked|booking date|purchased?|purchase date|ticketed|receipt|bought|expir\w*|valid (?:until|through|thru)|birth|DOB|born|cancel(?:led)? (?:by|on))\b/i;

/** Three letters an airport table holds that a booking prints as words or
 * time zones: never read as an airport. */
const NOT_AIRPORTS = new Set(
  "FOR CAN DAY ROW PER REC PNR MPL ONE THE AND ARE NOT YOU ALL BAG FEE TAX VIA NON MAX ECO PDT PST MDT MST CDT CST EDT EST HST HDT GMT UTC BST CET WET EET JST AST ADT".split(
    " "
  )
);

/** A word after a name and a number that makes the number no flight:
 * "United 2 bags", "Alaska 3 nights". */
const COUNTED_WORD =
  /^\s+(?:bags?|checked|carry|passengers?|adults?|child(?:ren)?|travell?ers?|people|persons?|guests?|seats?|miles|points|nights?|days?|weeks?|months?|years?|stops?|hours?|hrs?|minutes?|mins?|times?|members?|cards?|items?|pieces?|kg|lbs?)\b/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const byLength = (a: string, b: string) => b.length - a.length;

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineOf(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function lineText(text: string, starts: number[], line: number): string {
  return text.slice(starts[line], line + 1 < starts.length ? starts[line + 1] - 1 : text.length);
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end && b.start < a.end;

/** A number of 1-4 digits once padding is gone, never flight 0. */
function flightDigits(raw: string): string | null {
  const n = raw.replace(/^0+(?=\d)/, "");
  return n.length <= 4 && n !== "0" ? n : null;
}

/** What follows a number that makes it no flight: more of a word or a
 * number (a phone's "1-800", a date's "12/23"), a time, a percentage, a
 * weight. */
const NOT_AFTER_NUMBER = String.raw`(?![A-Za-z0-9]|[-./:,]\d|\s?(?:[AaPp]\.?[Mm]\b|%|kg\b|lbs?\b|hrs?\b|h\b|min\b|mi\b))`;

/** After a number, what makes it a sum of money, an aircraft type or the
 * start of a street address: "United 450 USD", "United 787 Dreamliner",
 * "United Airlines 233 S. Wacker Drive". A St. or Dr. that runs on into a
 * name is a place ("Lambert St. Louis"), not a street. */
const NOT_A_FLIGHT_AFTER =
  /^\s*(?:(?:USD|EUR|GBP|CAD|AUD|NZD|JPY|QAR|MXN|SEK|NOK|DKK|CHF|dollars?|euros?|pounds)\b|(?:MAX|neo|NEO|Dreamliner|ER|LR|XLR)\b|(?:N|S|E|W|NE|NW|SE|SW)\.\s+[A-Z][a-z]|(?:[A-Z][A-Za-z'.-]*\s+){1,4}(?:Street|Avenue|Ave|Boulevard|Blvd|Drive|Road|Rd|Lane|Ln|Parkway|Pkwy|Highway|Hwy|Court|Plaza|Terrace|Suite|Ste|St|Dr)\b(?!\.?\s+[A-Z][a-z]))/;

/** A label a number after it answers that isn't a flight's: the booking's
 * own code, a ticket, a loyalty account, a gate, a seat. */
const NOT_A_FLIGHT_LABEL =
  /\b(?:confirmation|record\s+locator|locator|PNR|booking\s+(?:reference|ref\.?|code|number)|reservation\s+(?:code|number)|e-?ticket|ticket|mileage\s*plus|mileage\s+plan|atmos|hawaiianmiles|privilege\s+club|frequent\s+fl[yi]er|loyalty|member(?:ship)?|account|gate|terminal|seat|row|zone|(?:boarding\s+)?group)\s*(?:number|no\.?|#|code)?\s*[:#]?\s*$/i;

/** A line that gives a way to call: a number on it followed by more digits
 * is a phone number's piece ("Call Qatar Airways 4022 6000"). */
const PHONE_LINE =
  /\b(?:call|phone|tel|telephone|fax|contact|toll[- ]free|helpline|hotline|customer\s+(?:service|care|support)|reservations\s+(?:line|desk|centre|center))\b/i;

/** Phone numbers, which a carrier's name often runs into: "United Airlines:
 * 1-800-864-8331", "+1 800 864 8331", "(800) 864-8331", "+974 4022 6000",
 * "1-800-UNITED-1". */
function findPhones(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const shapes = [
    /(^|[^\d+])((?:\+?1[ \t.-]?)?(?:\(\d{3}\)[ \t.-]?|\d{3}[ \t.-]?)\d{3}[ \t.-]\d{4})(?!\d)/g,
    /(^|[^\d])(\+[ \t]?\d{1,4}[ \t.-]?(?:\(\d{1,4}\)[ \t.-]?)?\d[\d \t.-]{5,}\d)(?!\d)/g,
    /(^|[^\d])((?:1[ \t.-])?8\d\d[.-][A-Z]{4,}(?:-\d)?)(?![A-Za-z0-9])/g,
  ];
  for (const re of shapes) {
    for (const m of text.matchAll(re)) {
      const start = after(m, m[1]);
      spans.push({ start, end: start + m[2].length });
    }
  }
  return spans;
}

/** The index a match's text proper starts at, past a leading group that only
 * stands in for a look behind it. */
const after = (m: RegExpMatchArray, lead: string) => (m.index ?? 0) + lead.length;

function findFlights(text: string, starts: number[], rules: TripReadRules): FlightHit[] {
  const hits: FlightHit[] = [];
  const phones = findPhones(text);
  /** A number read off a name or code that something around it shows is no
   * flight: a phone number, an address, a sum, a labelled code or seat. */
  const notAFlight = (start: number, end: number) => {
    if (phones.some((p) => overlaps(p, { start, end }))) return true;
    const line = lineOf(starts, start);
    if (NOT_A_FLIGHT_LABEL.test(text.slice(starts[line], start))) return true;
    const rest = text.slice(end, end + 48).split("\n")[0];
    if (NOT_A_FLIGHT_AFTER.test(rest)) return true;
    return PHONE_LINE.test(lineText(text, starts, line)) && /^[ \t]*[-.]?[ \t]*\d{2,}/.test(rest);
  };
  const add = (start: number, end: number, carrier: string, raw: string, keyed = false) => {
    const digits = flightDigits(raw);
    if (!digits) return;
    // "Flight" or "#" before the number says what it is; only a phone's
    // shape overrides that.
    if (keyed ? phones.some((p) => overlaps(p, { start, end })) : notAFlight(start, end)) return;
    const hit = { start, end, line: lineOf(starts, start), carrier, digits };
    if (!hits.some((h) => overlaps(h, hit))) hits.push(hit);
  };

  // Codes: UA1234, UA 1234, UA-1234, UA0123, UAL1234, an operator's G7 4174.
  const byCode = new Map<string, string>();
  for (const c of rules.carriers) {
    byCode.set(c.iata, c.iata);
    byCode.set(c.icao, c.iata);
  }
  for (const [code, iata] of Object.entries(rules.operators)) {
    if (!byCode.has(code)) byCode.set(code, iata);
  }
  const codes = [...byCode.keys()].sort(byLength).map(escapeRe).join("|");
  if (codes) {
    const coded = new RegExp(
      String.raw`(^|[^A-Za-z0-9])(${codes})([ \t]?[-.]?[ \t]?)(\d{1,5})${NOT_AFTER_NUMBER}`,
      "g"
    );
    for (const m of text.matchAll(coded)) {
      const start = after(m, m[1]);
      const code = m[2];
      const line = lineOf(starts, start);
      const before = text.slice(starts[line], start);
      // The operating airline's own number for a flight already read on the
      // line ("UA 8123 operated by Air Canada AC 8123") is that flight.
      if (/operated\s+by\b/i.test(before) && hits.some((h) => h.line === line)) continue;
      // "AS" is also a word: in capitals ("SAME AS 2") it follows another.
      if (
        code === "AS" &&
        m[3].trim() !== m[3] &&
        /[A-Z]{2,}\s+$/.test(before) &&
        !/\b(?:FLIGHT|FLT|NO|NUMBER)\s+$/.test(before)
      ) {
        continue;
      }
      add(start, start + m[0].length - m[1].length, byCode.get(code) as string, m[4]);
    }
  }

  // Names: "United 1234", "United Airlines flight 1234", "Alaska Airlines #123".
  const names = rules.carriers
    .flatMap((c) => c.names.map((name) => ({ name, iata: c.iata })))
    .sort((a, b) => byLength(a.name, b.name));
  if (names.length > 0) {
    const named = new RegExp(
      String.raw`\b(${names.map((n) => escapeRe(n.name).replace(/\\? /g, "\\s+")).join("|")})(?:\s+(?:Airlines?|Airways|Air\s+Lines|Express))?\s*(flight|flt\.?)?\s*(number|no\.|#)?\s*:?\s*(#)?\s*(\d{1,5})(?![A-Za-z0-9]|[-./:,]\d)`,
      "gi"
    );
    for (const m of text.matchAll(named)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (!(m[2] || m[3] || m[4])) {
        // A number a name is followed by is a flight unless a count's word
        // follows it ("United 2 bags"), or it is a year ("Alaska 2026").
        if (COUNTED_WORD.test(text.slice(end, end + 16))) continue;
        if (/^20[2-4]\d$/.test(m[5])) continue;
      }
      const said = m[1].toLowerCase().replace(/\s+/g, " ");
      const who = names.find((n) => n.name.toLowerCase() === said);
      if (who) add(start, end, who.iata, m[5], Boolean(m[2] || m[3] || m[4]));
    }
  }

  // "Flight 1234" with no code, on the airline's own site. Never "Flight 1
  // of 2" or a single digit (an email's own count of its flights), or a
  // line that already names its flight.
  if (rules.home) {
    const bare =
      /\b(?:flight|flt\.?)\s*(?:number|no\.|#)?\s*:?\s*#?\s*(\d{2,5})(?![A-Za-z0-9]|[.:,/]\d)(?!\s*(?:of|\/)\s*\d)/gi;
    for (const m of text.matchAll(bare)) {
      const start = m.index ?? 0;
      const line = lineOf(starts, start);
      if (hits.some((h) => h.line === line)) continue;
      add(start, start + m[0].length, rules.home, m[1], true);
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

const monthOf = (word: string) => MONTHS[word.toLowerCase().replace(/\.$/, "")];
const weekdayOf = (word: string | undefined) =>
  word ? (WEEKDAYS[word.toLowerCase().replace(/\.$/, "")] ?? null) : null;

const pad = (n: number) => String(n).padStart(2, "0");

function realDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null;
}

const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;
const shiftDay = (iso: string, days: number) =>
  new Date((dayNumber(iso) + days) * 86_400_000).toISOString().slice(0, 10);

/**
 * A month and day with no year, as the date of a booked flight: the next
 * such date inside the airlines' booking window (with a day's grace, for a
 * flight already a day on where it leaves), else the one just gone, which an
 * already-flown leg of the trip has. A weekday the text gives picks the year
 * it falls in, where one of them has it.
 */
export function settleYear(
  month: number,
  day: number,
  weekday: number | null,
  today: string
): string | null {
  const year = Number(today.slice(0, 4));
  let options = [year - 1, year, year + 1]
    .map((y) => realDate(y, month, day))
    .filter((d): d is string => d !== null);
  if (weekday !== null) {
    const named = options.filter((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === weekday);
    if (named.length > 0) options = named;
  }
  const now = dayNumber(today);
  const ahead = options.find(
    (d) => dayNumber(d) >= now - 1 && dayNumber(d) - now <= BOOKING_WINDOW_DAYS
  );
  if (ahead) return ahead;
  const gone = options.filter((d) => dayNumber(d) < now);
  return gone.length > 0 ? gone[gone.length - 1] : null;
}

/** The order a text writes its slashed dates in, where one of them shows it
 * (23/12 is day first, 12/23 month first); null where none does, or they
 * disagree. */
type SlashOrder = "md" | "dm" | null;

function findDates(
  text: string,
  starts: number[],
  today: string
): { dates: DateHit[]; order: SlashOrder } {
  const hits: DateHit[] = [];
  const add = (
    start: number,
    end: number,
    month: number | undefined,
    day: number,
    year: string | undefined,
    weekday: number | null,
    swapped = false
  ) => {
    if (!month) return;
    const span = { start, end };
    if (hits.some((h) => overlaps(h, span))) return;
    const on = (m: number, d: number) => {
      const y = year === undefined ? null : Number(year) + (year.length === 2 ? 2000 : 0);
      return y !== null ? realDate(y, m, d) : settleYear(m, d, weekday, today);
    };
    const iso = on(month, day);
    if (!iso) return;
    const alt = swapped && month !== day ? on(day, month) : null;
    hits.push({ start, end, line: lineOf(starts, start), iso, ...(alt ? { alt } : {}) });
  };
  const orders = new Set<"md" | "dm">();
  // A month's name all in lower case is a word ("you may 2"), not a date.
  const named = (word: string) => /[A-Z]/.test(word);

  // "Tue, Dec 23, 2025", "December 23", "Dec. 23rd".
  const monthFirst = new RegExp(
    String.raw`(?:\b(${WEEKDAY})\.?,?\s+)?\b(${MONTH})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?![\d:])(?:,?\s+(\d{4})(?!\d))?`,
    "gi"
  );
  for (const m of text.matchAll(monthFirst)) {
    if (!named(m[2])) continue;
    const start = m.index ?? 0;
    add(start, start + m[0].length, monthOf(m[2]), Number(m[3]), m[4], weekdayOf(m[1]));
  }
  // "23 Dec 2025", "Tue 23 December".
  const dayFirst = new RegExp(
    String.raw`(?:\b(${WEEKDAY})\.?,?\s+)?\b(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTH})\b\.?(?:,?\s+(\d{4})(?!\d))?`,
    "gi"
  );
  for (const m of text.matchAll(dayFirst)) {
    if (!named(m[3])) continue;
    const start = m.index ?? 0;
    const dayAt = start + m[0].indexOf(m[2], m[1] ? m[1].length : 0);
    // "12/23 Dec", "1.5 Mar": the day is the end of another number.
    if (/[\d/.:]/.test(text[dayAt - 1] ?? "")) continue;
    add(start, start + m[0].length, monthOf(m[3]), Number(m[2]), m[4], weekdayOf(m[1]));
  }
  // An itinerary's "23DEC" or "23DEC25".
  const run =
    /(^|[^A-Za-z0-9])(\d{1,2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{4}|\d{2})?(?![A-Za-z0-9])/gi;
  for (const m of text.matchAll(run)) {
    const start = after(m, m[1]);
    add(start, start + m[0].length - m[1].length, monthOf(m[3]), Number(m[2]), m[4], null);
  }
  // 2025-12-23.
  for (const m of text.matchAll(/(^|[^\d-])(\d{4})-(\d{2})-(\d{2})(?![\d-])/g)) {
    const start = after(m, m[1]);
    add(start, start + m[0].length - m[1].length, Number(m[3]), Number(m[4]), m[2], null);
  }
  // 12/23, 12/23/2025, 12/23/25. One whose first number can't be a month is
  // day first, one whose second can't be is month first; one that reads both
  // ways (05/01) keeps both, and its flight's airline or the text's other
  // dates settle it. Never an email's "Flight 1/2" or its footer's "24/7".
  for (const m of text.matchAll(/(^|[^\d/.])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d/])/g)) {
    const start = after(m, m[1]);
    if (!m[4] && m[2] === "24" && m[3] === "7") continue;
    const lead = text.slice(Math.max(0, start - 14), start);
    if (/\b(?:flight|flt|segment|leg|trip|seat|row|page|passenger|travell?er)\.?\s*$/i.test(lead))
      continue;
    let month = Number(m[2]);
    let day = Number(m[3]);
    const travel = !NOT_TRAVEL_DATE.test(lineText(text, starts, lineOf(starts, start)));
    if (month > 12 && day <= 12) {
      [month, day] = [day, month];
      if (travel) orders.add("dm");
    } else if (day > 12 && month <= 12 && travel) {
      orders.add("md");
    }
    const end = start + m[0].length - m[1].length;
    add(start, end, month <= 12 ? month : undefined, day, m[4], null, day <= 12);
  }

  return {
    dates: hits
      .filter((h) => !NOT_TRAVEL_DATE.test(lineText(text, starts, h.line)))
      .sort((a, b) => a.start - b.start),
    order: orders.size === 1 ? [...orders][0] : null,
  };
}

/** A clock time: "11:50 PM", "7:58", or an itinerary's "2350". */
const CLOCK =
  /(^|[^\d:])(?:(\d{1,2}):(\d{2})|([01]\d|2[0-3])([0-5]\d))(?:[ \t]?([AaPp])\.?[Mm]\b\.?)?(?![\d:])/g;
const ARRIVAL_WORD = /\b(?:arriv\w*|arr\.?|lands?|landing)(?![A-Za-z])/gi;
const DEPARTURE_WORD = /\b(?:depart\w*|dep\.?|leaves?|leaving)(?![A-Za-z])/gi;

/** Minutes past midnight of a CLOCK match. */
function clockMinutes(m: RegExpMatchArray): number {
  let h = Number(m[2] ?? m[4]);
  const min = Number(m[3] ?? m[5]);
  const half = m[6]?.toLowerCase();
  if (half === "p" && h < 12) h += 12;
  if (half === "a" && h === 12) h = 0;
  return h * 60 + min;
}

/** The text from `from` to `to` with the dates in it blanked, so their
 * years aren't read as times. */
function blankDates(text: string, from: number, to: number, dates: DateHit[]): string {
  let out = text.slice(from, to);
  for (const o of dates) {
    if (o.start >= from && o.end <= to) {
      const [a, b] = [o.start - from, o.end - from];
      out = `${out.slice(0, a)}${" ".repeat(b - a)}${out.slice(b)}`;
    }
  }
  return out;
}

/**
 * How many days after it leaves a flight lands, by its own line: a "+1"
 * after its times says so (`said`); a second time earlier in the day than
 * the first (11:50 PM → 7:58 AM) only hints at 1, since a flight west over
 * the date line (NRT 5:05 PM → SFO 9:50 AM) lands that same day.
 */
function daysAloft(
  text: string,
  starts: number[],
  flights: FlightHit[],
  i: number,
  dates: DateHit[]
): { days: number; said: boolean } {
  const f = flights[i];
  const next = flights[i + 1];
  const lineEnd = lineText(text, starts, f.line).length + starts[f.line];
  const rest = blankDates(text, f.end, next && next.line === f.line ? next.start : lineEnd, dates);
  const plus = rest.match(/(?:^|\s)\+([12])(?![\d\s]*\d{3})/);
  if (plus) return { days: Number(plus[1]), said: true };
  const clocks = [...rest.matchAll(CLOCK)];
  const past = clocks.length >= 2 && clockMinutes(clocks[1]) < clockMinutes(clocks[0]);
  return { days: past ? 1 : 0, said: false };
}

/** A date written on a flight's own line after both its times, or after
 * the word for arriving. */
type Tail = { flight: FlightHit; arrival: boolean; overnight: boolean };

/**
 * The dates on a flight's line that come after its times ("SFO 11:50 PM →
 * EWR 7:58 AM Thu, Dec 24") or after "arrives". Such a date may be the day
 * the flight lands or the day it leaves, written last: which, the flight's
 * other dates decide (readBookingText). `overnight` says its times run past
 * midnight, where the two days differ. A date that runs straight into the
 * next flight on the line heads that flight instead, and is no tail.
 */
function tailDates(text: string, flights: FlightHit[], dates: DateHit[]): Map<DateHit, Tail> {
  const tails = new Map<DateHit, Tail>();
  for (const d of dates) {
    const f = flights.filter((x) => x.line === d.line && x.end <= d.start).pop();
    if (!f) continue;
    const next = flights.find((x) => x.line === d.line && x.start >= d.end);
    if (next && /^[\s,·|:;–—-]*$/.test(text.slice(d.end, next.start))) continue;
    const gap = blankDates(text, f.end, d.start, dates);
    const lastAt = (re: RegExp) => Math.max(-1, ...[...gap.matchAll(re)].map((m) => m.index ?? 0));
    const [arrive, depart] = [lastAt(ARRIVAL_WORD), lastAt(DEPARTURE_WORD)];
    const clocks = [...gap.matchAll(CLOCK)];
    if (arrive > depart || (depart < 0 && clocks.length >= 2)) {
      const overnight = clocks.length >= 2 && clockMinutes(clocks[1]) < clockMinutes(clocks[0]);
      tails.set(d, { flight: f, arrival: arrive > depart, overnight });
    }
  }
  return tails;
}

/** "SFO → EWR", "SFO-EWR", "SFO to EWR", after whatever stands before it. */
const PAIR =
  /(^|[^A-Za-z0-9])([A-Z]{3})\s*(?:→|⟶|➔|➝|⇒|=>|-+>?|–|—|>|\/|\s(?:to|TO|To)\s)\s*([A-Z]{3})(?![A-Za-z0-9])/g;

/** A line that holds one pair and nothing else. */
const PAIR_LINE = new RegExp(String.raw`^\s*${PAIR.source}\s*$`);

const SEAT = String.raw`\d{1,3}[A-L](?![A-Za-z0-9])`;
/** Text that ends in the label a list of seats opens with: "Seats: ", or
 * "Seats: 24C (" where each seat comes before its flight. "Seat 24C SFO-EWR"
 * is one flight's own seat, then its route, and an empty "Seat:" at a line's
 * end is one flight's too. */
const SEATS_LABEL = new RegExp(
  String.raw`(?:\b[Ss]eat(?:[ \t]+[Aa]ssignment)?[ \t]*:?[ \t]*|\b(?:[Ss]eats|SEATS|[Ss]eat[ \t]+[Aa]ssignments)[ \t]*:?\s*(?:${SEAT}[ \t]*\(?)?)$`
);
/** A pair with its seat, or the dashes that stand for none, on either side of it. */
const SEAT_AFTER = new RegExp(String.raw`^\)?:?[ \t]*(?:-{2,}|${SEAT})`);
const SEAT_BEFORE = new RegExp(String.raw`(?:^|[^A-Za-z0-9])${SEAT}[ \t]*\(?$`);
const FARE_OR_BAGS = String.raw`(?:fare rules?|(?:checked |carry-on )?(?:bags?|baggage(?: allowance)?))`;
/** Text that ends in the label of what a receipt says of the whole trip, by
 * its ends or flight by flight: "Fare Rules: GEG-MTJ", "Checked bags GEG-DEN".
 * A line that only ends in one, "1 checked bag", is said of its own flight. */
const TRIP_LABEL = new RegExp(
  String.raw`(?:\b${FARE_OR_BAGS}[ \t]*:?[ \t]*|(?:(?:^|\n)[ \t]*${FARE_OR_BAGS}|\b${FARE_OR_BAGS}[ \t]*:)\s*)$`,
  "i"
);
/** What stands between two entries of a list that gives no seats. */
const NEXT_ENTRY = /^[ \t]*[,;/|·\n][ \t]*$/;

/**
 * The text with the airports of its lists for the whole trip blanked. United's
 * receipt ends with one seat per flight, some beside another label:
 *
 *   eTicket number: …      Seats: YVR-SFO 24C
 *   Frequent Flyer: …             SFO-YVR -----
 *
 * They follow the last flight, whose route the first of them would become. A
 * list runs from its label to the next flight; a pair in it with no seat is an
 * entry only straight after another such. "Seats" can also head a table's last
 * column: the pair under it, with a flight on its line, is that flight's route.
 * On a line of its own it is a button between two flights, and a pair under it
 * with no seat heads the next one, unless another pair follows straight on.
 * Fare rules and bags come after the last flight, and so does every pair from
 * their label on. On a line of its own that label too can be a button above
 * each flight's route, which an earlier flight's shows.
 */
function blankTripLists(text: string, flights: FlightHit[]): string {
  let out = text;
  let last: { end: number; seat: boolean } | null = null;
  /** Its entries with no seat: one for each flight, at the most. */
  let bare = 0;
  // One flight's fare rules name its own airports.
  const flown = flights.length > 1 ? (flights.at(-1)?.end ?? 0) : text.length;
  const flownText = text.slice(0, flown);
  let fareOrBags = false;
  const pairs = [...text.matchAll(PAIR)];
  for (const [i, m] of pairs.entries()) {
    const start = after(m, m[1]);
    const end = (m.index ?? 0) + m[0].length;
    if (last && flights.some((f) => f.start >= (last?.end ?? 0) && f.start < start)) {
      last = null;
      bare = 0;
    }
    const lead = text.slice(Math.max(last?.end ?? 0, start - 40), start);
    const next = pairs[i + 1];
    const seat = text.slice(end, end + 12).match(SEAT_AFTER)?.[0];
    const rowOf = flights.find((f) => f.start >= end);
    const inRow = !seat && rowOf && !text.slice(end, rowOf.start).includes("\n");
    const label = lead.match(TRIP_LABEL)?.[0].trim();
    fareOrBags ||=
      start >= flown &&
      (/\n\s*$/.test(lead)
        ? !!label && !flownText.includes(label)
        : !!label || SEATS_LABEL.test(lead));
    const entry = last
      ? seat ||
        (!last.seat && bare < flights.length && NEXT_ENTRY.test(lead)) ||
        SEAT_BEFORE.test(lead) ||
        SEATS_LABEL.test(lead)
      : !inRow &&
        SEATS_LABEL.test(lead) &&
        (!!seat ||
          !/\n\s*$/.test(lead) ||
          (!!next && NEXT_ENTRY.test(text.slice(end, after(next, next[1])))));
    if (!entry && !fareOrBags) continue;
    out = `${out.slice(0, start)}${text.slice(start, end).replace(/\S/g, " ")}${out.slice(end)}`;
    last = { end: end + (seat?.length ?? 0), seat: !!seat };
    if (!seat) bare++;
  }
  return out;
}

function findAirports(text: string, starts: number[], airport: AirportReader): AirportHit[] {
  const hits: AirportHit[] = [];
  const known = (code: string) => (NOT_AIRPORTS.has(code) ? null : airport(code));
  const add = (start: number, codes: string[]) => {
    const span = { start, end: start + 3 * codes.length };
    if (hits.some((h) => overlaps(h, span))) return;
    hits.push({ ...span, line: lineOf(starts, start), codes });
  };
  const pairAt = (start: number, o: string, d: string) => {
    const [from, to] = [known(o), known(d)];
    if (from && to && from !== to) add(start, [from, to]);
  };
  for (const m of text.matchAll(PAIR)) pairAt(after(m, m[1]), m[2], m[3]);
  // An itinerary's run-together pair, after the date or the flight it is
  // for: "UA 1234 Y 23DEC SFOEWR HK1".
  const gds =
    /(\d{1,2}[A-Z]{3}(?:\d{2})?|[A-Z0-9]{2}\s?\d{1,4}(?:\s+[A-Z])?)\s+([A-Z]{3})([A-Z]{3})(?![A-Za-z0-9])/g;
  for (const m of text.matchAll(gds)) pairAt((m.index ?? 0) + m[0].length - 6, m[2], m[3]);
  // "(SFO)", a code alone on its line, or a code beside a time: one airport.
  const single: Array<[RegExp, (m: RegExpMatchArray) => number]> = [
    [/\(([A-Z]{3})\)/g, (m) => (m.index ?? 0) + 1],
    [/^[ \t]*([A-Z]{3})[ \t]*$/gm, (m) => (m.index ?? 0) + m[0].indexOf(m[1])],
    [/(^|[^A-Za-z0-9])([A-Z]{3})(?=[ \t]+\d{1,2}:\d{2})/g, (m) => after(m, m[1])],
    [
      /\d{1,2}:\d{2}[ \t]*(?:[AaPp]\.?[Mm]\.?)?[ \t]+([A-Z]{3})(?![A-Za-z0-9])/g,
      (m) => (m.index ?? 0) + m[0].length - 3,
    ],
  ];
  for (const [re, at] of single) {
    for (const m of text.matchAll(re)) {
      const start = at(m);
      const code = known(text.slice(start, start + 3));
      if (code) add(start, [code]);
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

type Side = "before" | "after";

/** The facts each side of flight `i`, short of its neighbours, nearest first.
 * `lineBound`: a fact on another flight's line is that flight's, never this
 * one's, so it is left out. */
function around<T extends Span>(flights: FlightHit[], i: number, facts: T[], lineBound = false) {
  const f = flights[i];
  const from = i > 0 ? flights[i - 1].end : 0;
  const to = i < flights.length - 1 ? flights[i + 1].start : Number.POSITIVE_INFINITY;
  const free = (x: T) => !lineBound || x.line === f.line || !flights.some((g) => g.line === x.line);
  const before = facts.filter((x) => x.start >= from && x.end <= f.start && free(x)).reverse();
  const after = facts.filter((x) => x.start >= f.end && x.end <= to && free(x));
  const own = (xs: T[]) => xs.filter((x) => x.line === f.line);
  return { f, before, after, own };
}

/**
 * Which side of its flight a kind of fact sits on, by the text's flights: a
 * flight with one only after it votes after, one only before it votes
 * before. Facts off the flight's own line vote first; where they don't
 * decide, the flights' own lines do ("Dec 23 UA1234 … Dec 30 UA567" pasted
 * as one line). Null on a tie, where each flight takes the nearer.
 */
function sideOf<T extends Span>(flights: FlightHit[], facts: T[], lineBound = false): Side | null {
  const vote = (counts: (x: T, f: FlightHit) => boolean): Side | null => {
    let before = 0;
    let afterVotes = 0;
    flights.forEach((_, i) => {
      const near = around(flights, i, facts, lineBound);
      const b = near.before.some((x) => counts(x, near.f));
      const a = near.after.some((x) => counts(x, near.f));
      if (a && !b) afterVotes++;
      if (b && !a) before++;
    });
    return afterVotes > before ? "after" : before > afterVotes ? "before" : null;
  };
  return vote((x, f) => x.line !== f.line) ?? vote((x, f) => x.line === f.line);
}

/** The facts on flight `i`'s own line, the side the text runs first. */
function ownLine<T extends Span>(near: ReturnType<typeof around<T>>, side: Side | null): T[] {
  const [first, then] = side === "before" ? [near.before, near.after] : [near.after, near.before];
  return [...near.own(first), ...near.own(then)];
}

/** Flight `i`'s date: one on its own line, then the nearest on the side the
 * text runs, then (first flight, or a tie) the nearer either side. */
function dateFor(
  flights: FlightHit[],
  i: number,
  dates: DateHit[],
  side: Side | null
): DateHit | null {
  const near = around(flights, i, dates, true);
  const { f, before, after: next } = near;
  const own = ownLine(near, side);
  if (own.length > 0) return own[0];
  const ahead = side === "before" ? before : side === "after" ? next : [];
  if (ahead.length > 0) return ahead[0];
  if (side !== null && i > 0) return null;
  if (before.length === 0) return next[0] ?? null;
  if (next.length === 0) return before[0];
  return f.start - before[0].end <= next[0].start - f.end ? before[0] : next[0];
}

/** A date as `carrier`'s flight's: a slashed one that reads both ways goes
 * the way the text's other slashed dates go, else the way the airline writes
 * them, else neither, with both readings kept, day first (the airline isn't
 * American) then month first. */
function settleDate(
  hit: DateHit | null,
  carrier: TripCarrier | undefined,
  order: SlashOrder
): Pick<TripLeg, "date" | "dates"> {
  if (!hit) return { date: null };
  if (!hit.alt) return { date: hit.iso };
  const way = order ?? (carrier?.monthFirst ? "md" : null);
  if (way === "md") return { date: hit.iso };
  if (way === "dm") return { date: hit.alt };
  return { date: null, dates: [hit.alt, hit.iso] };
}

/** A flight's two airports from what lies on one side of it: a pair as
 * written, else the first two codes after it, or the last two before it. */
function routeOf(hits: AirportHit[], side: Side): [string, string] | null {
  const pair = hits.find((h) => h.codes.length === 2);
  if (pair) return [pair.codes[0], pair.codes[1]];
  // `hits` run nearest first; a route reads in the text's order.
  const codes = (side === "before" ? [...hits].reverse() : hits).flatMap((h) => h.codes);
  const distinct = codes.filter((c, k) => codes.indexOf(c) === k);
  const two = side === "before" ? distinct.slice(-2) : distinct.slice(0, 2);
  return two.length === 2 ? [two[0], two[1]] : null;
}

/**
 * The last flight's route where only `blankTripLists` hid it: "Bags" or "Fare
 * rules" can be a button above a flight's route, as well as a list's label.
 * `hits` are the text's airports with nothing blanked. It is the first route
 * after the last flight, where each `earlier` flight's stands after its number,
 * and it goes on from where the flight before it landed, on no route flown
 * already. It is on the flight's own line or alone on one: a list has its label
 * or a price there, or runs on underneath.
 */
function routeUnderLabel(
  text: string,
  flights: FlightHit[],
  hits: AirportHit[],
  earlier: TripLeg[]
): [string, string] | null {
  const last = flights[earlier.length];
  const k = hits.findIndex((h) => h.start >= last.end);
  const [own, next] = [hits[k], hits[k + 1]];
  if (own?.codes.length !== 2 || hits[0].start < flights[0].start) return null;
  const [from, to] = own.codes;
  if (earlier.some((l) => !l.origin || (l.origin === from && l.destination === to))) return null;
  if (earlier.at(-1)?.destination !== from) return null;
  const lines = text.split("\n");
  const alone = (h: AirportHit) => PAIR_LINE.test(lines[h.line]);
  if (own.line !== last.line && !alone(own)) return null;
  if (next?.line === own.line + 1 && alone(next)) return null;
  return [from, to];
}

/**
 * The flights in `raw`, read by `rules`. `today` is the reader's own
 * calendar day (YYYY-MM-DD), which settles a date written without its year;
 * `airport` says which codes are airports.
 */
export function readBookingText(
  raw: string,
  rules: TripReadRules,
  today: string,
  airport: AirportReader,
  max = TRIP_MAX_LEGS
): TripRead {
  const text = raw.slice(0, TRIP_MAX_CHARS).normalize("NFKC").replace(/\r\n?/g, "\n");
  const starts = lineStarts(text);
  const flights = findFlights(text, starts, rules);
  const found = findDates(text, starts, today);
  const onFlights = found.dates.filter((d) => !flights.some((f) => overlaps(f, d)));
  const tails = tailDates(text, flights, onFlights);
  const dates = onFlights.filter((d) => !tails.has(d));
  const airportsIn = (t: string) =>
    findAirports(t, starts, airport).filter(
      (a) => !flights.some((f) => overlaps(f, a)) && !dates.some((d) => overlaps(d, a))
    );
  const airports = airportsIn(blankTripLists(text, flights));
  // A date on another flight's line still says which side the text writes
  // dates on, and one that heads two flights is carried to the second; an
  // airport is never carried, so another flight's line's airports say
  // nothing of this one's.
  const dateSide = sideOf(flights, dates);
  const routeSide: Side = sideOf(flights, airports, true) ?? "after";

  const carriers = new Map(rules.carriers.map((c) => [c.iata, c]));
  const all: TripLeg[] = [];
  // What a flight with no date of its own takes from the one before: the
  // date that headed it, the day that one landed, or, where the text can't
  // say which day that was, both.
  let carried: DateHit | Pick<TripLeg, "date" | "dates"> | null = null;
  flights.forEach((f, i) => {
    const carrier = carriers.get(f.carrier);
    const own = dateFor(flights, i, dates, dateSide);
    const tail = [...tails].find(([, t]) => t.flight === f)?.[0];
    const leaves = own ? settleDate(own, carrier, found.order) : null;
    const last = tail ? settleDate(tail, carrier, found.order).date : null;
    let when: Pick<TripLeg, "date" | "dates">;
    let landed: Pick<TripLeg, "date" | "dates"> | null = null;
    if (tail && last) {
      const t = tails.get(tail) as Tail;
      const left = leaves?.date ?? null;
      const days = left ? dayNumber(last) - dayNumber(left) : null;
      // East across the date line it lands the day before: Guam on Jan 1,
      // Honolulu on Dec 31. Only a date between the flight's number and its
      // landing date says so; one above or below may be a hotel's, or the
      // next flight's.
      const eastward = days === -1 && own && own.start >= f.end && own.start < tail.start;
      if (left && (days === 1 || days === 2 || eastward)) {
        // Its own date, or the one heading it, is the day it leaves; the
        // later one after its times is the day it lands.
        when = { date: left };
        // After a day gone back, the next flight may leave on either date:
        // with none of its own, it is checked on both.
        landed = eastward ? { date: null, dates: [last, left] } : { date: last };
      } else if (t.arrival) {
        when = leaves ?? { date: null };
        landed = { date: last };
      } else if (!leaves && t.overnight) {
        // Written last on an overnight flight, it may be either day: the
        // night it leaves, or the morning it lands; and the flight after it
        // leaves that day or the next.
        when = { date: null, dates: [shiftDay(last, -1), last] };
        landed = { date: null, dates: [last, shiftDay(last, 1)] };
      } else {
        when = { date: last };
      }
    } else if (leaves) {
      when = leaves;
    } else if (i > 0 && carried) {
      // A date that heads two flights heads the second too; after an
      // overnight flight, the next one leaves the day it landed.
      when = "iso" in carried ? settleDate(carried, carrier, found.order) : carried;
    } else {
      when = { date: null };
    }
    // A flight with no landing date written lands the day its "+1" says,
    // and one after it with no date of its own leaves that day. Where only
    // its clocks hint at the next day, that one is checked on both days.
    if (when.date && !landed) {
      const aloft = daysAloft(text, starts, flights, i, onFlights);
      if (aloft.days > 0) {
        const next = shiftDay(when.date, aloft.days);
        landed = aloft.said ? { date: next } : { date: null, dates: [when.date, next] };
      }
    }
    carried = landed ?? own ?? (when.date ? { date: when.date } : carried);
    const near = around(flights, i, airports, true);
    const other: Side = routeSide === "after" ? "before" : "after";
    const route =
      routeOf(near.own(near[routeSide]), routeSide) ??
      routeOf(near.own(near[other]), other) ??
      routeOf(near[routeSide], routeSide) ??
      (i > 0 && i === flights.length - 1
        ? routeUnderLabel(text, flights, airportsIn(text), all)
        : null);
    all.push({
      flight: `${f.carrier}${f.digits}`,
      carrier: f.carrier,
      ...when,
      ...(route ? { origin: route[0], destination: route[1] } : {}),
    });
  });

  // The same flight twice (an email that lists the trip, then each flight)
  // is one leg, with the airports either copy gives.
  const legs: TripLeg[] = [];
  for (const leg of all) {
    const same = legs.find(
      (l) =>
        l.flight === leg.flight &&
        l.date === leg.date &&
        String(l.dates ?? "") === String(leg.dates ?? "")
    );
    if (!same) legs.push(leg);
    else if (!same.origin && leg.origin) {
      same.origin = leg.origin;
      same.destination = leg.destination;
    }
  }
  const answered = new Set(rules.carriers.filter((c) => c.answered).map((c) => c.iata));
  const ours = legs.filter((l) => answered.has(l.carrier));
  return {
    legs: ours.slice(0, max),
    elsewhere: legs.filter((l) => !answered.has(l.carrier)),
    over: Math.max(0, ours.length - max),
  };
}

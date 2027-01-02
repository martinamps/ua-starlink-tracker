import { type AheadNote, yesAhead } from "../airlines/ahead-shares";
/**
 * Browser behavior for every FlightSearchForm (see its header for the modes).
 * Permalink forms normalize the typed number with the router's own rules and
 * navigate; check-any forms ask /api/check-any-flight and print the verdict.
 */
import {
  type FlightInputRules,
  canonicalFlightFor,
  canonicalFlightInput,
  designatorFlight,
  isFlightOf,
  permalinkSegment,
  stripFlightNumberZeros,
} from "../airlines/flight-input";
import { isPartnerNumber } from "../airlines/partner-numbers";
import { sisterLinkAttr } from "../airlines/sister-links";
import {
  type WireUnseenRoute,
  oddsIfRight,
  unseenRouteLead,
  unseenRouteOf,
  unseenRouteRest,
} from "../components/check-flight/unseen";
import { longDate, probLabel, shareLabel, shortDate, wholeDates } from "../components/ui/format";
import {
  type AirportReader,
  nDigitFlightSegment,
  readAirportCode,
  readRoutePair,
  readShipNumber,
  readTailShape,
  withFlownAirports,
} from "../utils/typed-route";
import { dayChipFor, localDay, wireDayChips, wireTypedYear } from "./day-chips";
import { esc } from "./esc";
import {
  type CheckFlightBody,
  UNCONFIRMED_ADVICE,
  type WireDayLeg,
  notConfirmed,
} from "./flight-answer";
import { setAddress } from "./set-address";
import { shareControlHtml } from "./share";
import { inTime } from "./timed-fetch";

type Plausible = (
  event: string,
  options: { props: Record<string, string>; callback?: () => void }
) => void;

/**
 * Counts a flight check in Plausible as "Check", with the form's id and the
 * day chip its date is ("none" when undated). Called for a flight number sent
 * to be answered, never for a route, an airport, a tail or a ship number. A
 * form that leaves the page passes `then`, run once the event is sent, or
 * after 250 ms at most, so a slow or blocked script never holds the answer
 * back.
 */
function countCheck(form: HTMLFormElement, date: HTMLInputElement | null, then?: () => void) {
  const plausible = (window as unknown as { plausible?: Plausible }).plausible;
  const props = { form: form.id, day: dayChipFor(date?.value ?? "") ?? "none" };
  if (!then) {
    plausible?.("Check", { props });
    return;
  }
  if (!plausible) return then();
  let gone = false;
  const go = () => {
    if (gone) return;
    gone = true;
    then();
  };
  plausible("Check", { props, callback: go });
  setTimeout(go, 250);
}

export function permalinkFor(rules: FlightInputRules, raw: string, date: string): string {
  // A route typed with its codes apart ("ord to lax", "KORD KLAX") keeps them
  // apart, which the router reads as a route (typedAirportPair); squeezed
  // together it could not. Tails and airports go as typed, read there too.
  // So does a flight coded N and a digit ("N8 123"), which squeezed would
  // read as a tail. An unparseable entry still goes to the router, which
  // explains itself.
  const pair = readRoutePair(raw, false);
  const fn =
    canonicalFlightFor(rules, raw) ??
    (pair
      ? `${pair.origin}-${pair.destination}`
      : (nDigitFlightSegment(raw) ?? canonicalFlightInput(raw)));
  return `/check-flight/${permalinkSegment(fn)}${date ? `/${encodeURIComponent(date)}` : ""}`;
}

/** The dated fact /api/check-any-flight adds for an airline it doesn't answer
 * by flight (UntrackedAirlineInfo, the part the page prints). */
interface AirlineInfo {
  lead: string;
  dated: string;
  fact: string;
  caveat: string;
  airline: string;
  source: { label: string; url: string };
  /** Set once a date the fact names is over (untracked-airline.ts). */
  date_passed?: string;
  page: string;
  how_to_check?: { text: string; source: { label: string; url: string } };
}

/** The server's leads that a label already says (statement-rule.ts): for a
 * route or type its airline's statement covers, and where the answer turns on
 * the aircraft. The sentence printed after the label drops them. */
const SAID_BY_LABEL = ["Likely yes. ", "It depends on the aircraft. "];

const STATEMENT_LABELS: Record<string, [string, string]> = {
  likely: ["Likely yes", "text-accent"],
  needs_route: ["Route needed", "text-muted"],
  not_covered: ["No answer for this route", "text-muted"],
  needs_type: ["Depends on the aircraft", "text-muted"],
  unclear_type: ["No answer for this aircraft type", "text-muted"],
  other_type: ["No answer for this aircraft type", "text-muted"],
  outside_dates: ["No answer for this date", "text-muted"],
};

/** Of a flight that is a partner airline's by its number or route: no other
 * route or type would bring an answer. */
const PARTNER_LABEL: [string, string] = ["Partner airline's flight", "text-muted"];

const statementLabel = (s: CheckAnyBody["airline_statement"]): [string, string] | undefined =>
  s?.partner ? PARTNER_LABEL : s && STATEMENT_LABELS[s.answer];

export interface CheckAnyBody {
  error?: string;
  airline_info?: AirlineInfo;
  /** An airline answered from its own dated statement, by route. */
  airline_statement?: {
    answer: string;
    source: { label: string; url: string };
    /** "aircraft_type" when the statement is about one type, "fleet" when
     * it is about the whole fleet; absent for a statement about routes. */
    by?: string;
    /** The flight is a partner airline's, which the statement doesn't cover. */
    partner?: boolean;
    /** The newer aircraft a whole-fleet statement leaves out, and the source
     * of what the airline said of it. */
    exception?: { source: { label: string; url: string } };
  };
  hasStarlink?: boolean | null;
  probability?: number;
  /** Beside a type's share, for a number we have no recent record of: the day
   * we last saw it, null for never. */
  last_seen?: string | null;
  confidence?: string;
  /** The airline's own dated count, where that decided the answer. */
  airline_count?: unknown;
  basis?: unknown;
  airline?: string;
  reason?: string;
  message?: string;
  /** Whose planes the odds are about, on a number partners may fly too. */
  partner_note?: string;
  flights?: unknown;
  /** As CheckFlightBody's. */
  schedule_read_at?: number;
  /** What the count of the plane rests on, where the sheet's listing alone. */
  listing?: { note: string };
  /** Every leg of the date, on a yes or no that isn't for all of them. */
  legs?: WireDayLeg[];
  /** As CheckFlightBody's. */
  leg?: WireUnseenRoute;
  /** The planes it names that the sheet lists and our checks don't confirm. */
  not_confirmed?: CheckFlightBody["not_confirmed"];
}

/**
 * One line for a check-any answer. A firm yes or no leads; a probability with
 * a basis is a floor ("≥40%"), without one an estimate ("40%"). Community
 * answers state only a firm yes: everything else is the server's own sentence.
 */
// Inside a <p>, so the page's rule for a link in a sentence underlines it at rest.
const sourceLink = (source: { label: string; url: string }) =>
  `<a href="${esc(source.url)}" rel="noopener" class="text-accent hover:underline">${esc(source.label)}</a>`;

/** What is known about an airline with no per-flight answer: never a verdict,
 * so it sits under the refusal in body text, not in a verdict colour. */
export function airlineInfoHtml(info: AirlineInfo): string {
  const how = info.how_to_check
    ? `<p class="mt-2 text-secondary">To check for yourself: ${esc(info.how_to_check.text)} (${sourceLink(info.how_to_check.source)})</p>`
    : "";
  return [
    `<span class="mt-2 block text-primary">${esc(info.lead)}.</span>`,
    `<p class="text-secondary">${esc(info.dated)}: ${esc(info.fact)} (${sourceLink(info.source)})</p>`,
    info.date_passed ? `<p class="mt-1 text-secondary">${esc(info.date_passed)}</p>` : "",
    `<span class="mt-2 block text-muted">${esc(info.caveat)}</span>`,
    how,
    `<a href="${esc(info.page)}"${sisterLinkAttr(info.page)} class="mt-1 block py-2 text-accent hover:underline">${esc(info.airline)} and Starlink: every dated fact →</a>`,
  ].join("");
}

/** A number with no flight history behind it is a share of aircraft, and
 * rounds down as the sentence beside it does: a subfleet's share ("type"), or
 * the estimate for a flight number never seen, which this body marks only in
 * its sentence. */
const fleetFigure = (d: CheckAnyBody) =>
  d.confidence === "type" || /No history for \S+ yet/.test(d.reason ?? "");

type Rewrite = (match: string, ...groups: string[]) => string;

/**
 * The API's sentences in a traveller's words, for this page only: the API
 * keeps its own, which the goldens pin byte for byte. Each rule names one
 * sentence the server writes (tests/hub-plain-words.test.ts holds it to the
 * server's text), and a date left in machine form is written out. The label
 * and the airline's name lead the sentence, so the rules don't repeat them.
 */
const PLAIN_WORDS: Array<[RegExp, Rewrite]> = [
  [
    /No per-flight prediction model exists for .+? — Starlink status is determined by aircraft type, not flight-number history\./,
    () => "We can't answer by flight number: it depends on the aircraft type.",
  ],
  [
    /Starlink on .+? is determined by aircraft type — /,
    () => "Which aircraft type flies it decides. ",
  ],
  [/: Starlink \(rollout complete\)/g, () => ": all have Starlink"],
  [/: mid-installation/g, () => ": being fitted now"],
  [
    /No aircraft schedule is on file for this flight on (\d{4}-\d{2}-\d{2}) yet; aircraft are assigned about two days before departure/,
    (_, date) =>
      `We don't know yet which plane flies it on ${longDate(date) ?? date}: we see the plane about two days before departure`,
  ],
  [/\b\d{4}-\d{2}-\d{2}\b/g, (date) => shortDate(date)],
];

export function plainWords(sentence: string): string {
  return PLAIN_WORDS.reduce((text, [rule, to]) => text.replace(rule, to), sentence);
}

/** The API's sentence with the words for a plane that is listed and not
 * confirmed in place of its bare no, as the airline's own pages say it. */
function unconfirmedWords(d: CheckAnyBody, sentence: string): string {
  let text = sentence;
  for (const [tail, note] of notConfirmed(d)) {
    const no = new RegExp(`${tail} \\(.*?\\) — verified .*? WiFi, not Starlink\\.`);
    text = text.replace(no, () => `${note} ${UNCONFIRMED_ADVICE}`);
  }
  return text;
}

const andList = (names: string[]) =>
  names.length <= 1
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** The API's "Airline not tracked. Tracked: UA, HA…" in words: which airline,
 * when the API names it, and the tracked ones by name, not by code. */
function plainError(d: CheckAnyBody, tracked: string[]): string {
  const error = d.error ?? "";
  if (!error.startsWith("Airline not tracked.") || tracked.length === 0) return error;
  const ours = `We check flights on ${andList(tracked)}.`;
  return d.airline_info
    ? `We don't check ${d.airline_info.airline} flights. ${ours}`
    : `That isn't a flight of an airline we check. ${ours}`;
}

/** The airlines whose nonstops the hub lists for two airports. */
export const HUB_ROUTE_NAMES = ["United", "Hawaiian", "Alaska"];

/** For a seat sold under a partner's number (AC3900 is a United plane): which
 * partner numbers those are is published nowhere, but the booking says it. */
const partnerTicketHtml = () =>
  `<span class="mt-2 block text-primary">If your booking says “operated by” ${HUB_ROUTE_NAMES.slice(0, -1).join(", ")} or ${HUB_ROUTE_NAMES.at(-1)}, type that flight's two airport codes instead, like IAH-FRA.</span>`;

export function checkAnyHtml(
  d: CheckAnyBody,
  community: boolean,
  tracked: string[] = [],
  flightShaped = false,
  date = ""
): string {
  if (d.error) {
    const said = plainError(d, tracked);
    return `<span class="text-warn">${esc(said)}</span>${flightShaped && said !== d.error ? partnerTicketHtml() : ""}${d.airline_info ? airlineInfoHtml(d.airline_info) : ""}`;
  }
  const sentence = esc(plainWords(unconfirmedWords(d, d.reason || d.message || "")));
  if (community) {
    const { label, cls } = verdictLabel(d);
    return `${d.hasStarlink === true ? `<span class="${cls}">${esc(label)} (listed, not confirmed)</span> · ` : ""}${sentence}`;
  }
  const stated = statementLabel(d.airline_statement);
  if (d.airline_statement && stated) {
    const reason = d.reason ?? "";
    const lead = SAID_BY_LABEL.find((l) => reason.startsWith(l)) ?? "";
    const rest = reason.slice(lead.length);
    const { source, exception } = d.airline_statement;
    const links = [source, ...(exception ? [exception.source] : [])].map(sourceLink).join("; ");
    return `<span class="${stated[1]}">${stated[0]}</span> · ${esc(d.airline || "")} · ${esc(plainWords(rest))} (${links})`;
  }
  const { label, cls } = verdictLabel(d);
  const gone = unseenRouteOf(d.leg);
  if (gone) {
    const daysOut = (Date.parse(date) - Date.parse(localDay(0))) / 86_400_000;
    const ifRight = oddsIfRight(daysOut, d.probability);
    const lead = unseenRouteLead("this flight number", gone, Math.floor(Date.now() / 1000));
    return `<span class="${cls}">${esc(label)}</span> · ${esc(d.airline || "")} · ${esc(`${lead}. ${unseenRouteRest(gone, ifRight)}`)}`;
  }
  const ahead = hubYesAhead(d);
  return `<span class="${cls}">${esc(label)}</span> · ${esc(d.airline || "")} · ${sentence}${ahead ? `${sentence.endsWith(".") ? "" : "."} ${wholeDates(esc(ahead.brief))}` : ""}${d.partner_note ? ` ${esc(d.partner_note)}` : ""}`;
}

/** The colours a check-any label takes; "Your flights" keeps one by name. */
export const LEAD_CLASSES = ["text-success", "text-warn", "text-muted", "text-accent"] as const;
export type LeadClass = (typeof LEAD_CLASSES)[number];

export interface AnswerLead {
  label: string;
  cls: LeadClass;
  /** The figure the label prints ("≥40%", "32%"), for a forecast. */
  odds?: string;
}

/** The airlines with figures of their own (hasAheadShares), as the API names them. */
const AHEAD_CODES: Record<string, string> = { "United Airlines": "UA", "Alaska Airlines": "AS" };

/** How far to trust a yes given hours ahead, for the airlines measured, or from
 * a schedule read long ago, for any. */
function hubYesAhead(d: CheckAnyBody): AheadNote | null {
  if (d.hasStarlink !== true || !Array.isArray(d.flights)) return null;
  const flights = d.flights.map((f) => ({ ...f, last_updated: d.schedule_read_at }));
  return yesAhead(AHEAD_CODES[d.airline ?? ""], flights, Math.floor(Date.now() / 1000));
}

function verdictLabel(d: CheckAnyBody): AnswerLead {
  const p = typeof d.probability === "number" ? d.probability : null;
  if (typeof d.hasStarlink === "boolean") {
    // An answer for some of the date's legs names them: the label stands alone
    // in "Your flights", where a traveller on another leg reads it too. A yes
    // for some takes the colour the flight page gives it, not a yes's green.
    const notes = notConfirmed(d);
    const isOpen = (l: WireDayLeg) => !!l.tail_number && notes.has(l.tail_number);
    const alike = (d.legs ?? []).filter((l) => l.hasStarlink === d.hasStarlink);
    // Not confirmed, where none of the legs it says no for is a plain no.
    const unconfirmed = !d.hasStarlink && notes.size > 0 && alike.every(isOpen);
    const on = alike
      .filter((l) => unconfirmed || !isOpen(l))
      .map((l) => `${l.origin} → ${l.destination}`);
    if (unconfirmed) {
      return {
        label: `Not confirmed${on.length > 0 ? ` on ${on.join(" or ")}` : ""}`,
        cls: "text-warn",
      };
    }
    // A plane the community sheet lists and our checks never verified. Only
    // United's answers tell the two apart: elsewhere "likely" is a type's rule.
    const probably = d.airline === "United Airlines" && d.confidence === "likely";
    // Alaska's or Hawaiian's plane is on our list alone: their types with
    // Starlink on every plane answer "type".
    const likely =
      (d.airline === "Alaska Airlines" || d.airline === "Hawaiian Airlines") &&
      d.confidence === "likely";
    const yes = probably
      ? "Probably Starlink"
      : hubYesAhead(d)?.unsure
        ? "Starlink planned"
        : likely
          ? "Likely Starlink"
          : "Starlink";
    return d.hasStarlink
      ? on.length > 0
        ? { label: `${yes} on ${on.join(" and ")}`, cls: "text-warn" }
        : { label: yes, cls: probably || likely ? "text-accent" : "text-success" }
      : {
          label: on.length > 0 ? `No Starlink on ${on.join(" or ")}` : "No Starlink",
          cls: "text-muted",
        };
  }
  if (d.last_seen !== undefined || d.leg?.not_seen_since) {
    return { label: "Not sure yet", cls: "text-muted" };
  }
  // Every plane that can fly the number has it, whichever one is assigned.
  if (p !== null && p >= 1 && d.confidence === "type" && !d.airline_count) {
    return { label: "Starlink", cls: "text-success" };
  }
  if (p !== null && d.basis && p === 0) return { label: "Unlikely", cls: "text-muted" };
  if (p !== null) {
    const odds = d.basis
      ? `≥${Math.floor(p * 100)}%`
      : fleetFigure(d)
        ? shareLabel(p)
        : probLabel(p);
    return { label: `${odds} Starlink`, cls: "text-accent", odds };
  }
  return d.confidence === "type"
    ? { label: "Depends on aircraft", cls: "text-muted" }
    : { label: "Unknown", cls: "text-muted" };
}

/**
 * A check-any answer's label alone, as checkAnyHtml leads with it: an
 * airline's dated statement, or the verdict. For a surface with room for one
 * line ("Your flights" on the hub); null for an error or a community answer.
 */
export function checkAnyLead(d: CheckAnyBody, community: boolean): AnswerLead | null {
  if (d.error || community) return null;
  const stated = statementLabel(d.airline_statement);
  if (d.airline_statement && stated) {
    return { label: stated[0], cls: stated[1] === "text-accent" ? "text-accent" : "text-muted" };
  }
  return verdictLabel(d);
}

export type CheckPages = Record<string, { url: string; site: string }>;

/**
 * The hub answers from stored schedules alone; the airline's own page names
 * the aircraft and re-checks close to departure, so a hub answer hands off to it.
 */
export function checkPageHref(d: CheckAnyBody, pages: CheckPages, raw: string, date: string) {
  const page = d.airline ? pages[d.airline] : undefined;
  const fn = canonicalFlightInput(raw);
  if (!page || d.error || !/^[A-Z0-9]+$/.test(fn)) return null;
  return {
    fn,
    site: page.site,
    href: `${page.url}/${encodeURIComponent(fn)}/${encodeURIComponent(date)}`,
  };
}

export function checkPageLink(
  d: CheckAnyBody,
  pages: CheckPages,
  raw: string,
  date: string
): string {
  const page = checkPageHref(d, pages, raw, date);
  if (!page) return "";
  const back = `/?${new URLSearchParams({ flight_number: page.fn, date })}`;
  return `<a href="${esc(page.href)}"${sisterLinkAttr(page.href)} data-hand-off="${esc(back)}" class="mt-1 block py-2 text-accent hover:underline">See ${esc(page.fn)} on ${esc(page.site)} →</a>`;
}

const FLIGHT_ZERO = /^(?:[A-Z0-9]{2}|[A-Z]{3,})0+$/;

/** The fields of a hub check that an answer's address carries besides the
 * number and date: the leg and the aircraft type an airline's statement asked
 * for. */
export const HUB_ANSWER_QUERY = ["origin", "destination", "aircraft_type"] as const;

/**
 * The hub answer's own address: /check-flight/{number}/{date}, with the leg
 * or aircraft type it was asked for as query. The server serves the same
 * answer there (a flight of an airline with its own site goes on to that
 * site's page). Null for a number that can't be one segment of it, or no
 * real date. `callsigns` (ICAO code → IATA, the form's data-callsigns) reads
 * a callsign as the server's address does (QTR1 is QR1, SWA123 is WN123), so
 * the bar names the spelling the server would move it to.
 */
export function hubAnswerPath(
  raw: string,
  asked: URLSearchParams,
  callsigns: Record<string, string> = {}
): string | null {
  const fn = stripFlightNumberZeros(designatorFlight(raw, callsigns));
  const date = asked.get("date") ?? "";
  if (!/^[A-Z0-9]{3,8}$/.test(fn) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  // Flight 0 (QR0, LX000): no airline flies it, and the server 404s its
  // address (isFlightZero), though the API answers it.
  if (FLIGHT_ZERO.test(fn)) return null;
  const query = new URLSearchParams();
  for (const key of HUB_ANSWER_QUERY) {
    const v = asked.get(key)?.trim();
    if (v) query.set(key, v);
  }
  return `/check-flight/${fn}/${date}${query.size ? `?${query}` : ""}`;
}

/**
 * The share control for a hub answer: the airline site's page for the same
 * flight and date where there is one (the page the hand-off link above
 * opens), else the hub answer's own address, when the caller has one and the
 * day isn't over (by the viewer's calendar, a day of slack). An error gets no
 * control.
 */
export function checkPageShare(
  d: CheckAnyBody,
  pages: CheckPages,
  raw: string,
  date: string,
  ownAddress?: string | null
): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || d.error) return "";
  const page = checkPageHref(d, pages, raw, date);
  if (page) return shareControlHtml(page.href);
  const over = date < localDay(-1);
  return ownAddress && !over && !(d.airline && pages[d.airline])
    ? shareControlHtml(ownAddress)
    : "";
}

/** What a check-any box knows besides the answer, to print it. */
export interface CheckAnyPrint {
  community: boolean;
  tracked: string[];
  notes: Record<string, string>;
  pages: CheckPages;
  /** The example a malformed entry is shown ("UA1736"). */
  example: string;
}

/**
 * Everything printed under the form for an answer the API gave: the verdict,
 * a malformed entry's example or a retired code's note, the hand-off to the
 * airline's own page and the share control. The browser prints it after a
 * search and the server on the answer's own address, so the two say the
 * same words.
 */
export function checkAnyAnswerHtml(
  d: CheckAnyBody,
  print: CheckAnyPrint,
  typed: string,
  date: string,
  ownAddress?: string | null
): string {
  const malformed = shapeHint(typed, print.example);
  return (
    checkAnyHtml(d, print.community, print.tracked, malformed === "", date) +
    (d.error ? malformed : numberNoteHtml(print.notes, typed)) +
    checkPageLink(d, print.pages, typed, date) +
    (print.community ? "" : checkPageShare(d, print.pages, typed, date, ownAddress))
  );
}

/** A hub answer the address bar may name: one the server serves at
 * hubAnswerPath, which is any answer but a refusal that says nothing of the
 * airline asked about. */
export function answerHasAddress(d: CheckAnyBody, status: number): boolean {
  return status === 200 && (!d.error || d.airline_info !== undefined);
}

/** A note for a typed number whose airline code no longer sells flights (an
 * old Hawaiian HA number), keyed by that code. */
export function numberNoteHtml(notes: Record<string, string>, raw: string): string {
  const code = canonicalFlightInput(raw).match(/^([A-Z][A-Z0-9]|\d[A-Z])\d/)?.[1];
  const note = code ? notes[code] : undefined;
  return note ? `<span class="mt-2 block text-warn">${esc(note)}</span>` : "";
}

/** The airline code a typed flight number opens with, or "". */
export function carrierCode(raw: string): string {
  return canonicalFlightInput(raw).match(/^([A-Z][A-Z0-9]|\d[A-Z])/)?.[1] ?? "";
}

/** Whether an entry is an airline's code and a number (UA544, SKW5212, 5J123).
 * Any other text gets "not an airline we check", which is no flight check, and
 * so does a number too long to be a flight's (UA12345). */
const isFlightNumber = (raw: string) =>
  /^(?:[A-Z][A-Z0-9]|\d[A-Z]|[A-Z]{3})0*\d{1,4}$/.test(canonicalFlightInput(raw));

/** An error on an entry that isn't code-plus-number shaped ("hello", "1736")
 * gets a worked example; a well-formed number of an untracked airline does not. */
export function shapeHint(raw: string, example: string): string {
  if (!example || /^[A-Z][A-Z0-9]{1,2}\d{1,4}$/.test(canonicalFlightInput(raw))) return "";
  return `<span class="block text-muted">Type the airline code and number together, like ${esc(example)}.</span>`;
}

/**
 * What a check-any box (the hub's) does with text that is no flight: the
 * flight API can only answer "not an airline we check" for it. A route of two
 * airports we know goes to the page's route comparer when it has one, else to
 * the hub's /fleet search, which reads routes and tails and sends each to its
 * page; a tail goes there too. An airport we know, alone, is told what the box
 * takes. `airport` says which codes are airports (airportReaderFrom): three
 * letters that are none (MAX, KLM) and four that are no ICAO code (PATH) are
 * left to the API, as words are. Null for anything else: the API answers.
 */
export type NotAFlight =
  | { kind: "compare"; origin: string; destination: string }
  | { kind: "go"; href: string }
  | { kind: "say"; html: string };

const fleetSearch = (q: string, date = "") =>
  `/fleet?${new URLSearchParams({ q, ...(date ? { date } : {}) })}`;

export function readNotAFlight(
  raw: string,
  hasComparer: boolean,
  airport: AirportReader,
  example = "UA1736",
  date = ""
): NotAFlight | null {
  const pair = readRoutePair(raw, false);
  if (pair) {
    const origin = airport(pair.origin);
    const destination = airport(pair.destination);
    if (!origin || !destination || origin === destination) return null;
    return hasComparer
      ? { kind: "compare", origin, destination }
      : { kind: "go", href: fleetSearch(`${origin}-${destination}`, date) };
  }
  const tail = readTailShape(raw);
  if (tail) return { kind: "go", href: fleetSearch(tail) };
  const code = readAirportCode(raw);
  if (!code || !airport(code)) return null;
  const route = hasComparer ? "; to compare airlines on a route, use the route box below" : "";
  return {
    kind: "say",
    html: `<span class="text-warn">“${esc(code)}” looks like an airport code, not a flight.</span><span class="block text-muted">To check a flight, type its number with the airline code, like ${esc(example)}${route}.</span>`,
  };
}

/** What a check-any box knows of numbers its flight API doesn't answer
 * (FlightSearchForm's data attributes): each regional airline code with the
 * airlines it flies for, by name, and the airlines whose planes carry ship
 * numbers. */
export interface OtherNumbers {
  regional: Record<string, string[]>;
  ships: string[];
  pages: CheckPages;
}

/**
 * A number the flight API answers "not an airline we check" for, which an
 * airline site reads: a regional airline's own number for one airline's
 * flight (GoJet's G7 4174 is United's) and a ship number (#3237, "ship
 * 3237"). Each goes to that airline's check page, which answers it as its
 * own box does (the flight, or the plane). A regional code flown for several
 * airlines (SkyWest's) can't say which sold the seat, so the box asks for
 * the booking's number. Null for anything else.
 */
export function readOtherNumber(raw: string, date: string, known: OtherNumbers): NotAFlight | null {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? `/${date}` : "";
  const ship = readShipNumber(raw);
  if (ship) {
    const pages = known.ships.flatMap((name) => (known.pages[name] ? [known.pages[name]] : []));
    return pages.length === 1
      ? { kind: "go", href: `${pages[0].url}/${encodeURIComponent(`#${ship}`)}` }
      : null;
  }
  const fn = canonicalFlightInput(raw.normalize("NFKC"));
  const code = fn.match(/^([A-Z0-9]{2,3}?)\d{1,4}$/)?.[1];
  const flyFor = code && Object.hasOwn(known.regional, code) ? known.regional[code] : [];
  if (flyFor.length === 1) {
    const page = known.pages[flyFor[0]];
    return page ? { kind: "go", href: `${page.url}/${encodeURIComponent(fn)}${day}` } : null;
  }
  if (flyFor.length === 0) return null;
  return {
    kind: "say",
    html: `<span class="text-warn">“${esc(fn)}” is a regional airline's own number, and it flies for ${esc(andList(flyFor))}.</span><span class="block text-muted">Type the number on your booking, with the code of the airline that sold it.</span>`,
  };
}

const readJson = <T>(text: string | undefined, fallback: T): T => {
  try {
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
};

/** A check-any form's answer, as it was asked: for a page that keeps the
 * visitor's checks. `status` is the HTTP status the body came with: a refusal
 * and a failure carry an `error` too. */
export type OnChecked = (
  form: HTMLFormElement,
  asked: URLSearchParams,
  answer: CheckAnyBody,
  status: number
) => void;

function wireCheckAny(form: HTMLFormElement, hand: AirportReader, onChecked?: OnChecked): void {
  const out = document.getElementById(`${form.id}-result`);
  if (!out) return;
  const airport = withFlownAirports(
    hand,
    (form.dataset.flownAirports ?? "").split(" ").filter(Boolean)
  );
  const community = form.dataset.answer === "community";
  const addressed = form.dataset.answerAddress !== undefined;
  // Each search's number: an answer that comes back after a later search was
  // sent (the route box submits outside the form's own button) is dropped,
  // so neither the result nor the address bar goes back to it.
  let searches = 0;
  // The bar names what the box shows: an answer's own address, which the
  // server serves with the same words, or else the form's own plain address,
  // so it never keeps naming an earlier answer.
  const showAddress = (path: string | null) => {
    if (!addressed || community) return;
    setAddress(path ?? "/");
  };
  // The hub's address of a flight another site of ours answers moves on to
  // that site, so Back from there would only go forward again. The bar takes
  // the form's own address first, holding the number and the day.
  out.addEventListener("click", (e) => {
    const link = (e.target as Element | null)?.closest?.("a[data-hand-off]");
    if (link instanceof HTMLElement) showAddress(link.dataset.handOff ?? null);
  });
  let pages: CheckPages = {};
  try {
    pages = JSON.parse(form.dataset.checkPages ?? "{}");
  } catch {
    // No hand-off links; the answer itself still prints.
  }
  let notes: Record<string, string> = {};
  try {
    notes = JSON.parse(form.dataset.numberNotes ?? "{}");
  } catch {
    // No notes; the answer itself still prints.
  }
  let tracked: string[] = [];
  try {
    tracked = JSON.parse(form.dataset.trackedAirlines ?? "[]");
  } catch {
    // The API's own words print instead.
  }
  // Without them, such a number gets the API's "not an airline we check".
  const others: OtherNumbers = {
    regional: readJson(form.dataset.regionalCodes, {}),
    ships: readJson(form.dataset.shipAirlines, []),
    pages,
  };
  const callsigns: Record<string, string> = readJson(form.dataset.callsigns, {});
  const number = form.querySelector('input[name="flight_number"]') as HTMLInputElement | null;
  const button = form.querySelector('button[type="submit"]') as HTMLButtonElement | null;
  // The route fields, and the aircraft-type field, belong to the airline that
  // asked for them: another airline's number must not be scoped by airports,
  // or answered for a type, typed for the last one.
  const askBlock = (suffix: string) => {
    const block = document.getElementById(`${form.id}-${suffix}`);
    const inputs = Array.from(block?.querySelectorAll("input") ?? []);
    return {
      heldFor: () => block?.dataset.routeFor ?? "",
      show: (code: string | null) => {
        if (!block) return;
        block.classList.toggle("hidden", code === null);
        block.dataset.routeFor = code ?? "";
        for (const input of inputs) {
          input.disabled = code === null;
          if (code === null) input.value = "";
        }
      },
    };
  };
  const route = askBlock("route");
  const type = askBlock("type");
  // The type field's example is the asking airline's own type where the page
  // holds one (SAS's A320neo), else the one it was served with.
  let typeExamples: Record<string, string> = {};
  try {
    typeExamples = JSON.parse(form.dataset.typeExamples ?? "{}");
  } catch {
    // The served example stays.
  }
  const typeInput = document.getElementById(`${form.id}-aircraft-type`) as HTMLInputElement | null;
  const servedTypeExample = typeInput?.placeholder ?? "";
  // A form showing its example beside the field (numberCue) names it; else the
  // placeholder lists real examples ("UA1736, AS118…") and the first is the hint.
  const example =
    number?.dataset.example ?? number?.placeholder.split(",")[0].replace(/…$/, "").trim() ?? "";
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    // A search still out when this one is sent no longer holds the box.
    const search = ++searches;
    out.removeAttribute("aria-busy");
    if (button) button.disabled = false;
    for (const block of [route, type]) {
      if (block.heldFor() !== carrierCode(designatorFlight(number?.value ?? "", callsigns))) {
        block.show(null);
      }
    }
    const params = new URLSearchParams();
    new FormData(form).forEach((v, k) => {
      if (v) params.set(k, String(v));
    });
    const typed = params.get("flight_number") ?? "";
    const date = form.querySelector<HTMLInputElement>('input[name="date"]');
    // Submitting from the keyboard leaves it open over the answer on a phone.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    out.classList.remove("hidden");
    const comparer = document.getElementById("hub-compare-route") as HTMLFormElement | null;
    const other = readOtherNumber(typed, params.get("date") ?? "", others);
    const elsewhere =
      other ??
      readNotAFlight(typed, !!comparer, airport, example || undefined, params.get("date") ?? "");
    if (elsewhere?.kind === "go") {
      out.textContent = "Looking it up…";
      const leave = () => window.location.assign(elsewhere.href);
      // A regional airline's flight goes to the page that answers it; a ship
      // number, a tail or a route is no flight check.
      if (elsewhere === other && !readShipNumber(typed)) countCheck(form, date, leave);
      else leave();
      return;
    }
    if (elsewhere?.kind === "say") {
      out.innerHTML = elsewhere.html;
      // The server says a regional number's words at its address too
      // (hubFlightAnswerPage); an airport typed alone has none.
      showAddress(elsewhere === other ? hubAnswerPath(typed, params, callsigns) : null);
      return;
    }
    if (elsewhere?.kind === "compare" && comparer) {
      const { origin, destination } = elsewhere;
      out.textContent = `That's a route: comparing airlines on ${origin} → ${destination} below.`;
      showAddress(null);
      for (const [name, code] of [
        ["origin", origin],
        ["destination", destination],
      ]) {
        const field = comparer.elements.namedItem(name);
        if (field instanceof HTMLInputElement) field.value = code;
      }
      comparer.dataset.day = params.get("date") ?? "";
      comparer.requestSubmit();
      comparer.scrollIntoView({ block: "start" });
      return;
    }
    if (isFlightNumber(typed)) countCheck(form, date);
    out.textContent = "Checking…";
    out.setAttribute("aria-busy", "true");
    if (button) button.disabled = true;
    inTime(async (signal) => {
      const r = await fetch(`/api/check-any-flight?${params}`, { signal });
      return [(await r.json()) as CheckAnyBody, r.status] as const;
    })
      .then(([d, status]) => {
        if (search !== searches) return;
        // A route rule's key carries no `by`; a whole-fleet rule asks for
        // neither airports nor a type.
        const by = d.airline_statement?.by;
        // SAS909 typed opens SK's box, as SK909 does.
        const code = d.airline_statement ? carrierCode(designatorFlight(typed, callsigns)) : null;
        // Airports bring a partner's number no answer.
        const partners = isPartnerNumber(designatorFlight(typed, callsigns));
        route.show(by === undefined && !partners ? code : null);
        type.show(by === "aircraft_type" ? code : null);
        if (typeInput && by === "aircraft_type" && code) {
          typeInput.placeholder = typeExamples[code] ?? servedTypeExample;
        }
        const path = hubAnswerPath(typed, params, callsigns);
        out.innerHTML = checkAnyAnswerHtml(
          d,
          { community, tracked, notes, pages, example },
          typed,
          params.get("date") ?? "",
          path ? new URL(path, window.location.origin).href : null
        );
        // The answer's own address in the bar, to bookmark or copy: only on a
        // form that stands for its page (the home page's, the answer's own).
        showAddress(answerHasAddress(d, status) ? path : null);
        onChecked?.(form, params, d, status);
      })
      .catch(() => {
        if (search === searches) {
          out.textContent = "Couldn't get an answer. Check your connection and try again.";
          showAddress(null);
        }
      })
      .finally(() => {
        if (search !== searches) return;
        out.removeAttribute("aria-busy");
        if (button) button.disabled = false;
        out.scrollIntoView({ block: "nearest" });
      });
  });
}

/** `airport`, for a check-any box: which codes are airports (the hub's
 * bundle carries them; with none, no code reads as one). */
export function wireFlightSearchForms(
  onChecked?: OnChecked,
  airport: AirportReader = () => null
): void {
  for (const el of Array.from(document.querySelectorAll("form[data-flight-search]"))) {
    const form = el as HTMLFormElement;
    // Wired once even when a page loads the script twice.
    if (form.dataset.wired !== undefined) continue;
    form.dataset.wired = "";
    const number = form.querySelector('input[name="flight_number"]') as HTMLInputElement | null;
    const date = form.querySelector('input[name="date"]') as HTMLInputElement | null;
    if (!number) continue;
    if (date && !date.value && form.dataset.prefillDate !== undefined) date.value = localDay();
    if (date) wireDayChips(form, date);
    if (date) wireTypedYear(form, date);
    const mode = form.dataset.flightSearch;
    if (mode === "check-any") {
      wireCheckAny(form, airport, onChecked);
      continue;
    }
    if (mode !== "permalink") continue;
    let rules: FlightInputRules;
    try {
      rules = JSON.parse(form.dataset.rules ?? "");
    } catch {
      continue;
    }
    // The answer last counted, and whether that count is still being sent:
    // pressing twice while the answer loads is one check.
    let counted = "";
    let sending = false;
    form.addEventListener("submit", (e: Event) => {
      e.preventDefault();
      if (sending) return;
      const raw = number.value.trim();
      if (!raw) {
        number.focus();
        return;
      }
      const href = permalinkFor(rules, raw, date?.value ?? "");
      const leave = () => {
        window.location.href = href;
      };
      // The box takes routes, airports and tails too: only one of this
      // airline's flight numbers is a flight check.
      if (href !== counted && isFlightOf(rules, raw)) {
        counted = href;
        sending = true;
        countCheck(form, date, () => {
          sending = false;
          leave();
        });
      } else leave();
    });
  }
}

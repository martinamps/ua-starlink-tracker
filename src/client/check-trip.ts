/**
 * /check-trip in the browser. The pasted text is read here
 * (readBookingText) and goes nowhere: not to the server, not into the
 * address, not into storage. Each flight found is asked for the way the site
 * already asks for one flight, one at a time: an airline site the way its
 * homepage's "Your flights" does (the flight page's own sentence, from the
 * database alone), the hub with its flight box's answer, asked at an address
 * of its own (TRIP_CHECK) so a booking's rows stay out of the single flight
 * check's counts. A flight's row links to its own page, which has the whole
 * answer.
 */
import {
  TRIP_MAX_LEGS,
  type TripLeg,
  type TripRead,
  type TripReadRules,
  readBookingText,
} from "../airlines/booking-text";
import { sisterLinkAttr } from "../airlines/sister-links";
import { monthDay } from "../components/ui/format";
import type { AirportReader } from "../utils/typed-route";
import { localDay } from "./day-chips";
import { esc } from "./esc";
import type { CheckPages } from "./flight-search";
import {
  FAILED,
  FAILED_OPEN,
  airlineAnswerHtml,
  answerPath,
  askAirlineSite,
  askHub,
  hubAnswerHtml,
  hubRowLink,
  hubWords,
} from "./recent-checks";
import { tripSteps } from "./view-count";

/** What the server puts on the page (CheckTripPage). */
export interface CheckTripConfig {
  rules: TripReadRules;
  /** The hub: answers come from its flight box's call and link to each airline's site. */
  hub: boolean;
  /** This site's airline, as the page names it ("United"); absent on the hub. */
  airline?: string;
  /** Each airline the reader knows, by IATA code: its name as the flight
   * check's answers spell it, and as a page names it. */
  airlines: Record<string, { name: string; short: string }>;
  /** Airline name → its site's check page, as the hub's flight box holds them. */
  pages: CheckPages;
  /** An airline site: the hub's /check-trip, which checks the other airlines. */
  elsewhere?: string;
  /** An example flight number in this site's spelling, for the hint. */
  example: string;
}

const ROW = "border-t border-subtle first:border-t-0";
const ID_LINE = "block font-mono text-xs text-muted";
const ANSWER = "mt-1 block min-h-10 text-sm leading-5 text-secondary";
const ROW_LINK =
  "group block rounded py-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50";

/** The hub's row address, apart from /api/check-any-flight's counts
 * (TRIP_CHECK_PATH, src/server/check-trip.ts). */
export const TRIP_CHECK = ["", "static", "trip", "check"].join("/");

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "Jan 5 or May 1": the two days a leg's date could be, in the reader's order. */
const eitherDay = (dates: [string, string], nowSec: number) =>
  `${monthDay(dates[0], nowSec)} or ${monthDay(dates[1], nowSec)}`;

/** "UA1234 · Dec 23 · SFO → EWR", each part escaped. */
export function legLine(leg: TripLeg, nowSec: number): string {
  return [
    leg.flight,
    leg.date
      ? monthDay(leg.date, nowSec)
      : leg.dates
        ? eitherDay(leg.dates, nowSec)
        : "no date found",
    ...(leg.origin && leg.destination ? [`${leg.origin} → ${leg.destination}`] : []),
  ]
    .map(esc)
    .join(" · ");
}

const asCheck = (leg: TripLeg & { date: string }) => ({
  f: leg.flight,
  d: leg.date,
  ...(leg.origin && leg.destination ? { o: leg.origin, a: leg.destination } : {}),
});

/** The airline's own check page for a hub leg, by its code. */
function airlinePage(config: CheckTripConfig, leg: TripLeg) {
  const name = config.airlines[leg.carrier]?.name;
  return name ? config.pages[name] : undefined;
}

/**
 * A leg's row before its answer is in. On an airline site the row is a link
 * to the flight's page; on the hub the answer brings its own link to the
 * airline's site. A leg with no date is asked nothing: its row says so and
 * links to the flight's page, which asks for one. A leg whose date reads two
 * ways (05/01, or a date written after an overnight flight's times) says
 * so and is asked for each day, each answer under its day: the traveller
 * knows which they fly.
 */
export function legRowHtml(
  leg: TripLeg,
  i: number,
  config: CheckTripConfig,
  nowSec: number
): string {
  const id = `<span class="${ID_LINE}">${legLine(leg, nowSec)}</span>`;
  if (!leg.date) {
    const page = config.hub ? airlinePage(config, leg) : { url: "/check-flight", site: "" };
    const href = page ? `${page.url}/${encodeURIComponent(leg.flight)}` : null;
    if (leg.dates) {
      const days = leg.dates.map((d) => {
        const day = `<span class="${ID_LINE}">If ${esc(monthDay(d, nowSec))}:</span> <span data-trip-day="${d}" class="${ANSWER}">Checking…</span>`;
        if (config.hub) return `<span class="mt-2 block">${day}</span>`;
        const path = answerPath(asCheck({ ...leg, date: d }));
        return `<a href="${esc(path)}" rel="nofollow" class="${ROW_LINK}">${day}</a>`;
      });
      return `<li data-trip-row="${i}" class="${ROW} py-3">${id} <span class="${ANSWER}">Your text's date for this flight could be ${esc(eitherDay(leg.dates, nowSec))}. Here is each:</span>${days.join("")}</li>`;
    }
    const link = href
      ? ` <a href="${esc(href)}"${sisterLinkAttr(href)} rel="nofollow" class="mt-1 block py-2 text-accent hover:underline">Check ${esc(leg.flight)} with a date →</a>`
      : "";
    return `<li data-trip-row="${i}" class="${ROW} py-3">${id} <span class="${ANSWER}">We couldn't read this flight's date in your text.</span>${link}</li>`;
  }
  const waiting = `<span data-trip-answer class="${ANSWER}">Checking…</span>`;
  if (config.hub) return `<li data-trip-row="${i}" class="${ROW} py-3">${id} ${waiting}</li>`;
  const href = answerPath(asCheck({ ...leg, date: leg.date }));
  return `<li data-trip-row="${i}" class="${ROW}"><a href="${esc(href)}" rel="nofollow" class="${ROW_LINK}">${id} ${waiting}</a></li>`;
}

/** The flights of other airlines, named, and where they are checked. */
function elsewhereHtml(read: TripRead, config: CheckTripConfig, nowSec: number): string {
  if (read.elsewhere.length === 0) return "";
  const legs = read.elsewhere.map((l) => {
    const short = config.airlines[l.carrier]?.short;
    return `${legLine(l, nowSec)}${short ? ` (${esc(short)})` : ""}`;
  });
  const where = config.elsewhere
    ? ` <a href="${esc(config.elsewhere)}"${sisterLinkAttr(config.elsewhere)} class="text-accent hover:underline">The all-airlines tracker checks them →</a>`
    : "";
  return `<p class="mt-3 text-sm text-secondary">Not checked here, since this site checks ${esc(config.airline ?? "")} flights: ${legs.join("; ")}.${where}</p>`;
}

/** What the reader found, before any answer: a line saying so, then a row
 * for each flight; or, where it found none, what it reads. */
export function tripResultHtml(read: TripRead, config: CheckTripConfig, nowSec: number): string {
  const whose = config.airline ? `${config.airline} ` : "";
  if (read.legs.length === 0) {
    const single = config.hub ? "/#check" : "/check-flight";
    return [
      `<p class="text-warn">We found no ${esc(whose)}flight in that text.</p>`,
      `<p class="mt-1 text-sm text-secondary">Paste the part of your confirmation that lists each flight: its number, like ${esc(config.example)}, and its date, like Dec 23. Or <a href="${single}" class="text-accent hover:underline">check one flight at a time</a>.</p>`,
      elsewhereHtml(read, config, nowSec),
    ].join("");
  }
  const over =
    read.over > 0 ? `; it checks the first ${TRIP_MAX_LEGS} and leaves ${read.over} out` : "";
  const found = `Found ${plural(read.legs.length, `${whose}flight`, `${whose}flights`)} in your text${over}.`;
  const rows = read.legs.map((leg, i) => legRowHtml(leg, i, config, nowSec)).join(" ");
  return `<p class="text-sm text-primary">${esc(found)}</p> <ul class="mt-2">${rows}</ul>${elsewhereHtml(read, config, nowSec)}`;
}

/** The count of a check, for the page's analytics: how many flights it
 * found, never which. */
export const legsBucket = (n: number) => (n >= 6 ? "6+" : String(n));

type Plausible = (event: string, options: { props: Record<string, string> }) => void;

/**
 * Wire the page's form. `airport` says which codes are airports (the
 * bundle's table); `today` is the visitor's own calendar day.
 */
export function wireCheckTrip(airport: AirportReader): void {
  const form = document.getElementById("trip-check") as HTMLFormElement | null;
  const box = document.getElementById("trip-text") as HTMLTextAreaElement | null;
  const out = document.getElementById("trip-result");
  const raw = document.getElementById("check-trip-config")?.textContent;
  if (!form || !box || !out || !raw) return;
  let config: CheckTripConfig;
  try {
    config = JSON.parse(raw) as CheckTripConfig;
  } catch {
    return;
  }
  const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  // A second check stops the first one's lookups where they are.
  let run = 0;
  // Each step counted once a page view (check_trip.step); a check with an
  // empty box is no check and counts nothing.
  const step = tripSteps();

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = box.value;
    if (!text.trim()) {
      box.focus();
      return;
    }
    const mine = ++run;
    const nowSec = Math.floor(Date.now() / 1000);
    const read = readBookingText(text, config.rules, localDay(), airport);
    out.classList.remove("hidden");
    out.innerHTML = tripResultHtml(read, config, nowSec);
    step("shown");
    // Another airline's flight, named and left out on an airline site, is
    // still a flight the reader found.
    if (read.legs.length + read.elsewhere.length > 0) step("read");
    const plausible = (window as unknown as { plausible?: Plausible }).plausible;
    plausible?.("Trip check", { props: { legs: legsBucket(read.legs.length) } });
    // Submitting from the keyboard leaves it open over the answers on a phone.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    out.scrollIntoView({ block: "start", behavior: "smooth" });
    if (button) button.disabled = true;
    const answered = () => step("answered");
    void answerAll(read.legs, config, out, () => mine === run, answered).finally(() => {
      if (mine === run && button) button.disabled = false;
    });
  });
}

/** Each dated leg's answer, one request at a time, into its row; a leg whose
 * date reads two ways gets one for each day. `answered` runs for each row
 * drawn with an answer, not a failure. */
async function answerAll(
  legs: TripLeg[],
  config: CheckTripConfig,
  out: HTMLElement,
  current: () => boolean,
  answered: () => void
): Promise<void> {
  out.setAttribute("aria-busy", "true");
  try {
    for (const [i, leg] of legs.entries()) {
      if (!current()) return;
      const asks = leg.date
        ? [{ date: leg.date, at: "[data-trip-answer]" }]
        : leg.dates
          ? leg.dates.map((date) => ({ date, at: `[data-trip-day="${date}"]` }))
          : [];
      for (const { date, at } of asks) {
        if (!current()) return;
        const slot = out.querySelector(`[data-trip-row="${i}"] ${at}`);
        if (!slot) continue;
        const row = await answerHtml({ ...leg, date }, config).catch(() => ({
          html: esc(config.hub ? FAILED : FAILED_OPEN),
          answer: false,
        }));
        if (!current()) continue;
        slot.innerHTML = row.html;
        if (row.answer) answered();
      }
    }
  } finally {
    if (current()) out.removeAttribute("aria-busy");
  }
}

/** A row's HTML, and whether it is an answer rather than a failure. */
async function answerHtml(
  leg: TripLeg & { date: string },
  config: CheckTripConfig
): Promise<{ html: string; answer: boolean }> {
  const check = asCheck(leg);
  if (!config.hub) {
    const answer = await askAirlineSite(check);
    return answer
      ? { html: airlineAnswerHtml(answer, null), answer: true }
      : { html: esc(FAILED_OPEN), answer: false };
  }
  const body = await askHub(check, TRIP_CHECK);
  const words = body ? hubWords(body) : null;
  const page = airlinePage(config, leg);
  if (!body || !words?.h) {
    const link = page ? hubRowLink(config.airlines[leg.carrier]?.name, config.pages, check) : "";
    return { html: `${esc(FAILED)}${link}`, answer: false };
  }
  return {
    html: hubAnswerHtml(
      { h: words.h, c: words.c },
      null,
      hubRowLink(words.k ?? config.airlines[leg.carrier]?.name, config.pages, check)
    ),
    answer: true,
  };
}

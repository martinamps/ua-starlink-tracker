import { wholeDates } from "../../components/ui/format";
import type { ExtensionLineAction, RouteLineMiss } from "../../observability/view-words";
import { unassignedNoteIn } from "../../outlook/unassigned-odds";
import { wireDayWords } from "../day-words";
/**
 * /check-flight: the shared search form, plus a live re-check of a dated
 * permalink whose server-rendered answer was only a prediction. The server
 * answers from the database alone; /api/check-flight may also find the tail
 * from a live schedule lookup close to departure, which can firm the answer up.
 */
import {
  type AnswerContext,
  CALENDAR_OFFER_ID,
  CHANGE_NOTE,
  answerShown,
  foundLeg,
  renderFlightAnswer,
} from "../flight-answer";
import { wireFlightNotice } from "../flight-notice";
import { wireFlightSearchForms } from "../flight-search";
import { wireFlownReports } from "../flown-report";
import { legRowHtml, usualLegOdds } from "../leg-odds";
import { fetchRecheck, lookupDidNotAnswer, sentAnswerStands } from "../live-recheck";
import {
  type NextFlightAsk,
  chanceWord,
  nextFlightAnswer,
  nextFlightUrl,
  stillNext,
} from "../next-flight";
import { onReady } from "../ready";
import { type Shown, browserStore, rememberCheck } from "../recent-checks";
import { wireShareControls } from "../share";
import {
  type AnswerKind,
  answerKind,
  arrivedAnswerView,
  arrivedFresh,
  arrivedUndatedView,
  countExtensionLine,
  countRouteLine,
  onceLookedAt,
} from "../view-count";

interface CheckFlightConfig extends Omit<AnswerContext, "zoneFor" | "nowSec"> {
  refresh: boolean;
  /** Other flights of the date, beside the one answered, whose planes we don't
   * know: looked up as their own pages would. Never beside `refresh`. */
  lookUpLegs?: Array<{ origin: string; destination: string }>;
  /** Zone → concatenated 3-letter IATA codes. */
  zones: Record<string, string>;
  /** What the served answer said, for the homepage's "Your flights"; absent
   * for an answer not worth coming back to (an error, a date already over). */
  seen?: Shown;
  /** The served answer as the view count's word (src/client/view-count.ts). */
  kind?: AnswerKind;
  /** Why the served no or odds answer drew no route line, sent with its view. */
  miss?: RouteLineMiss;
}

/** The calendar offer's fold: one row on a phone, drawn open from sm up. */
const calendarFold = () =>
  document.getElementById(CALENDAR_OFFER_ID)?.querySelector<HTMLDetailsElement>("details") ?? null;

/**
 * Opens the fold where it should read open: on a wider screen, whose
 * stylesheet already shows it (this makes its state say so too, and shows it
 * in a browser that can't style ::details-content), on arrival from a link to
 * the offer, and after a re-check if the visitor had opened it.
 */
function settleCalendarFold(wasOpen = false): void {
  const fold = calendarFold();
  if (!fold) return;
  const wide = window.matchMedia?.("(min-width: 40rem)").matches ?? false;
  if (wasOpen || wide || location.hash === `#${CALENDAR_OFFER_ID}`) fold.open = true;
}

/** The notice control, where the card carries one (its switch is on). */
function notice(config: CheckFlightConfig): void {
  if (!config.noticeKey) return;
  wireFlightNotice({
    f: config.flightNumber,
    d: config.date,
    ...(config.leg?.origin ? { o: config.leg.origin } : {}),
  });
}

/** Keep this flight, and what its answer just said, in this browser. */
function remember(config: CheckFlightConfig, { headline, ...seen }: Shown): void {
  const keep = () =>
    rememberCheck(
      browserStore(),
      {
        f: config.flightNumber,
        d: config.date,
        o: config.leg?.origin,
        a: config.leg?.destination,
        h: headline,
        seen,
      },
      Math.floor(Date.now() / 1000)
    );
  // A page the browser drew ahead of a tap that may never come was not looked at.
  const doc = document as Document & { prerendering?: boolean };
  if (doc.prerendering) document.addEventListener("prerenderingchange", keep, { once: true });
  else keep();
}

/** The route line's link was followed on this view; counted once. */
let opened = false;

const freshArrival = () => {
  try {
    return arrivedFresh();
  } catch {
    return false;
  }
};

/** The route line under the answer on the screen now, by what the answer said. */
function routeLineAnswer(): "no" | "odds" | null {
  const word = document
    .querySelector("#flight-answer [data-route-next]")
    ?.getAttribute("data-route-next");
  return word === "no" || word === "odds" ? word : null;
}

/** The extension line beside the answer, when this screen shows it: a phone
 * or a touch tablet is served the line hidden, and is never counted. */
function extensionLineShown(): HTMLElement | null {
  const line = document.getElementById("extension-line");
  return line && getComputedStyle(line).display !== "none" ? line : null;
}

/** The offer's links followed on this view, each counted once: its store
 * button (`opened`) and its /chrome link (`about`), by their data-ext word. */
const extensionFollowed = new Set<ExtensionLineAction>();

function wireExtensionLine(): void {
  const line = extensionLineShown();
  if (!line) return;
  const opened = (e: MouseEvent) => {
    // A middle click opens it too; a right click only shows the menu.
    if (e.type === "auxclick" && e.button !== 1) return;
    const said = (e.target as Element | null)?.closest?.("a[data-ext]")?.getAttribute("data-ext");
    const word = said === "opened" || said === "about" ? said : null;
    if (!word || extensionFollowed.has(word)) return;
    // On the shown count's rules: once per view, never on a reload or a step back.
    if (!freshArrival()) return;
    extensionFollowed.add(word);
    countExtensionLine(word);
  };
  line.addEventListener("click", opened);
  line.addEventListener("auxclick", opened);
}

function zoneLookup(zones: Record<string, string>): (airport: string) => string | undefined {
  const byCode: Record<string, string> = {};
  for (const [zone, codes] of Object.entries(zones)) {
    for (let i = 0; i < codes.length; i += 3) byCode[codes.slice(i, i + 3)] = zone;
  }
  return (airport) => byCode[airport];
}

function refreshAnswer(
  config: CheckFlightConfig,
  view?: ReturnType<typeof arrivedAnswerView>
): void {
  const target = document.getElementById("flight-answer");
  if (!target) {
    view?.settle();
    return;
  }
  const ctx: AnswerContext = {
    ...config,
    zoneFor: zoneLookup(config.zones),
    nowSec: Math.floor(Date.now() / 1000),
  };
  target.setAttribute("aria-busy", "true");
  const query = new URLSearchParams({ flight_number: config.flightNumber, date: config.date });
  if (config.leg?.origin) query.set("origin", config.leg.origin);
  if (config.leg?.destination) query.set("destination", config.leg.destination);
  fetchRecheck(`/api/check-flight?${query}`)
    .then((body) => {
      // The answer fetched has its own reason for low odds, or none.
      ctx.lowOddsNote = unassignedNoteIn(body?.message);
      // Odds sent low and answered usual: a plane is named that we can't place.
      const usualAgain = config.lowOddsNote && !ctx.lowOddsNote;
      if (ctx.legOdds && usualAgain && body && !lookupDidNotAnswer(body))
        ctx.legOdds = usualLegOdds(ctx.legOdds);
      // No answer, or an estimate made without a lookup over a plane the page
      // already names: the server's answer stands, with its own seen time.
      if (!body || sentAnswerStands(config, body)) return;
      const answer = renderFlightAnswer(body, { ...ctx, seenAt: body.read_back?.seen_at });
      const wasOpen = calendarFold()?.open ?? false;
      target.innerHTML = answer.html;
      // As the server draws it: never beside an answer that can still change.
      if (answer.ahead) document.getElementById("flight-score-line")?.remove();
      settleCalendarFold(wasOpen);
      // "The odds above" speaks of a figure this answer may no longer show.
      for (const el of document.querySelectorAll<HTMLElement>("[data-odds-note]")) {
        el.hidden = !answer.odds;
      }
      view?.settle({ kind: answerKind(answer.tone, false), miss: answer.routeMiss });
      notice(config);
      if (config.seen) {
        remember(config, answerShown(answer, body));
      }
    })
    .catch(() => {})
    .finally(() => {
      target.removeAttribute("aria-busy");
      // Left as sent: the count carries the served answer.
      view?.settle();
    });
}

/**
 * On a number that covers several flights, looks up those whose planes the page
 * doesn't know and puts each answer in its row: a traveller on one would
 * otherwise have to notice, and open that flight's own page. On the undated
 * look-up's terms: the page is on a screen, and no program drives the browser.
 * One after the other, since the server keeps the first look-up of a number
 * for all of its flights that day.
 */
function lookUpLegs(config: CheckFlightConfig): void {
  const { lookUpLegs: legs, cities, flightNumber, date } = config;
  if (!legs || !cities || navigator.webdriver) return;
  onceLookedAt(async () => {
    const rows = legs.map((leg) => {
      const row = document.querySelector(`[data-leg="${leg.origin}-${leg.destination}"]`);
      const detail = row?.querySelector("[data-leg-detail]");
      const sent = detail?.textContent ?? "";
      if (detail) detail.textContent = "looking it up now";
      const asSent = () => {
        if (detail) detail.textContent = sent;
      };
      return { leg, row, asSent };
    });
    for (const { leg, row, asSent } of rows) {
      const query = new URLSearchParams({ flight_number: flightNumber, date, ...leg });
      const body = await fetchRecheck(`/api/check-flight?${query}`);
      const nowSec = Math.floor(Date.now() / 1000);
      const ctx = { ...config, zoneFor: zoneLookup(config.zones), nowSec };
      const found = body && !lookupDidNotAnswer(body) ? foundLeg(body, leg, ctx) : null;
      if (row && found) row.outerHTML = legRowHtml(flightNumber, date, found, cities);
      else asSent();
    }
  });
}

/**
 * The undated page's verdict, counted as a view like a dated answer. Where the
 * page opened on a departure it had no answer for, it looks that one up first,
 * on the signal the count goes by: the page is on a screen, and no program
 * says it drives the browser. A robot that reads the page asks for nothing.
 */
function undatedView(): void {
  const raw = document.getElementById("check-flight-undated")?.textContent;
  if (!raw) return;
  try {
    const { kind, ask } = JSON.parse(raw) as { kind?: AnswerKind; ask?: NextFlightAsk };
    if (!kind) return;
    const asks = !!ask && !navigator.webdriver;
    const view = arrivedUndatedView(kind, !asks);
    if (asks) onceLookedAt(() => lookUpNext(ask, view));
  } catch {
    // Not counted.
  }
}

/** Looks the next departure's plane up and puts what is found in the words
 * the page opened with. Until then, and where nothing is, those stand. */
function lookUpNext(ask: NextFlightAsk, view: ReturnType<typeof arrivedUndatedView>): void {
  const el = (part: string) => document.getElementById(`next-flight${part}`);
  const opening = el("");
  const verdict = opening?.querySelector("strong");
  const why = el("-why");
  const note = el("-note");
  const trust = el("-trust");
  const word = el("-word");
  if (!opening || !verdict || !why || !stillNext(ask.next, Math.floor(Date.now() / 1000))) {
    view.settle();
    return;
  }
  const state = el("-state");
  const link = document.getElementById("check-unheld-date");
  const asked = note?.textContent ?? "";
  const openingFits = holdHeight(opening.parentElement);
  const caveatFits = holdHeight(note?.parentElement);
  const rowFits = holdHeight(state?.parentElement);
  holdHeight(word?.closest("li"));
  let unknown = word?.textContent ?? "";
  if (note) note.textContent = "or wait: we're looking now.";
  if (word && !ask.next.cancelled) word.textContent = "Looking it up…";
  let settled = false;
  fetchRecheck(nextFlightUrl(ask))
    .then((body) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const found = body && nextFlightAnswer(ask, body, nowSec);
      if (!found) {
        // No plane yet: the chance that the day's own page gives after the same
        // look-up. "May be cancelled" stands, as it does in the sentence below.
        if (body && !ask.next.cancelled) unknown = chanceWord(ask, body, nowSec) ?? unknown;
        return;
      }
      settled = true;
      opening.dataset.verdict = found.kind;
      // A leg's row has its flight and day in front of the word.
      const inRow = verdict === word;
      verdict.textContent = inRow ? found.word : found.verdict;
      if (word) word.textContent = found.word;
      const leg = el("-leg");
      if (leg && found.leg && leg.dataset.codes !== found.leg) leg.textContent = found.leg;
      why.textContent = inRow ? "" : found.why;
      // Under the boxes of several flights, a share is one plane's: the caveat for all.
      const caveat =
        found.trust && document.querySelector("header [data-legs]") ? CHANGE_NOTE : found.trust;
      const lead = trust?.textContent ? "" : " ";
      if (caveat && trust) trust.textContent = `${lead}${wholeDates(caveat)}`;
      if (link) link.textContent = (link.textContent ?? "").replace(/^Check/, "See");
      if (note) note.textContent = "for the full answer.";
      const time = el("-time");
      if (found.row.time && time) {
        // Its box stays as wide as it was: without "about" the time is shorter,
        // and would slip back up a line that it just missed.
        holdRoom(time, "width", time.getBoundingClientRect().width);
        time.textContent = found.row.time;
      }
      if (state) state.textContent = found.row.state;
      openingFits(() => {
        el("-later")?.remove();
        // Its caveat goes with it: "Saturday's plane" would be named nowhere.
        if (!caveat && trust) trust.textContent = "";
      });
      caveatFits(
        () => {
          // "See Dec 4.": the opening has just named the weekday.
          if (link) link.textContent = (link.textContent ?? "").replace(/ \w+,(.*)/, "$1.");
          note?.remove();
        },
        // The share that change is a long sentence; that it can is not.
        () => {
          if (caveat && trust) trust.textContent = `${lead}${CHANGE_NOTE}`;
        }
      );
      // Another day's narrower digits: a hair past its box, not a line more.
      rowFits(() => {
        if (time) time.style.whiteSpace = "nowrap";
      });
      view.settle(found.kind);
    })
    .catch(() => {})
    .finally(() => {
      if (!settled) {
        if (note) note.textContent = asked;
        if (word) word.textContent = unknown;
      }
      // Left as sent: the count carries the served verdict.
      view.settle();
    });
}

/**
 * Keeps what follows a block where it is while the block's words change. A
 * shorter block keeps its room, until the screen's width changes and lays the
 * page out anew. The function returned takes the steps that shorten it, one
 * after the other, for as long as the block is taller than it was.
 */
function holdHeight(block?: HTMLElement | null): (...shorten: (() => void)[]) => void {
  if (!block) return () => {};
  const height = block.offsetHeight;
  holdRoom(block, "minHeight", height);
  return (...shorten) => {
    for (const step of shorten) if (block.offsetHeight > height) step();
  };
}

function holdRoom(el: HTMLElement, side: "minHeight" | "width", px: number): void {
  const width = innerWidth;
  el.style[side] = `${px}px`;
  const release = () => {
    if (innerWidth === width) return;
    removeEventListener("resize", release);
    el.style[side] = "";
  };
  addEventListener("resize", release);
}

function init(): void {
  wireFlightSearchForms();
  // The dated page is the answer shared, so its title goes to the share sheet.
  wireShareControls(() => document.title);
  wireFlownReports();
  settleCalendarFold();
  wireDayWords();
  const answer = document.getElementById("flight-answer");
  answer?.addEventListener("click", (e) => {
    const next = (e.target as Element | null)?.closest?.("[data-route-next] a");
    const said = next && !opened ? routeLineAnswer() : null;
    // On the shown count's rules: once per view, never on a reload or a step back.
    if (said && freshArrival()) {
      opened = true;
      countRouteLine("opened", said);
    }
    const link = (e.target as Element | null)?.closest?.("[data-watch]");
    const plausible = (window as unknown as { plausible?: (n: string, o: unknown) => void })
      .plausible;
    if (link && plausible)
      plausible("Watch", { props: { client: link.getAttribute("data-watch") } });
  });
  undatedView();
  wireExtensionLine();
  const raw = document.getElementById("check-flight-config")?.textContent;
  if (!raw) return;
  try {
    const config = JSON.parse(raw) as CheckFlightConfig;
    if (config.seen) remember(config, config.seen);
    notice(config);
    // The line is read when the view is counted: after a re-check, it is the one it drew.
    const view = config.kind
      ? arrivedAnswerView({ kind: config.kind, miss: config.miss }, !config.refresh, () => {
          const said = routeLineAnswer();
          if (said) countRouteLine("shown", said);
          if (extensionLineShown()) countExtensionLine("shown");
        })
      : undefined;
    if (config.refresh) refreshAnswer(config, view);
    else lookUpLegs(config);
  } catch {
    // Server-rendered answer stands.
  }
}

onReady(init);

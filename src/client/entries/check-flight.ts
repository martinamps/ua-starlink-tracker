import type { ExtensionLineAction, RouteLineMiss } from "../../observability/view-words";
/**
 * /check-flight: the shared search form, plus a live re-check of a dated
 * permalink whose server-rendered answer was only a prediction. The server
 * answers from the database alone; /api/check-flight may also find the tail
 * from a live schedule lookup close to departure, which can firm the answer up.
 */
import {
  type AnswerContext,
  CALENDAR_OFFER_ID,
  answerShown,
  renderFlightAnswer,
} from "../flight-answer";
import { wireFlightNotice } from "../flight-notice";
import { wireFlightSearchForms } from "../flight-search";
import { wireFlownReports } from "../flown-report";
import { fetchRecheck, sentAnswerStands } from "../live-recheck";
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
} from "../view-count";

interface CheckFlightConfig extends Omit<AnswerContext, "zoneFor" | "nowSec"> {
  refresh: boolean;
  /** Zone → concatenated 3-letter IATA codes. */
  zones: Record<string, string>;
  /** The leg the page answers; absent asks for every leg, as the page did. */
  leg?: { origin?: string; destination?: string };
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
function remember(config: CheckFlightConfig, shown: Shown): void {
  const keep = () =>
    rememberCheck(
      browserStore(),
      {
        f: config.flightNumber,
        d: config.date,
        o: config.leg?.origin,
        a: config.leg?.destination,
        h: shown.headline,
        seen: {
          tone: shown.tone,
          firm: shown.firm,
          tails: shown.tails,
          ...(shown.odds ? { odds: shown.odds } : {}),
        },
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
    // The answer fetched below is made now; the served one's sighting date
    // goes, and so does its reason for low odds.
    seenAt: undefined,
    lowOddsNote: undefined,
    zoneFor: zoneLookup(config.zones),
    nowSec: Math.floor(Date.now() / 1000),
  };
  target.setAttribute("aria-busy", "true");
  const query = new URLSearchParams({ flight_number: config.flightNumber, date: config.date });
  if (config.leg?.origin) query.set("origin", config.leg.origin);
  if (config.leg?.destination) query.set("destination", config.leg.destination);
  fetchRecheck(`/api/check-flight?${query}`)
    .then((body) => {
      // No answer, or an estimate made without a lookup over a plane the page
      // already names: the server's answer stands, with its own seen time.
      if (!body || sentAnswerStands(config, body)) return;
      const answer = renderFlightAnswer(body, ctx);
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

/** The undated page's verdict, counted as a view like a dated answer. */
function undatedView(): void {
  const raw = document.getElementById("check-flight-undated")?.textContent;
  if (!raw) return;
  try {
    const { kind } = JSON.parse(raw) as { kind?: AnswerKind };
    if (kind) arrivedUndatedView(kind);
  } catch {
    // Not counted.
  }
}

function init(): void {
  wireFlightSearchForms();
  // The dated page is the answer shared, so its title goes to the share sheet.
  wireShareControls(() => document.title);
  wireFlownReports();
  settleCalendarFold();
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
  } catch {
    // Server-rendered answer stands.
  }
}

onReady(init);

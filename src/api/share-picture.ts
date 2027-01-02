/**
 * What a page's share picture says: /share/{flight|tail|airport|airline|replay|pace|year}/….png,
 * the og:image of a flight answer, a tail page, an airport page, a hub
 * airline page (that one's answer is built in airline-preview.ts), the
 * hangar replay's own address, and the pace page once a stated count's day
 * is over and its count stored. A year page's is its last frame.
 *
 * A picture never says more than its page. Each builder here reads the model
 * the page itself renders and copies the page's own words: the figure is the
 * page's verdict or headline number, the sentence is the page's sentence. A
 * page that is kept out of search, or has no answer, gets no picture (null),
 * and its og:image stays the site's card.
 */

import { ownPlanes, partnerOddsNote } from "../airlines/partner-numbers";
import type { SiteConfig } from "../airlines/registry";
import { type FlightAnswer, datePassed, renderFlightAnswer } from "../client/flight-answer";
import { type HangarReplayData, replayDate, spanDays } from "../client/hangar-replay";
import { answerContext } from "../components/check-flight-page";
import { pageLegPair } from "../components/check-flight/page-leg";
import type { DatedAnswer, FlightFacts } from "../components/check-flight/types";
import { oddsPartnerNote, usualAnswer } from "../components/check-flight/usual";
import { type ReplayYear, importClause } from "../components/fleet/replay";
import { type PassedTarget, stoodAtDeadline } from "../components/target-words";
import { flightLabel, fmt, monthDay, shortDate } from "../components/ui/format";
import { PROB_TIER_TONE, type Tone } from "../components/ui/tone-classes";
import type { ShareCard } from "../share/card";
import { isRealIsoDate } from "../utils/airport-tz";
import { type YearAccount, dayAt, sum } from "../utils/year-account";
import { type AirportBoard, airportDek } from "./airport-board";
import type { TailPageModel } from "./tail-page";

export type ShareAnswer = Pick<
  ShareCard,
  "subject" | "context" | "figure" | "tone" | "caption" | "sentence"
>;

export type SharePictureKind =
  | "flight"
  | "tail"
  | "airport"
  | "airline"
  | "replay"
  | "pace"
  | "year";

export interface SharePictureRequest {
  kind: SharePictureKind;
  /** The path segment as sent: letters, digits and hyphens only. Still the
   * caller's text; the handler accepts it only as an identifier it resolves. */
  id: string;
  date: string | null;
  /** A flight page opened on one leg (?origin=&destination=) answers for that
   * leg, so its picture must too: /UA2305/2026-11-28/SFO-IAH.png, one side
   * may be empty (SFO-, -IAH). Three capitals each; still caller text until
   * the handler parses it the way the page parses its query. */
  leg?: ShareLeg;
}

export interface ShareLeg {
  origin?: string;
  destination?: string;
}

const SHARE_PATH =
  /^\/share\/(flight|tail|airport)\/([A-Za-z0-9-]{2,10})(?:\/(\d{4}-\d{2}-\d{2}))?(\/([A-Z]{3})?-([A-Z]{3})?)?\.png$/;

/** A hub airline page's picture: its slug, lower case, as /airlines/{slug}. */
const AIRLINE_SHARE_PATH = /^\/share\/airline\/([a-z0-9]+(?:-[a-z0-9]+)*)\.png$/;

/** The hangar replay's year: /share/replay/2026.png. */
const REPLAY_SHARE_PATH = /^\/share\/replay\/(\d{4})\.png$/;

/** A year page's picture: /share/year/2026.png. */
const YEAR_SHARE_PATH = /^\/share\/year\/(\d{4})\.png$/;

/** The pace page's picture for a stated target's day: /share/pace/2026-12-31.png. */
const PACE_SHARE_PATH = /^\/share\/pace\/(\d{4}-\d{2}-\d{2})\.png$/;

/** One spelling per picture: anything else (a suffix, an escape, a query-only
 * variant of the path, a date or a leg on a tail) is not a picture address. */
export function parseSharePicturePath(pathname: string): SharePictureRequest | null {
  const airline = AIRLINE_SHARE_PATH.exec(pathname);
  if (airline && pathname.length <= 64) {
    return { kind: "airline", id: airline[1] as string, date: null };
  }
  const replay = REPLAY_SHARE_PATH.exec(pathname);
  if (replay) return { kind: "replay", id: replay[1] as string, date: null };
  const year = YEAR_SHARE_PATH.exec(pathname);
  if (year) return { kind: "year", id: year[1] as string, date: null };
  const pace = PACE_SHARE_PATH.exec(pathname);
  if (pace)
    return isRealIsoDate(pace[1] as string)
      ? { kind: "pace", id: pace[1] as string, date: null }
      : null;
  const m = SHARE_PATH.exec(pathname);
  if (!m) return null;
  const kind = m[1] as SharePictureKind;
  const date = m[3] ?? null;
  if (date && (kind !== "flight" || !isRealIsoDate(date))) return null;
  const [legPart, origin, destination] = [m[4], m[5], m[6]];
  const request: SharePictureRequest = { kind, id: m[2] as string, date };
  if (legPart) {
    if (kind !== "flight" || (!origin && !destination)) return null;
    request.leg = { ...(origin ? { origin } : {}), ...(destination ? { destination } : {}) };
  }
  return request;
}

export function sharePicturePath(
  kind: SharePictureKind,
  id: string,
  date?: string | null,
  leg?: ShareLeg
): string {
  const legPart =
    leg && (leg.origin || leg.destination) ? `/${leg.origin ?? ""}-${leg.destination ?? ""}` : "";
  return `/share/${kind}/${id}${date ? `/${date}` : ""}${legPart}.png`;
}

const FLIGHT_QUESTION = "Does this flight have Starlink?";

const ODDS_CAPTION = "Chance of Starlink, no aircraft assignment yet";

/** Odds on a number partners share are of the airline's own planes alone. */
const oddsCaption = (fn: string) =>
  partnerOddsNote(fn) ? `Chance of Starlink on ${ownPlanes(fn)} only` : null;

const ANSWER_FIGURE: Record<
  FlightAnswer["tone"],
  { figure: string | null; tone: Tone; caption: string }
> = {
  yes: { figure: "Yes", tone: "success", caption: FLIGHT_QUESTION },
  probably: { figure: "Probably", tone: "info", caption: FLIGHT_QUESTION },
  likely_yes: { figure: "Likely yes", tone: "info", caption: FLIGHT_QUESTION },
  // A yes for some legs prints those legs, never a bare yes.
  partial: { figure: null, tone: "warn", caption: "The leg we know has Starlink" },
  no: { figure: "No", tone: "neutral", caption: FLIGHT_QUESTION },
  unconfirmed: { figure: "Not confirmed", tone: "warn", caption: FLIGHT_QUESTION },
  // A forecast prints its odds, never a yes.
  likely: { figure: null, tone: PROB_TIER_TONE.likely, caption: ODDS_CAPTION },
  maybe: { figure: null, tone: PROB_TIER_TONE.maybe, caption: ODDS_CAPTION },
  unlikely: { figure: null, tone: PROB_TIER_TONE.unlikely, caption: ODDS_CAPTION },
  unknown: { figure: "Not sure yet", tone: "neutral", caption: FLIGHT_QUESTION },
};

/**
 * The dated page's answer card as a picture, or null where the dated URL has
 * no answer of its own to show: no card rendered, an error, or a date that has
 * passed (that card only says we keep no old assignments). The page then
 * shares the flight's undated picture.
 */
function datedFlightShareAnswer(
  site: SiteConfig,
  dated: DatedAnswer | undefined,
  flight: FlightFacts
): ShareAnswer | null {
  if (!dated || dated.body.error) return null;
  const ctx = answerContext(site, dated, flight);
  if (datePassed(ctx)) return null;
  const answer = renderFlightAnswer(dated.body, ctx);
  const shape = ANSWER_FIGURE[answer.tone];
  const p = dated.body.prediction?.probability;
  // A no for some legs prints those legs too, never a bare no.
  const legs = answer.yesLegs ?? answer.noLegs ?? [];
  // An answer likely enough to change is no bare yes or no (ahead-shares.ts).
  const notFinal = answer.ahead?.unsure
    ? (
        { yes: "Planned", probably: "Planned", likely_yes: "Planned", no: "Not so far" } as Partial<
          Record<typeof answer.tone, string>
        >
      )[answer.tone]
    : undefined;
  const figure =
    notFinal ??
    (answer.noLegs ? null : shape.figure) ??
    (dated.body.leg?.not_seen_since ? "Not sure yet" : null) ??
    (legs.length > 0
      ? legs.length === 1
        ? legs[0]
        : `${legs.length} legs`
      : typeof p === "number"
        ? flightLabel(p, dated.body.prediction?.n_observations)
        : null);
  if (figure === null) return null;
  return {
    subject: dated.flightNumber,
    context: shortDate(dated.date),
    figure,
    tone: shape.tone,
    caption: answer.noLegs
      ? answer.tone === "unconfirmed"
        ? `Starlink isn't confirmed on the ${legs.length > 1 ? "legs" : "leg"} we know`
        : `The ${legs.length > 1 ? "legs" : "leg"} we know ${legs.length > 1 ? "have" : "has"} no Starlink`
      : legs.length > 1
        ? "Legs we know have Starlink"
        : ((shape.caption === ODDS_CAPTION ? oddsCaption(dated.flightNumber) : null) ??
          shape.caption),
    sentence: answer.headline,
  };
}

function flightShareAnswer(flight: FlightFacts): ShareAnswer {
  const usual = usualAnswer(flight);
  const route = pageLegPair(flight);
  return {
    subject: flight.flightNumber,
    context: route ? `${route.origin} to ${route.destination}` : null,
    figure: usual.figure,
    tone: usual.tone,
    caption:
      (oddsPartnerNote(flight) && usual.basis === "flight_history"
        ? oddsCaption(flight.flightNumber)
        : null) ?? usual.caption,
    sentence: usual.sentence,
  };
}

/** Which picture a flight page shares: the dated answer's where the dated
 * URL has one, else the flight's undated one. A page scoped to one leg shares
 * that leg's picture: `flight` and `dated` must be built for the same leg. */
export function flightSharePicture(
  site: SiteConfig,
  flight: FlightFacts,
  dated: DatedAnswer | undefined,
  leg?: ShareLeg
): { path: string; answer: ShareAnswer } {
  const datedShare = datedFlightShareAnswer(site, dated, flight);
  const fn = flight.flightNumber;
  return datedShare && dated
    ? { path: sharePicturePath("flight", fn, dated.date, leg), answer: datedShare }
    : { path: sharePicturePath("flight", fn, null, leg), answer: flightShareAnswer(flight) };
}

/** The verdict the page leads with. A tail in the install pipeline carries
 * its install status under the verdict, as its title does, never a bare no. */
export function tailShareAnswer(m: TailPageModel): ShareAnswer | null {
  if (!m.indexable) return null;
  return {
    subject: m.tail,
    context: m.typeName ? `${m.airline} ${m.typeName}` : `${m.airline} aircraft`,
    figure: m.verdict,
    tone: m.tone,
    caption: m.installStatus ? `Starlink: ${m.installStatus}` : "Does this plane have Starlink?",
    sentence: m.answer,
  };
}

/** The page's first stat: Starlink departures assigned in the window. None
 * with an old schedule: the figure alone would be neither dated nor whole. */
export function airportShareAnswer(board: AirportBoard): ShareAnswer | null {
  const n = board.departures.length;
  if (!board.indexable || board.old || (n === 0 && board.history.starlink === 0)) return null;
  return {
    subject: board.airport,
    context: `${board.airline} departures`,
    figure: fmt(n),
    tone: n > 0 ? "success" : "neutral",
    // While the chart counts planes we can't name, the figure is ours alone.
    caption: `${board.unnamed ? "Known Starlink" : "Starlink"} ${n === 1 ? "departure" : "departures"} assigned in the next ${board.windowHours} hours`,
    sentence: airportDek(board),
  };
}

/** The squares of the replay's picture: lit by the year's first frame, lit
 * during the year, and the rest of the hangar. */
export interface HangarSquares {
  before: number;
  during: number;
  rest: number;
}

/**
 * The replay address's preview: the year's first frame and its last, the
 * counts its bar shows on each, in the words the bar uses ("listed" for a
 * past frame). Dates and numbers through format.ts; a data import inside the
 * year is named as one, never as installs.
 */
export function replayShareAnswer(
  airline: string,
  data: HangarReplayData,
  y: ReplayYear
): ShareAnswer {
  const today = y.end === spanDays(data.from, data.to);
  const from = replayDate(data.from, y.cue);
  const to = replayDate(data.from, y.end);
  const imports = importClause(data, y.imports);
  const sentence = [
    `${airline} aircraft listed with Starlink: ${fmt(y.atCue)} on ${from}, ${fmt(y.atEnd)} ${today ? "today," : "on"} ${to}.`,
    "Only planes still counted are shown, each from the day we listed it.",
    imports ? `Not every listing is an install: ${imports}, fitted earlier.` : "",
    y.undated > 0 ? `${fmt(y.undated)} with no listing date count as today's.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    subject: "Hangar replay",
    context: `${airline}, ${y.year}`,
    figure: `${fmt(y.atCue)} → ${fmt(y.atEnd)}`,
    tone: "success",
    caption: `Listed with Starlink, ${from} to ${today ? "today" : to}`,
    sentence,
  };
}

/**
 * The pace page's preview once a stated count's day is over: our stored count
 * for that day, large, beside the airline's own figure, in the words the page
 * gives it (stoodAtDeadline). Neutral, never a verdict: only the airline's
 * own figure can say whether it met its target. The picture is of that day
 * alone, so what has happened since stays on the page. Null where the count
 * for the day is not a stored one.
 */
export function paceShareAnswer(airline: string, p: PassedTarget): ShareAnswer | null {
  const at = p.atDeadline;
  const stood = stoodAtDeadline(p, airline);
  if (!at || at.basis !== "stored" || !stood) return null;
  return {
    subject: shortDate(p.target.deadline),
    context: `${airline} Starlink count`,
    figure: fmt(at.count),
    tone: "neutral",
    caption: "Aircraft with Starlink, count stored at end of day, UTC",
    sentence: `${stood.charAt(0).toUpperCase()}${stood.slice(1)}.`,
  };
}

/** A year page's preview: the counts its planes are drawn from. */
export function yearShareAnswer(a: YearAccount, airline: string): ShareAnswer {
  const to = shortDate(dayAt(a.year, a.last));
  return {
    subject: `${airline}'s Starlink year`,
    context: String(a.year),
    figure: `${fmt(sum(a.start))} → ${fmt(a.count)}`,
    tone: "neutral",
    caption: `Planes with Starlink, ${monthDay(dayAt(a.year, 0))} to ${to}`,
    sentence: `${airline} planes with Starlink, by our count: ${fmt(sum(a.start))} on ${shortDate(dayAt(a.year, 0))}, ${fmt(a.count)} on ${to}. ${fmt(a.end.mainline)} are mainline jets and ${fmt(a.end.regional)} regional.`,
  };
}

/** YYYY-MM-DD of a data stamp; null when it is missing or unparseable, and
 * then no picture is drawn: an undated picture could pass for today's. */
export function sharePictureDate(lastUpdated: string | null | undefined): string | null {
  const t = Date.parse(lastUpdated ?? "");
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

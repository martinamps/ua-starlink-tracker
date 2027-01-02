/**
 * A number that covers several flights ("legs"), each often on another plane:
 * UA837 is a 777 SFO-NRT, then a 737 NRT-KHH. Where one word or figure isn't
 * true of them all, the page asked with no airport names each in flying order,
 * first of all, with its own answer or odds and a link to its own page. The
 * dated answer is drawn here, by the server and by the browser's re-check
 * alike; the undated page draws its own (components/check-flight/leg-answers.tsx).
 */
import { capitalize, flightPhrase } from "../components/ui/format";
import { answerPath } from "./answer-path";
import { esc } from "./esc";
import { UNLIKELY, type UsualPlane, usualPlaneBrief } from "./usual-plane";

export interface LegOdds {
  origin: string;
  destination: string;
  /** The figure the leg's own page opens with; null for a leg we can't price. */
  probability: number | null;
  n_observations: number;
  /** The leg's usual odds, where `probability` is lowered because no Starlink
   * plane is down to fly it. */
  usual?: number;
  /** For a route the number has just got: how few flights the odds rest on. */
  fewNote?: string;
  /** The leg nearly always gets a type without Starlink: said in place of its
   * odds. On the pages alone; a calendar entry's legs have none. */
  usualPlane?: UsualPlane;
}

/** City names by airport code; a code with no name on record prints as itself. */
export type Cities = Record<string, string>;

export const legCities = (l: Pick<LegOdds, "origin" | "destination">, cities: Cities) =>
  `${cities[l.origin] ?? l.origin} → ${cities[l.destination] ?? l.destination}`;

/** How far apart a number's legs' own odds, or one of them and the number's
 * one figure, must be before that figure misleads. */
const LEGS_APART = 0.2;

/** Whether the legs' own odds are too far apart for the number's one `figure`.
 * Legs that all read "Unlikely" are alike whatever their odds; one that does
 * beside one that doesn't is not. */
export function legsApart(figure: number, legs: readonly LegOdds[]): boolean {
  const priced = legs.filter((l) => l.probability !== null);
  const unlikely = priced.filter((l) => l.usualPlane).length;
  if (unlikely > 0) return unlikely < priced.length;
  const figures = [figure, ...legs.flatMap((l) => l.probability ?? [])];
  return Math.max(...figures) - Math.min(...figures) >= LEGS_APART;
}

/** The legs with none of their odds lowered, as they read once a live lookup
 * names a plane whose Wi-Fi we don't know. */
export const usualLegOdds = (legs: readonly LegOdds[]): LegOdds[] =>
  legs.map(({ usual, ...l }) => (usual === undefined ? l : { ...l, probability: usual }));

const COUNT = ["no", "one", "two", "three", "four", "five", "six"];

/** "UA837 covers two flights." */
export const coversFlights = (flightNumber: string, legs: readonly unknown[]) =>
  `${flightNumber} covers ${COUNT[legs.length] ?? legs.length} flights.`;

/** One flight of the number, as its own page would answer for the date. */
export interface LegAnswer {
  origin: string;
  destination: string;
  /** "Yes", "No", "About 7%". */
  word: string;
  /** Under the word, where it needs one: a figure is a "chance", a plan "can change". */
  note?: "chance" | "can change";
  /** After its airports: when it leaves, or what we don't know of it. */
  detail?: string;
}

/** A leg's odds as its row words them. */
export const oddsWord = (o: {
  probability: number;
  n_observations: number;
  usualPlane?: UsualPlane;
}): Pick<LegAnswer, "word" | "note" | "detail"> =>
  o.usualPlane
    ? { word: UNLIKELY, detail: usualPlaneBrief(o.usualPlane) }
    : { word: capitalize(flightPhrase(o.probability, o.n_observations)), note: "chance" };

/** A leg's row, found again by its `data-leg` when the page script looks its plane up. */
export function legRowHtml(
  flightNumber: string,
  date: string,
  l: LegAnswer,
  cities: Cities
): string {
  const href = answerPath({ f: flightNumber, d: date, o: l.origin, a: l.destination });
  const detail = l.detail ? ` · <span data-leg-detail>${esc(l.detail)}</span>` : "";
  const note = l.note
    ? ` <span class="block text-sm font-normal text-secondary">${esc(l.note)}</span>`
    : "";
  return `<li data-leg="${esc(`${l.origin}-${l.destination}`)}" class="flex items-start justify-between gap-x-4 py-3"><a href="${esc(href)}" rel="nofollow" class="group min-w-0 flex-1"><span class="font-semibold text-accent group-hover:underline">${esc(legCities(l, cities))}</span> <span class="block text-sm text-secondary">${esc(`${l.origin} → ${l.destination}`)}${detail}</span></a> <strong class="shrink-0 text-right text-lg font-semibold ${l.word === "Yes" ? "text-success" : "text-primary"}">${esc(l.word)}${note}</strong></li>`;
}

/** The flights of the number under one heading, in place of the card's headline. */
export function legAnswersHtml(
  flightNumber: string,
  date: string,
  day: string,
  legs: readonly LegAnswer[],
  cities: Cities
): string {
  const rows = legs.map((l) => legRowHtml(flightNumber, date, l, cities)).join(" ");
  return `<div data-legs><h2 class="font-display text-xl text-primary"><span class="inline-block">${esc(coversFlights(flightNumber, legs))}</span> <span class="inline-block">${esc(`Starlink on ${day}:`)}</span></h2> <ul class="mt-2 divide-y divide-subtle border-b border-subtle">${rows}</ul></div>`;
}

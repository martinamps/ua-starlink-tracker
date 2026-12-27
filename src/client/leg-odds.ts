/**
 * Under the one figure of a number that flies several legs, asked with no
 * airport: each leg's own odds, linked to the leg's own page. Drawn by the
 * server, dated page or not, and by the browser's re-check alike.
 */
import { capitalize, flightPhrase } from "../components/ui/format";
import { answerPath } from "./answer-path";
import { esc } from "./esc";

export interface LegOdds {
  origin: string;
  destination: string;
  /** "San Francisco to Tokyo"; null where either airport has no name on record. */
  places: string | null;
  /** The figure the leg's own page opens with. */
  probability: number;
  n_observations: number;
  /** The leg's usual odds, where `probability` is lowered because no Starlink
   * plane is down to fly it: what its page says once a live lookup has run. */
  usual?: number;
}

/** How far apart a number's legs' own odds, or one of them and the number's
 * one figure, must be before that figure misleads. */
const LEGS_APART = 0.2;

/** Whether the legs' own odds are worth a list beside the number's `figure`. One
 * leg left of several is, too: the figure still mixes in the others. */
export function legsApart(figure: number, legs: readonly LegOdds[]): boolean {
  const figures = [figure, ...legs.map((l) => l.probability)];
  return Math.max(...figures) - Math.min(...figures) >= LEGS_APART;
}

/** The legs as their pages read after a live lookup that found no plane. */
export const afterLookup = (legs: readonly LegOdds[]): LegOdds[] =>
  legs.map(({ usual, ...l }) => (usual === undefined ? l : { ...l, probability: usual }));

export function legOddsHtml(
  flightNumber: string,
  date: string | null,
  legs: readonly LegOdds[] | undefined,
  /** The page opens on one departure's plane, and its odds are for the other dates. */
  otherDates = false
): string {
  if (!legs?.length) return "";
  const rows = legs
    .map((l) => {
      const href = answerPath({
        f: flightNumber,
        ...(date ? { d: date } : {}),
        o: l.origin,
        a: l.destination,
      });
      const places = l.places ? ` <span class="block text-secondary">${esc(l.places)}</span>` : "";
      return `<li class="flex items-start justify-between gap-x-3 py-2 last:pb-0"><a href="${esc(href)}" rel="nofollow" class="group min-w-0 flex-1"><span class="text-accent group-hover:underline">${esc(`${l.origin} → ${l.destination}`)}</span>${places}</a> <span class="shrink-0 whitespace-nowrap text-primary">${esc(capitalize(flightPhrase(l.probability, l.n_observations)))}</span></li>`;
    })
    .join(" ");
  return ` <div data-leg-odds class="mt-3 text-left text-sm"><p class="text-secondary text-pretty">${esc(`Each leg of ${flightNumber} can fly a different plane, so ${otherDates ? "on other dates " : ""}the odds differ by leg:`)}</p> <ul class="mt-1 divide-y divide-subtle">${rows}</ul></div>`;
}

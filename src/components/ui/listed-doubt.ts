/**
 * Words for a listed plane named beside others: a list of flights, a count, a
 * calendar entry. src/api/listed-doubt.ts decides which planes take one.
 * Browser bundles import it.
 */

import { capitalize, fmt } from "./format";

/** `probably` or `likely`, never both, and neither on a plane we are sure of. */
export interface ListedDoubt {
  /** Our own checks could verify the plane and haven't. */
  probably?: true;
  /** Our list alone counts the plane, and no check can confirm it. */
  likely?: true;
  /** Beside `likely`, on a plane down for a flight too far ahead for that
   * flight's own page to say "likely": it says "planned" (yesAhead). */
  planned?: true;
}

type DoubtWord = "probably" | "likely" | "planned";

/** A plane's own label where our list alone counts it, beside PROVIDER_LABEL's
 * "Probably Starlink (listed, not yet verified)". */
export const LIKELY_LABEL = "Likely Starlink (listed, not confirmed)";

const WHY: Record<DoubtWord, string> = {
  probably: "not yet verified",
  likely: "not confirmed",
  planned: "not confirmed, and can still be swapped",
};

export const doubtWord = (d: ListedDoubt): DoubtWord | null =>
  d.probably ? "probably" : d.planned ? "planned" : d.likely ? "likely" : null;

/** The word a sentence about all of these takes: none while we are sure of one,
 * and "planned", which is true of a likely one too, where any is only that. */
export const sharedDoubt = (list: readonly ListedDoubt[]): DoubtWord | null =>
  list.length === 0 || list.some((d) => doubtWord(d) === null)
    ? null
    : doubtWord(list.find((d) => d.planned) ?? list[0]);

/** After a count of these where the doubt is only some's: ", 2 of them likely".
 * Every plane counted is planned, so one that is no more than that is said to
 * be "not certain". */
export function partDoubt(list: readonly ListedDoubt[]): string {
  const doubts = list.flatMap((d) => doubtWord(d) ?? []);
  if (doubts.length === 0 || doubts.length === list.length) return "";
  return `, ${fmt(doubts.length)} of them ${doubts.includes("planned") ? "not certain" : doubts[0]}`;
}

/** What a list of these planes is of: "that has Starlink", in doubt or in part.
 * Of the plane, not its flight: one "planned" likely has it. */
export function thatHasStarlink(list: readonly ListedDoubt[]): string {
  const planes = list.map((d) => ({ ...d, planned: undefined }));
  const all = sharedDoubt(planes);
  if (all) return `that ${all} has Starlink`;
  const some = planes.map(doubtWord).find((word) => word !== null);
  return some ? `that has, or ${some} has, Starlink` : "that has Starlink";
}

/** After a flight a sentence names: " (not yet verified)", "" for a sure one. */
export function doubtNote(d: ListedDoubt): string {
  const word = doubtWord(d);
  return word ? ` (${word === "planned" ? "can change" : WHY[word]})` : "";
}

/** After a plane in plain text: ", probably: listed, not yet verified". */
export function doubtClause(d: ListedDoubt): string {
  const word = doubtWord(d);
  if (word === "planned") return `, planned, not certain: listed, ${WHY.likely}`;
  return word ? `, ${word}: listed, ${WHY[word]}` : "";
}

/** "likely have a Starlink plane assigned", or "have a Starlink plane planned":
 * the words around `have` for a sentence about all of these. */
export function planeAssigned(list: readonly ListedDoubt[], have: "has" | "have"): string {
  const all = sharedDoubt(list);
  return all === "planned"
    ? `${have} a Starlink plane planned`
    : `${all ? `${all} ` : ""}${have} a Starlink plane assigned`;
}

/** Under a list that marks planes with the word alone. */
export function doubtLegend(list: readonly ListedDoubt[]): string {
  return (Object.keys(WHY) as DoubtWord[])
    .filter((word) => list.some((d) => doubtWord(d) === word))
    .map((word) => `${capitalize(word)}: the plane is listed with Starlink, ${WHY[word]}.`)
    .join(" ");
}

/**
 * Words for a listed plane named beside others: a list of flights, a count, a
 * calendar entry. src/api/listed-doubt.ts decides which planes take one.
 * Browser bundles import it.
 */

import { capitalize, fmt } from "./format";

/** One key at most, and none on a plane we are sure of. */
export interface ListedDoubt {
  /** Our own checks could verify the plane and haven't. */
  probably?: true;
  /** Our list alone counts the plane, and no check can confirm it. */
  likely?: true;
}

type DoubtWord = "probably" | "likely";

/** A plane's own label where our list alone counts it, beside PROVIDER_LABEL's
 * "Probably Starlink (listed, not yet verified)". */
export const LIKELY_LABEL = "Likely Starlink (listed, not confirmed)";

const WHY: Record<DoubtWord, string> = {
  probably: "not yet verified",
  likely: "not confirmed",
};

export const doubtWord = (d: ListedDoubt): DoubtWord | null =>
  d.probably ? "probably" : d.likely ? "likely" : null;

/** The word a sentence about all of these takes: none while we are sure of one. */
export const sharedDoubt = (list: readonly ListedDoubt[]): DoubtWord | null =>
  list.every((d) => doubtWord(d) !== null) && list.length > 0 ? doubtWord(list[0]) : null;

/** After a count of these where the doubt is only some's: ", 2 of them likely". */
export function partDoubt(list: readonly ListedDoubt[]): string {
  const doubts = list.flatMap((d) => doubtWord(d) ?? []);
  return doubts.length > 0 && doubts.length < list.length
    ? `, ${fmt(doubts.length)} of them ${doubts[0]}`
    : "";
}

/** What a list of these planes is of: "that has Starlink", in doubt or in part. */
export function thatHasStarlink(list: readonly ListedDoubt[]): string {
  const all = sharedDoubt(list);
  if (all) return `that ${all} has Starlink`;
  const some = list.map(doubtWord).find((word) => word !== null);
  return some ? `that has, or ${some} has, Starlink` : "that has Starlink";
}

/** After a flight a sentence names: " (not yet verified)", "" for a sure one. */
export function doubtNote(d: ListedDoubt): string {
  const word = doubtWord(d);
  return word ? ` (${WHY[word]})` : "";
}

/** After a plane in plain text: ", probably: listed, not yet verified". */
export function doubtClause(d: ListedDoubt): string {
  const word = doubtWord(d);
  return word ? `, ${word}: listed, ${WHY[word]}` : "";
}

/** Under a list that marks planes with the word alone. */
export function doubtLegend(list: readonly ListedDoubt[]): string {
  return (Object.keys(WHY) as DoubtWord[])
    .filter((word) => list.some((d) => doubtWord(d) === word))
    .map((word) => `${capitalize(word)}: the plane is listed with Starlink, ${WHY[word]}.`)
    .join(" ");
}

/**
 * A planner leg's odds as its own flight page gives them. A leg on a plane
 * that is assigned and verified reads "Yes" on that page, so here it counts as
 * certain too, and an option's headline is read from the legs as shown. Where
 * too many such planes are swapped away the page says "planned" instead
 * (SURE_FROM), and here the leg shows the share that lasted. The planner's own
 * figures (joint_probability, expected_starlink_hours) keep the measured swap
 * allowance, and its ranking reads those. No JSX: the planner's browser bundle
 * imports it.
 */
import { SURE_FROM } from "./ui/format";

interface OddsLeg {
  probability: number;
  confirmed?: boolean;
  /** Its flight page says "Unlikely" in place of odds. */
  usual_plane?: unknown;
}

/** The leg's plane is assigned, verified and likely enough to stay. */
export const legReadsYes = (leg: OddsLeg): boolean =>
  leg.confirmed === true && leg.probability >= SURE_FROM;

/** A leg that reads "Unlikely" adds nothing to a trip's chance: its own odds
 * are not shown, and a headline that counted them could not be followed. */
export const shownLegProbability = (leg: OddsLeg): number =>
  legReadsYes(leg) ? 1 : leg.usual_plane ? 0 : leg.probability;

export const everyLegReadsYes = (legs: readonly OddsLeg[]): boolean =>
  legs.length > 0 && legs.every(legReadsYes);

/** Every leg on Starlink, from the legs as shown. */
export const shownJoint = (legs: readonly OddsLeg[]): number =>
  legs.reduce((p, l) => p * shownLegProbability(l), 1);

/** At least one leg on Starlink, from the legs as shown. */
export const shownAtLeastOne = (legs: readonly OddsLeg[]): number =>
  1 - legs.reduce((p, l) => p * (1 - shownLegProbability(l)), 1);

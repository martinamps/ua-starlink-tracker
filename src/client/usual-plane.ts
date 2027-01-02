/**
 * "Unlikely", in place of a flight's odds, where it nearly always gets a type
 * of which no plane has Starlink (usualPlaneWithout, src/scripts/starlink-predictor.ts).
 * The odds take in every plane that could stand in, so they read "about 23%"
 * over a list of seven 757s and a 737-900, and a reader who saw both believed
 * neither. One wording for the flight page, its re-check, the route page and
 * the planner. Never "No": now and then another type does fly it.
 */
export interface UsualPlane {
  /** Its types as a sentence names them, the one seen most first: "a 757 or A320". */
  plane: string;
  /** Departures counted, and those of them on these types. */
  seen: number;
  without: number;
  /** Where and since when: "from SFO to EWR in the last 28 days". */
  span: string;
  /** The date is far enough ahead for the plane to change by then. */
  may_change?: true;
}

export const UNLIKELY = "Unlikely";

/** The reason in a sentence, `flight` its subject: "UA2480 nearly always gets
 * a 757, and none of those has Starlink." */
export const usualPlaneWhy = (flight: string, usual: UsualPlane): string =>
  `${flight} nearly always gets ${usual.plane}, and none of those has Starlink.${usual.may_change ? " It could still get another plane." : ""}`;

/** What that rests on: "We saw 12 of its flights from SFO to EWR in the last 28
 * days, and 11 were on a 757." */
export function usualPlaneBasis(usual: UsualPlane): string {
  const { seen, without, span, plane } = usual;
  return `We saw ${seen} of its flights ${span}, and ${without === seen ? "all" : without} were on ${plane}.`;
}

/** The reason beside a list's or a leg's "Unlikely", where a sentence has no room. */
export const usualPlaneBrief = (usual: UsualPlane): string =>
  `nearly always ${usual.plane}, none with Starlink${usual.may_change ? ", but it could get another plane" : ""}`;

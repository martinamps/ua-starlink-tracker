/** A leg as an address names it: "origin=ORD&destination=IAD", an end that isn't
 * known left out, "" for the whole flight. The page, the check and the calendar
 * all read it. */
export function legQuery(leg?: { origin?: string; destination?: string }): string {
  const query = new URLSearchParams();
  if (leg?.origin) query.set("origin", leg.origin);
  if (leg?.destination) query.set("destination", leg.destination);
  return query.toString();
}

/** The flight's own page on this site, with its date and leg, where it has them. */
export function answerPath(c: { f: string; d?: string; o?: string; a?: string }): string {
  const query = legQuery({ origin: c.o, destination: c.a });
  // Joined at run time so the bundle holds no address template a crawler can
  // lift and request (see tailPagePath in flight-answer.ts).
  return `${["", "check-flight", ...[c.f, ...(c.d ? [c.d] : [])].map(encodeURIComponent)].join("/")}${query ? `?${query}` : ""}`;
}

/** The flight's own page on this site, with its date and leg. */
export function answerPath(c: { f: string; d: string; o?: string; a?: string }): string {
  const leg = new URLSearchParams();
  if (c.o) leg.set("origin", c.o);
  if (c.a) leg.set("destination", c.a);
  const query = leg.toString();
  // Joined at run time so the bundle holds no address template a crawler can
  // lift and request (see tailPagePath in flight-answer.ts).
  return `${["", "check-flight", encodeURIComponent(c.f), encodeURIComponent(c.d)].join("/")}${query ? `?${query}` : ""}`;
}

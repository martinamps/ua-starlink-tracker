/**
 * The sentences an estimate carries when the live assignment lookup did not
 * answer. They have no imports so the flight page's script can read them too:
 * the API's body has no other mark for "this is not a lookup's answer", and
 * the wire strings are a public contract that cannot grow one silently.
 */

/** The lookup was tried and failed: an outage, never "no assignment published". */
export const FR24_OUTAGE_NOTE =
  "We couldn't confirm the aircraft assignment right now — try again shortly.";
/** A request-path shed never reached FR24: nothing is down, we just didn't ask. */
export const FR24_SHED_NOTE = "Live assignment lookup is busy; showing our estimate.";
/** The same where the answer holds no estimate: a partner's number, say. */
export const FR24_SHED_BARE_NOTE = "Live assignment lookup is busy.";

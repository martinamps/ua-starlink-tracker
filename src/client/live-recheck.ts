/**
 * A dated flight page's live re-check: asking /api/check-flight once the page
 * is open, and deciding whether what came back may replace the answer sent.
 *
 * The page as sent may already name the plane, read back from the lookup log
 * with the time it was seen. When the API's own live lookup is shed or fails it
 * answers from that log too (read_back), or with odds where the log no longer
 * names a plane. Odds drawn over a plane we still hold would take back an
 * answer for no reason, so only a lookup that ran, or a later sighting than
 * the page's own, may replace a read-back answer. Odds the page lowered, no
 * Starlink plane being down to fly the flight, stand the same way until a
 * lookup has run; the answer of one that names no plane is as low, and brings
 * the reason in its message (unassignedNoteIn). A plane we saw the flight
 * leave on stands against any answer that names none.
 */
import { FR24_OUTAGE_NOTE, FR24_SHED_BARE_NOTE, FR24_SHED_NOTE } from "../api/lookup-notes";
import { type CheckFlightBody, isOff } from "./flight-answer";
import { ANSWER_TIMEOUT_MS, inTime } from "./timed-fetch";

/** Both fields are in every answer /api/check-flight gives (CLAUDE.md's contract). */
function isAnswer(body: unknown): body is CheckFlightBody {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (b.error) return false;
  return (typeof b.hasStarlink === "boolean" || b.hasStarlink === null) && Array.isArray(b.flights);
}

/**
 * The API's answer, or null when none came: the network failed, the request
 * timed out, the status was not a success, or the body was not an answer. A
 * null leaves the page as sent, whatever it was sent as.
 */
export async function fetchRecheck(
  url: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = (u, init) => fetch(u, init),
  timeoutMs = ANSWER_TIMEOUT_MS
): Promise<CheckFlightBody | null> {
  return inTime(
    async (signal) => {
      const res = await fetcher(url, { signal });
      if (!res.ok) return null;
      const body: unknown = await res.json();
      return isAnswer(body) ? body : null;
    },
    { timeoutMs }
  ).catch(() => null);
}

/** The API's estimate says its live lookup was shed or failed. */
export function lookupDidNotAnswer(body: CheckFlightBody): boolean {
  const message = body.message ?? "";
  return [FR24_SHED_NOTE, FR24_SHED_BARE_NOTE, FR24_OUTAGE_NOTE].some((n) => message.includes(n));
}

/**
 * Whether the answer sent stays on the page. Only a read-back answer (one
 * with a seen time) or lowered odds are held, and only against a lookup that
 * did not answer: a lookup that ran replaces it whatever it found, since a swap
 * is exactly what the re-check is for. The held answer keeps its seen time on the page.
 * But a leg we saw leave has its plane: a lookup that ran and names no aircraft
 * knows less, and odds for it would be for a flight already flown.
 */
export function sentAnswerStands(
  sent: { seenAt?: number; lowOddsNote?: string; leftOn?: string[] },
  body: CheckFlightBody
): boolean {
  if (body.read_back) return sent.seenAt !== undefined && body.read_back.seen_at <= sent.seenAt;
  if (sent.seenAt !== undefined && sent.leftOn?.length && body.hasStarlink === null) {
    return !isOff(body);
  }
  return (sent.seenAt !== undefined || !!sent.lowOddsNote) && lookupDidNotAnswer(body);
}

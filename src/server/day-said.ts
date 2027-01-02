/**
 * What the page of each day says, for the undated page's lines about days it
 * holds no plane for. The undated page once worked those lines out from its own
 * reading of our rows, and said "Not known yet" of a day whose own page had a
 * no from a stored look-up or the airline's count. Now a line repeats the
 * answer that the page it links to is sent with, so the two cannot differ.
 * From our own rows, like that page: no look-up is made.
 */
import {
  EACH_ROUTE,
  type NextFlightAsk,
  chanceWord,
  nextFlightAnswer,
} from "../client/next-flight";
import type { OpenLine } from "../components/check-flight/open-lines";
import type { DatedAnswer, DaySaid, UnheldDeparture } from "../components/check-flight/types";

export async function daySaid(
  lines: readonly OpenLine[],
  ask: (next: UnheldDeparture) => NextFlightAsk,
  datedPage: (next: UnheldDeparture) => Promise<DatedAnswer | undefined>,
  nowSec: number
): Promise<Record<string, DaySaid>> {
  const said: Record<string, DaySaid> = {};
  for (const { href, next } of lines) {
    const page = await datedPage(next);
    if (!page || page.body.error) continue;
    const { assignedLeg, dayLegs, leftOn, unseen, usualPlane, body } = page;
    const asked = { ...ask(next), assignedLeg, dayLegs, leftOn, unseen, usualPlane };
    const found = nextFlightAnswer(asked, body, nowSec);
    // Nothing under this line would tell the routes apart: it keeps its link.
    if (found?.word === EACH_ROUTE) continue;
    const word = found?.word ?? chanceWord(asked, body, nowSec);
    if (word) said[href] = { word, ...(found ? { found } : {}) };
  }
  return said;
}

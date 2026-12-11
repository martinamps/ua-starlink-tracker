// "How fast is the Wi-Fi?" as text, for llms.txt and MCP get_fleet_stats
// alike, from what /is-starlink-free#speed shows: our passengers' own median
// once it passes its gates (speed-check.ts), with the page's caveats, else
// others' published figures, each credited and dated.
import type { SpeedFigure } from "../server/speed-check";
import { publishedSpeedsAnswer } from "./published-speeds";
import { SPEED_FIGURE_CAVEATS, speedSentence } from "./speed-figure";

export interface SpeedAnswerInput {
  code: string;
  shortName: string;
  /** forAirline's figure: null below its gates. */
  ours: SpeedFigure | null;
  /** Whether this airline's passengers are offered the onboard speed check. */
  checkOffered: boolean;
  /** The host whose free page shows the full answer, where one serves it. */
  freePageHost: string | null;
  /** The host that offers the check, where the reader is on another site:
   * the box shows only on the airline's own, so "this site's" would send
   * them looking for it in the wrong place. */
  checkHost?: string | null;
}

/** Null where we hold neither our own figure nor a published one. */
export function speedAnswer(a: SpeedAnswerInput): string | null {
  const page = a.freePageHost ? `https://${a.freePageHost}/is-starlink-free#speed` : null;
  if (a.ours) {
    const full = page ? ` Full answer: ${page}` : "";
    return `${speedSentence(a.ours, `${a.shortName} Starlink planes`)} ${SPEED_FIGURE_CAVEATS}${full}`;
  }
  const published = publishedSpeedsAnswer(a.code);
  if (!published) return null;
  const check = !a.checkOffered
    ? ""
    : a.checkHost
      ? ` Passengers on a ${a.shortName} Starlink flight can run the opt-in speed check on ${a.checkHost} from the onboard box that site shows them; that site's own median replaces these figures once enough checks are in.`
      : ` Passengers on a ${a.shortName} Starlink flight can run this site's opt-in speed check from the onboard box it shows them; the site's own median replaces these figures once enough checks are in.`;
  const full = page ? ` Full answer: ${page} (each source linked)` : "";
  return `${published} These are others' published figures, not this site's measurements: say whose figure it is and when.${check}${full}`;
}

// Onboard speed checks as a page shows them: medians, with the count,
// planes and dates behind them. Only ever handed a figure that passed
// its gates (server/speed-check.ts speedFigure); below them a page shows
// nothing.
import type { SpeedFigure } from "../server/speed-check";
import { SPEED_WINDOW_DAYS } from "../server/speed-check";
import { LINK } from "./layout";
import { fmt, mbps, shortDate } from "./ui/format";

function dates(f: SpeedFigure): string {
  const from = shortDate(f.from);
  const to = shortDate(f.to);
  return from === to ? `on ${from}` : `from ${from} to ${to}`;
}

/** What the figure can't show, worded once for the page and for every
 * answer that quotes the figure (speed-answer.ts). */
export const SPEED_FIGURE_CAVEATS = `We can't confirm the sender was on board, or tell senders apart, so a few people sending checks could sway this figure or make it up. Medians over the last ${SPEED_WINDOW_DAYS} days, timed to our own server: a speed test against a nearer server can read higher.`;

/** The figure in one sentence, for the page and its tests alike. */
export function speedSentence(f: SpeedFigure, subject: string): string {
  const planes = `${fmt(f.planes)} ${f.planes === 1 ? "plane" : "planes"}`;
  return `Speed checks sent from our onboard box for flights our schedule had on ${subject} read a median ${mbps(f.downMbps)} download and a ${fmt(f.rttMs)} ms round trip to our server: ${fmt(f.samples)} checks on ${planes}, ${dates(f)}.`;
}

export function SpeedFigureLine({
  figure,
  subject,
  methodHref,
  className = "",
}: {
  figure: SpeedFigure;
  subject: string;
  /** The method page's account of the check, where this host serves it. */
  methodHref: string | null;
  className?: string;
}) {
  return (
    <div id="onboard-speed" className={className}>
      <p className="text-sm leading-relaxed text-secondary">{speedSentence(figure, subject)}</p>{" "}
      <p className="mt-1 text-xs text-muted text-pretty">
        Each check was sent with the button in our onboard box, from a Starlink connection, for a
        flight our schedule had on a Starlink plane. {SPEED_FIGURE_CAVEATS}
        {methodHref && (
          <>
            {" "}
            <a href={methodHref} className={LINK}>
              How the check works
            </a>
          </>
        )}
      </p>
    </div>
  );
}

// Passengers' onboard speed checks as a page shows them: medians, with the
// count, planes and dates behind them. Only ever handed a figure that passed
// its sample gate (server/speed-check.ts speedFigure); below it a page shows
// nothing.
import type { SpeedFigure } from "../server/speed-check";
import { SPEED_WINDOW_DAYS } from "../server/speed-check";
import { LINK } from "./layout";
import { fmt, shortDate } from "./ui/format";

/** "48 Mbps"; one decimal under 10. */
const mbps = (v: number) => `${fmt(v, v < 10 ? 1 : 0)} Mbps`;

function dates(f: SpeedFigure): string {
  const from = shortDate(f.from);
  const to = shortDate(f.to);
  return from === to ? `on ${from}` : `from ${from} to ${to}`;
}

/** The figure in one sentence, for the page and its tests alike. */
export function speedSentence(f: SpeedFigure, subject: string): string {
  const planes = `${fmt(f.planes)} ${f.planes === 1 ? "plane" : "planes"}`;
  return `Passengers' own speed checks on ${subject} read a median ${mbps(f.downMbps)} download and a ${fmt(f.rttMs)} ms round trip to our server: ${fmt(f.samples)} checks on ${planes}, ${dates(f)}.`;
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
        Each check is one a passenger ran from their seat, on the plane's Starlink, with the button
        in our onboard box. Medians over the last {SPEED_WINDOW_DAYS} days, timed to our own server:
        a speed test against a nearer server can read higher.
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

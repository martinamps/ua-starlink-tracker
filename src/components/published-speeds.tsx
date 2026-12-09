// Speeds others have published, shown where our passengers' own speed
// checks go until those pass their gates (speed-figure.tsx). Every figure is
// credited to whoever published it, with its date and the page we read.
import {
  type PublishedReading,
  type PublishedSpeed,
  publishedSpeeds,
} from "../airlines/published-speeds";
import { LINK } from "./layout";
import { capitalize, fmt, longDate } from "./ui/format";

/** "319.99 Mbps", "above 200 Mbps": the figure as precise as its source. */
function reading(r: PublishedReading): string {
  const n = `${fmt(r.mbps, 2)} Mbps`;
  return r.bound ? `${r.bound} ${n}` : n;
}

/** One entry as one sentence, for the page and its tests alike. */
export function publishedSpeedSentence(p: PublishedSpeed): string {
  if (p.kind === "claim") {
    return `${p.who} said passengers ${p.context} can expect Wi-Fi speeds of ${reading(p.down)}.`;
  }
  const up = p.up ? ` and ${reading(p.up)} upload` : "";
  const verb = p.kind === "median" ? "found a median" : "read";
  return `${p.who} ${verb} ${reading(p.down)} download${up} ${p.context}.`;
}

function SourceStamp({ p }: { p: PublishedSpeed }) {
  return (
    <span className="block text-xs text-muted">
      {p.dateIs === "measured" ? "Measured" : "Published"}{" "}
      <time dateTime={p.date} className="tabular-nums">
        {longDate(p.date)}
      </time>
      {" · "}
      {p.source.reportedBy ? `${p.who}'s figure, as reported in ` : ""}
      <a href={p.source.url} target="_blank" rel="noopener noreferrer" className={LINK}>
        {p.source.label}
      </a>
    </span>
  );
}

/** Others' published speeds for an airline, or nothing where none are held. */
export function PublishedSpeedsNote({
  code,
  className = "",
}: {
  code: string;
  className?: string;
}) {
  const speeds = publishedSpeeds(code);
  if (speeds.length === 0) return null;
  return (
    <div id="published-speeds" className={className}>
      <p className="text-sm leading-relaxed text-secondary">
        Our passengers' own speed checks show here once there are enough of them. Until then, these
        are figures others have published, not our measurements:
      </p>
      <ul className="mt-2 space-y-2 text-sm leading-relaxed text-secondary">
        {speeds.map((p) => (
          <li key={p.source.url}>
            {publishedSpeedSentence(p)} <SourceStamp p={p} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The home FAQ's answer to "how fast": who said what, and when, newest
 * first, in two sentences at most. The page that shows them lists each with
 * its context and link. Null where none are held. */
export function publishedSpeedsAnswer(code: string): string | null {
  const speeds = publishedSpeeds(code);
  if (speeds.length === 0) return null;
  const when = (p: PublishedSpeed) =>
    `${p.source.reportedBy ? `per ${p.source.reportedBy}, ` : ""}${p.dateIs} ${longDate(p.date)}`;
  const median = speeds.find((p) => p.kind === "median");
  const lead = median ? `${publishedSpeedSentence(median).slice(0, -1)} (${when(median)}).` : "";
  const parts = speeds
    .filter((p) => p !== median)
    .map((p) =>
      p.kind === "claim"
        ? `${p.who} said to expect ${reading(p.down)} ${p.context} (${when(p)})`
        : `${p.who} read ${reading(p.down)} download ${p.mediaFlight ? "on a media flight" : "in a test"} (${when(p)})`
    );
  const tail = parts.length > 0 ? ` ${capitalize(joinList(parts))}.` : "";
  return `${lead}${tail}`.trim();
}

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

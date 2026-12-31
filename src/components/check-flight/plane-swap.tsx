import { airportCityWithCode, routePairLabel } from "../../utils/airport-places";
import { Panel } from "../layout";
import { zonedDeparture } from "../ui/format";
import { Pill, type Tone } from "../ui/tone";
import type { PlaneSwap } from "./types";

const CHANGE_PILL: Record<"gained" | "lost", { tone: Tone; label: string }> = {
  gained: { tone: "success", label: "Starlink gained" },
  lost: { tone: "danger", label: "Starlink lost" },
};

/** Every comparison is between the first plane and the current one, as the pill's.
 * The answer card already carries the page's one "can be swapped" caveat. */
function sameLine(swap: PlaneSwap): string | null {
  if (swap.change !== "same") return null;
  const { from, to } = swap;
  const side = swap.probably ?? swap.likely;
  const word = swap.probably ? "probably" : "likely";
  if (!swap.toStarlink) return `Neither ${from} nor ${to} has Starlink.`;
  if (side === "from") return `${to} has Starlink, and ${from} ${word} does.`;
  if (side === "to") return `${from} has Starlink, and ${to} ${word} does.`;
  return `Both ${from} and ${to} ${side ? `${word} ` : ""}have Starlink.`;
}

/** Every plane in the order the log saw them, the current one last: "N1 first.
 * We first saw N2 on it …", or "N1 first, then N2, then N3, which we first saw
 * on it …", so the list never reads as if the flight ended on a middle plane. */
function sequence(swap: PlaneSwap, seen: string): string {
  const { from, between, to } = swap;
  if (between.length === 0) return `${from} first. We first saw ${to} on it ${seen}`;
  return `${[`${from} first`, ...between, to].join(", then ")}, which we first saw on it ${seen}`;
}

/** "This departure", or on a flight of several legs the leg the swap was on:
 * "The Chicago (ORD) to Denver (DEN) leg". */
function subject(swap: PlaneSwap): string {
  const { leg } = swap;
  if (!leg) return "This departure";
  return leg.arr
    ? `The ${routePairLabel(leg.dep, leg.arr)} leg`
    : `The leg from ${airportCityWithCode(leg.dep)}`;
}

/** One short note beside the answer: the aircraft our log saw change on this
 * departure. A second leg's note takes its own id, so no two share one. */
export function PlaneSwapNote({
  swap,
  id = "plane-swap",
  below = false,
}: {
  swap: PlaneSwap;
  id?: string;
  /** Under the answer card instead of over it. */
  below?: boolean;
}) {
  const pill = swap.change === "gained" || swap.change === "lost" ? CHANGE_PILL[swap.change] : null;
  const same = sameLine(swap);
  return (
    <Panel pad="sm" id={id} className={`${below ? "mt-3" : "mb-3"} text-sm`}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-secondary">
        <span className="font-semibold text-primary">Plane changed</span>
        {pill &&
          (swap.probably || swap.likely ? (
            <Pill tone="info">{`${pill.label}, ${swap.probably ? "probably" : "likely"}`}</Pill>
          ) : (
            <Pill tone={pill.tone}>{pill.label}</Pill>
          ))}
      </p>
      <p className="mt-1 text-secondary text-pretty">
        {`${subject(swap)} had ${sequence(swap, zonedDeparture(swap.seenAt, swap.zone).full)}.`}
        {same ? ` ${same}` : ""}
      </p>
    </Panel>
  );
}

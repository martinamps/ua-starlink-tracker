import { formatFactDate } from "../airlines/rollout-facts";
import type { OwnResult } from "../airlines/targets";

/** Closes a target's source line with where the airline gave its own figure for
 * the target's day, or with `since` what it has said after it: the line's first
 * source is the target's, and is older. */
export const OwnResultSource = ({
  airline,
  own,
  since = false,
}: { airline: string; own: OwnResult; since?: boolean }) => (
  <>
    {" "}
    · {since ? `${airline} since` : `${airline}'s figure for the day`}:{" "}
    {formatFactDate(own.statedOn)} ·{" "}
    <a
      href={own.source.url}
      target="_blank"
      rel="noopener noreferrer"
      className="underline decoration-dotted underline-offset-2 hover:text-accent"
    >
      {own.source.title}
    </a>
  </>
);

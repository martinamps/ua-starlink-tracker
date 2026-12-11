/**
 * The box at the top of /fleet: a tail, an aircraft type or a flight number,
 * answered by the server (src/server/fleet-search.ts). A plain GET form, so it
 * works with no script; a single match never comes back here (it is a
 * redirect), so what renders below the box is a short list or "nothing
 * matches".
 */
import type { FleetSearchResult } from "../../server/fleet-search";
import { FLEET_QUERY_MAX } from "../../server/fleet-search";
import { FIELD_CLASS } from "../flight-search-form";
import { Chip, LINK, PANEL, SECTION_WIDE, buttonClass } from "../layout";
import { fmt } from "../ui/format";

export const FLEET_SEARCH_ID = "find";

const KIND_WORD = { tail: "Aircraft", type: "Type", flight: "Flight" } as const;

const andList = (xs: readonly string[]) =>
  xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** Types the query names that sit in the by-type list with no page of their
 * own. A site that has no type pages at all (the hub) promises none. */
function inListLine(listed: readonly string[], also: boolean, typePages: boolean): string {
  const one = listed.length === 1;
  const where = `${andList(listed)} ${one ? "is" : "are"}${also ? " also" : ""} in “Starlink by aircraft type” below`;
  return typePages ? `${where}, with no page of ${one ? "its" : "their"} own yet.` : `${where}.`;
}

function Answer({
  result,
  examples,
  typePages,
}: {
  result: FleetSearchResult;
  examples: string[];
  typePages: boolean;
}) {
  if (result.kind === "go") return null;
  if (result.kind === "list") {
    const typesOnly = result.hits.every((h) => h.kind === "type");
    return (
      <div id="fleet-search-result" className="mt-4 text-sm text-secondary">
        <p className="mb-2">
          {result.partial
            ? result.total > result.hits.length
              ? `The first ${fmt(result.hits.length)} of ${fmt(result.total)} aircraft whose tail starts with “${result.query}”:`
              : `Aircraft whose tail starts with “${result.query}”:`
            : typesOnly
              ? `Aircraft types that match “${result.query}”:`
              : `“${result.query}” could be more than one thing:`}
        </p>{" "}
        <ul className="flex flex-wrap gap-2">
          {result.hits.map((h) => (
            <li key={h.href}>
              <Chip href={h.href}>
                {result.partial || typesOnly ? h.label : `${KIND_WORD[h.kind]}: ${h.label}`}
              </Chip>
            </li>
          ))}
        </ul>
        {result.listed && (
          <>
            {" "}
            <p className="mt-2">{inListLine(result.listed, true, typePages)}</p>
          </>
        )}
      </div>
    );
  }
  if (result.reason === "listed_only") {
    return (
      <p id="fleet-search-result" className="mt-4 text-sm text-secondary">
        {inListLine(result.listed, false, typePages)}
      </p>
    );
  }
  const tryLine = examples.length ? ` Try ${examples.join(", ")}.` : "";
  // A search that found nothing, for the page's count (client/fleet-steps.ts);
  // an empty box looked for nothing.
  const missed = result.reason !== "empty";
  return (
    <p
      id="fleet-search-result"
      data-miss={missed ? "" : undefined}
      className="mt-4 text-sm text-secondary"
    >
      {result.reason === "empty"
        ? `Type a tail number, an aircraft type or a flight number.${tryLine}`
        : result.reason === "too_long"
          ? `That is longer than any tail, type or flight number.${tryLine}`
          : `Nothing on this site matches “${result.query}”: no tail, aircraft type or flight number we know.${tryLine}`}
    </p>
  );
}

export function FleetSearch({
  result,
  examples,
  placeholder,
  value,
  registryHref,
  typePages,
}: {
  result: FleetSearchResult | null;
  /** Real values this site answers for, shown as a hint after a miss. */
  examples: string[];
  placeholder: string;
  /** The query as typed, refilled after a list or a miss. */
  value?: string;
  /** The registry's anchor, for a visitor who would rather scroll. */
  registryHref: string | null;
  /** Whether this site serves any type page. */
  typePages: boolean;
}) {
  return (
    <section id={FLEET_SEARCH_ID} className={SECTION_WIDE}>
      <div className={PANEL}>
        <form method="GET" action="/fleet" className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1 min-w-0">
            <label htmlFor="fleet-q" className="mb-1 block text-xs text-muted">
              Find an aircraft, a type or a flight
            </label>
            <input
              type="search"
              id="fleet-q"
              name="q"
              defaultValue={value}
              placeholder={placeholder}
              maxLength={FLEET_QUERY_MAX}
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
              className={`${FIELD_CLASS} font-mono`}
            />
          </div>{" "}
          <button type="submit" className={`${buttonClass()} min-h-11`}>
            Find
          </button>
        </form>{" "}
        {result && <Answer result={result} examples={examples} typePages={typePages} />}{" "}
        {registryHref && (
          <p className="mt-3 text-xs text-muted">
            Or{" "}
            <a href={registryHref} className={LINK}>
              jump to the full tail registry
            </a>
            .
          </p>
        )}
      </div>
    </section>
  );
}

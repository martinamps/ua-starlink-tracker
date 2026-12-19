/**
 * The box at the top of /fleet: a tail, an aircraft type, a flight number, a
 * route or an airport, answered by the server (src/server/fleet-search.ts). A plain GET form, so it
 * works with no script; a single match never comes back here (it is a
 * redirect), so what renders below the box is a short list or "nothing
 * matches".
 */
import type { FleetSearchResult } from "../../server/fleet-search";
import { FLEET_QUERY_MAX } from "../../server/fleet-search";
import { FIELD_CLASS } from "../flight-search-form";
import { Chip, LINK, PANEL, SECTION_WIDE, buttonClass } from "../layout";
import { fmt } from "../ui/format";
import { familyLabel } from "./type-bars";

export const FLEET_SEARCH_ID = "find";

const KIND_WORD = { tail: "Aircraft", type: "Type", flight: "Flight", airport: "Airport" } as const;

const andList = (xs: readonly string[]) =>
  xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** Types the query names that sit in the by-type list with no page of their
 * own. A site that has no type pages at all (the hub) promises none. */
function inListLine(listed: readonly string[], also: boolean, typePages: boolean): string {
  const one = listed.length === 1;
  const where = `${andList(listed)} ${one ? "is" : "are"}${also ? " also" : ""} in “Starlink by aircraft type” below`;
  return typePages ? `${where}, with no page of ${one ? "its" : "their"} own yet.` : `${where}.`;
}

/** A route or an airport the box read, with no answer on this site. */
function placeLine(place: "route" | "airport", codes: string[], airline: string | null): string {
  const [a, b] = codes;
  if (place === "route") {
    return airline
      ? `We have no ${airline} flights on record between ${a} and ${b}.`
      : `No airline we track has a flight on record between ${a} and ${b}.`;
  }
  return airline
    ? `We have no ${airline} departures on record from ${a}.`
    : `${a} is an airport. Type a flight number, a tail or a route, like ${a}-${a === "JFK" ? "LAX" : "JFK"}.`;
}

/** The hub's list: whose planes it holds, and where every other airline is. */
export interface HubListScope {
  /** The airlines its list holds planes of, by short name. */
  covers: string[];
  /** Their flight codes (UA, AS), for a number typed without one. */
  codes: string[];
  airlinesHref: string;
}

/** On the hub, after a miss: what its list holds, and where the rest are. */
function HubElsewhere({ hub }: { hub: HubListScope }) {
  const holds = hub.covers.length ? ` This list holds ${andList(hub.covers)} planes.` : "";
  return (
    <>
      {holds} Every other airline’s Starlink is on its page under{" "}
      <a href={hub.airlinesHref} className={LINK}>
        Airlines
      </a>
      .
    </>
  );
}

function Answer({
  result,
  examples,
  typePages,
  airline,
  hub,
}: {
  result: FleetSearchResult;
  examples: string[];
  typePages: boolean;
  airline: string | null;
  hub: HubListScope | null;
}) {
  if (result.kind === "go") return null;
  if (result.kind === "list") {
    const typesOnly = result.hits.every((h) => h.kind === "type");
    if (result.airport) {
      return (
        <div id="fleet-search-result" className="mt-4 text-sm text-secondary">
          <p className="mb-2">{`Departures from ${result.airport}, on each airline’s own site:`}</p>{" "}
          <ul className="flex flex-wrap gap-2">
            {result.hits.map((h) => (
              <li key={h.href}>
                <Chip href={h.href}>{h.label}</Chip>
              </li>
            ))}
          </ul>
        </div>
      );
    }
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
  if (result.reason === "place") {
    return (
      <p id="fleet-search-result" data-miss="" className="mt-4 text-sm text-secondary">
        {placeLine(result.place, result.codes, airline)}
      </p>
    );
  }
  if (result.reason === "ship") {
    return (
      <p id="fleet-search-result" data-miss="" className="mt-4 text-sm text-secondary">
        {`No ${airline ? `${airline} ` : ""}plane we track carries ship number ${result.ship}. Flight trackers such as FlightAware show each flight's tail number, which starts with N: type that here.`}
      </p>
    );
  }
  if (result.reason === "unlisted_type") {
    return (
      <p id="fleet-search-result" data-miss="" className="mt-4 text-sm text-secondary">
        {`No ${familyLabel(result.family)} is on this list.`}
        {hub && <HubElsewhere hub={hub} />}
      </p>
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
  // Digits alone are a flight of any airline on the hub: say to add the code.
  if (hub && result.reason === "no_match" && /^\d{1,4}$/.test(result.query) && hub.codes.length) {
    const codes = hub.codes.map((c) => `${c}${result.query}`);
    return (
      <p id="fleet-search-result" data-miss="" className="mt-4 text-sm text-secondary">
        {`“${result.query}” could be a flight of any airline: type it with the airline’s code, like ${andList(codes).replace(/ and /, " or ")}.`}
      </p>
    );
  }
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
        ? `Type a tail number, an aircraft type, a flight number or a route.${tryLine}`
        : result.reason === "too_long"
          ? `That is longer than any tail, type or flight number.${tryLine}`
          : hub
            ? `Nothing on this site matches “${result.query}”: no tail, aircraft type, flight number, route, airport or airline we know.${tryLine}`
            : `Nothing on this site matches “${result.query}”: no tail, aircraft type, flight number, route or airport we know.${tryLine}`}
      {hub && result.reason === "no_match" && <HubElsewhere hub={hub} />}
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
  airline = null,
  hub = null,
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
  /** The site's airline, by its short name; null on the hub. */
  airline?: string | null;
  /** The hub's list scope; null on an airline's site. */
  hub?: HubListScope | null;
}) {
  return (
    <section id={FLEET_SEARCH_ID} className={SECTION_WIDE}>
      <div className={PANEL}>
        <form method="GET" action="/fleet" className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1 min-w-0">
            <label htmlFor="fleet-q" className="mb-1 block text-xs text-muted">
              Find an aircraft, a type, a flight or a route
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
        {result && (
          <Answer
            result={result}
            examples={examples}
            typePages={typePages}
            airline={airline}
            hub={hub}
          />
        )}{" "}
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

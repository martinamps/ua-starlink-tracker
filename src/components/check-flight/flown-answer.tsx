import { aircraftName } from "../../airlines/aircraft-families";
import { cancelledClause, cancelledKinds } from "../../client/flight-answer";
import { routePairLabel } from "../../utils/airport-places";
import { LINK, Panel } from "../layout";
import { fmt, longDate, monthDay, zonedDeparture } from "../ui/format";
import { Pill } from "../ui/tone";
import { PlaneSwapNote } from "./plane-swap";
import type { FlownAnswer, FlownDeparture } from "./types";

/**
 * A past flight, told from our stored rows. Every sentence is about the
 * aircraft we saw assigned; none says the service worked or failed on board,
 * which nothing we store can show.
 */

/**
 * What one departure's rows let us say. "yes"/"no" need all three: the plane
 * still assigned close to departure, its flag read on the flight's day, and a
 * flag at all. "assigned_*" is the same plane last seen hours before leaving;
 * "undated" a plane whose flag was read at another time, which says nothing
 * of the flight's day.
 */
export type FlownVerdict =
  | "yes"
  | "no"
  | "assigned_yes"
  | "assigned_no"
  | "unknown"
  | "undated"
  | "unconfirmed";

export function flownVerdict(d: FlownDeparture): FlownVerdict {
  if (!d.confirmed) return "unconfirmed";
  if (!d.starlinkAsOfFlight) return "undated";
  if (d.starlink === null) return "unknown";
  if (d.near && d.left) return d.starlink ? "yes" : "no";
  return d.starlink ? "assigned_yes" : "assigned_no";
}

/** The clause of one departure: a listed plane we never verified takes
 * "probably", and one on our list alone "likely", as before it left. */
function clause(d: FlownDeparture, form: "joined" | "apart"): string {
  const said = CLAUSE[flownVerdict(d)][form];
  const doubt = d.probably ? "probably" : d.likely ? "likely" : null;
  return doubt
    ? said.replace(/^( ?)(had|was assigned) a Starlink/, `$1${doubt} $2 a Starlink`)
    : said;
}

/** One departure's answer as a clause, after the flight or the leg it is of. */
const CLAUSE: Record<FlownVerdict, { joined: string; apart: string }> = {
  yes: { joined: " had a Starlink plane", apart: "had a Starlink plane" },
  no: { joined: " did not have a Starlink plane", apart: "did not have a Starlink plane" },
  assigned_yes: {
    joined: " was assigned a Starlink plane",
    apart: "was assigned a Starlink plane",
  },
  assigned_no: {
    joined: " was assigned a plane without Starlink",
    apart: "was assigned a plane without Starlink",
  },
  unknown: {
    joined: ": we know the plane, not its Wi-Fi",
    apart: "we know the plane, not its Wi-Fi",
  },
  undated: {
    joined: ": we know the plane, not its Wi-Fi that day",
    apart: "we know the plane, not its Wi-Fi that day",
  },
  unconfirmed: { joined: "", apart: "we can't confirm which plane flew it" },
};

/** The page's answer in one plain sentence: the card's heading, and the
 * search snippet's opening. */
export function flownHeadline(flown: FlownAnswer, nowSec: number): string {
  const day = monthDay(flown.date, nowSec);
  const on = `${flown.flightNumber} on ${day}`;
  if (flown.every) return `Every aircraft that flies ${flown.flightNumber} has Starlink`;
  if (flown.state === "unknown_number") return `We have never seen ${flown.flightNumber}`;
  if (flown.state === "before_records") {
    return `${on} is before our aircraft records begin`;
  }
  if (flown.state === "none") {
    return `No aircraft on record for ${flown.leg ? `${flown.flightNumber} ${flown.leg.asked} on ${day}` : on}`;
  }
  const [only] = flown.departures;
  if (flown.departures.length > 1 || !only) {
    return `${on}: ${fmt(flown.departures.length)} departures on record`;
  }
  // With another leg on the day, a headline without its route reads as the
  // whole flight to a traveller on that other leg.
  const leg =
    (flown.unheld?.length || flown.cancelled?.length) && only.destination
      ? `${flown.flightNumber} ${only.origin} → ${only.destination} on ${day}`
      : on;
  const verdict = flownVerdict(only);
  if (verdict === "unconfirmed") return `We can't confirm which plane flew ${leg}`;
  return `${leg}${clause(only, "joined")}`;
}

function legNames(legs: readonly { origin: string; destination: string }[]): string {
  const names = legs.map((l) => `${l.origin} → ${l.destination}`);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The legs the day had that were listed as cancelled, in one sentence. */
export function cancelledLine(flown: FlownAnswer): string | null {
  const legs = flown.cancelled ?? [];
  if (flown.state !== "record" || legs.length === 0) return null;
  const said = cancelledKinds(legs).map(
    (kind) =>
      `the ${legNames(kind)} ${kind.length === 1 ? "leg" : "legs"} ${cancelledClause(kind, true)}`
  );
  return `${said.join(" and ").replace("the", "The")} that day.`;
}

/** The legs the day had that we hold no aircraft for, in one sentence. */
export function unheldLine(flown: FlownAnswer): string | null {
  const legs = flown.unheld ?? [];
  if (flown.state !== "record" || legs.length === 0) return null;
  return `${flown.flightNumber} may also have flown ${legNames(legs)} that day. We hold no aircraft for ${legs.length === 1 ? "that leg" : "those legs"}.`;
}

/** Beside a leg we hold nothing of: the day's other legs are other flights. */
function otherLegsLine(flown: FlownAnswer): string | null {
  const legs = flown.leg?.others ?? [];
  if (legs.length === 0) return null;
  const names = legs.map((l) =>
    l.destination ? `${l.origin} → ${l.destination}` : `from ${l.origin}`
  );
  const held = `We do hold an aircraft for ${flown.flightNumber} ${names.join(" and ")} that day, but that is another flight under the same number.`;
  return flown.leg?.doubtful
    ? `${held} Flight numbers often move to other routes, so ${flown.flightNumber} may not have flown ${flown.leg.asked} that day.`
    : held;
}

/** Why a yes for any plane names none. */
function everyLine(flown: FlownAnswer, nowSec: number): string | null {
  return flown.every
    ? `We can't confirm which one flew it on ${monthDay(flown.date, nowSec)}.`
    : null;
}

const typed = (d: FlownDeparture) => (d.aircraft ? ` (${aircraftName(d.aircraft)})` : "");

function listedAs(d: FlownDeparture): string {
  if (!d.starlink) return "not a Starlink plane by our records that day";
  if (d.probably) return "listed with Starlink, not verified by our checks";
  return d.likely
    ? "on our list of Starlink planes, not confirmed"
    : "a verified Starlink aircraft";
}

/**
 * The page's answer as one paragraph, for the answers that are text: the
 * flight APIs and the assistants' tool. Only a plane that flew it is named:
 * one last seen hours before, or on a flight not known to have left, is not.
 */
export function flownText(flown: FlownAnswer, nowSec: number): string {
  const several = flown.departures.length > 1;
  const legs = flown.departures.flatMap((d) => {
    const verdict = flownVerdict(d);
    const plane =
      verdict === "yes" || verdict === "no"
        ? `Last aircraft we saw assigned: ${d.tail}${typed(d)}, ${listedAs(d)}.`
        : null;
    if (!several) return plane ?? [];
    const route = d.destination ? `${d.origin} → ${d.destination}` : `From ${d.origin}`;
    return `${route}: ${clause(d, "apart")}.${plane ? ` ${plane}` : ""}`;
  });
  return [
    `${flownHeadline(flown, nowSec)}.`,
    everyLine(flown, nowSec),
    ...legs,
    otherLegsLine(flown),
    cancelledLine(flown),
    unheldLine(flown),
  ]
    .filter(Boolean)
    .join(" ");
}

/** The answer as one word: a departure's verdict, "mixed" where the day's
 * departures differ, else why no record tells it. */
export type FlownOutcome =
  | FlownVerdict
  | Exclude<FlownAnswer["state"], "record">
  | "every_plane"
  | "mixed";

export function flownOutcome(flown: FlownAnswer): FlownOutcome {
  if (flown.every) return "every_plane";
  if (flown.state !== "record") return flown.state;
  const [first, ...rest] = new Set(flown.departures.map(flownVerdict));
  return rest.length > 0 ? "mixed" : first;
}

/** The one aircraft a single-departure record names, for a description. */
export function flownPlaneLine(flown: FlownAnswer): string | null {
  const [only] = flown.departures;
  if (flown.state !== "record" || flown.departures.length !== 1 || !only) return null;
  return `Last aircraft we saw assigned: ${only.tail}${typed(only)}.`;
}

/** "5 hours 30 minutes": whole minutes, rounded up, so a gap just over a cut
 * (two hours, six) never prints as the cut itself and two sides of one never
 * show the same figure. */
function hoursMinutes(sec: number): string {
  const total = Math.ceil(sec / 60);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  const parts = [
    hours > 0 ? `${fmt(hours)} ${hours === 1 ? "hour" : "hours"}` : null,
    minutes > 0 ? `${fmt(minutes)} ${minutes === 1 ? "minute" : "minutes"}` : null,
  ].filter(Boolean);
  return parts.join(" ");
}

/** How long before the scheduled departure we last saw the aircraft assigned;
 * null for a sighting at or after it, or a departure with no time. */
function gapBefore(d: FlownDeparture): string | null {
  if (d.departure === null) return null;
  const before = d.departure - d.lastSeen;
  if (before <= 0) return null;
  if (before < 24 * 3600) return hoursMinutes(before);
  const hours = Math.round(before / 3600);
  if (hours < 48) return `about ${fmt(hours)} hours`;
  return `about ${fmt(Math.round(hours / 24))} days`;
}

function seenGap(d: FlownDeparture): string | null {
  if (d.departure === null) return null;
  const gap = gapBefore(d);
  return gap ? `${gap} before the scheduled departure` : "after the scheduled departure time";
}

type FlagKey = "yes" | "no" | "unknown";

const STATUS: Record<FlagKey, string> = {
  yes: "On our Starlink list that day",
  no: "Not a Starlink plane by our records that day",
  unknown: "We had no Wi-Fi record for this aircraft that day",
};

/** The same three, for a flag read at another time than the flight's day. */
const STATUS_READ_LATER: Record<FlagKey, string> = {
  yes: "On our Starlink list",
  no: "Not a Starlink plane by our records",
  unknown: "No Wi-Fi record for this aircraft",
};

const flagKey = (d: FlownDeparture): FlagKey =>
  d.starlink === null ? "unknown" : d.starlink ? "yes" : "no";

/** The Starlink row: what the flag said, and when it was read if that was
 * not the flight's day. Then the one date we keep for the plane's listing. */
function statusText(d: FlownDeparture, flightDate: string): string {
  if (d.starlinkTakenBack) {
    const on = d.starlinkTakenBack.on;
    const counted = d.starlinkAsOfFlight
      ? "Counted as Starlink that day"
      : `Counted as Starlink when we read it on ${zonedDeparture(d.starlinkReadAt, d.zone).full}`;
    return `${counted}, on the community fleet sheet's listing and our flight data showing it leave the installation line. That count was taken back${on ? ` on ${longDate(on)}` : ""}, so we can't say whether this flight had Starlink.`;
  }
  const key = flagKey(d);
  const unverified = d.probably ? ", not verified" : d.likely ? ", not confirmed" : "";
  const listed = d.listedSince
    ? ` We found this aircraft on a Starlink list on ${longDate(d.listedSince) ?? d.listedSince}${d.listedSince > flightDate ? ", after the flight" : ""}.`
    : "";
  if (d.starlinkAsOfFlight) return `${STATUS[key]}${unverified}${listed ? "." : ""}${listed}`;
  const read = zonedDeparture(d.starlinkReadAt, d.zone).full;
  const when =
    d.departure !== null && d.starlinkReadAt > d.departure
      ? "after this flight's scheduled departure"
      : "more than a day before this flight";
  return `${STATUS_READ_LATER[key]}${unverified} when we read it on ${read}, ${when}. We hold no reading of it from the flight's day.${listed}`;
}

// The value takes its own line under the label once the two no longer fit
// side by side (large text on a phone): a fixed label column beside a pill
// that can't shrink pushed the panel wider than the screen.
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <div className="flex flex-wrap gap-x-3">
        <dt className="w-24 shrink-0 text-muted">{label}</dt>{" "}
        <dd className="min-w-0 flex-1 basis-32 text-secondary">{children}</dd>
      </div>{" "}
    </>
  );
}

/** What the last sighting does and does not show about who flew the flight. */
function certainty(d: FlownDeparture): string {
  if (d.withdrawn) {
    return "A later check of this flight no longer showed that aircraft on it, so another aircraft may have flown it.";
  }
  if (!d.confirmed) {
    return "That is too long before departure for us to say it flew the flight. Another aircraft may have.";
  }
  const only = d.swap ? "" : "It is the only aircraft we saw assigned to this departure. ";
  if (!d.left) {
    return `${only}We haven't seen yet that this flight left, and one running late can still change planes.`;
  }
  const near = "That is as near as our records get to which plane flew.";
  const gap = gapBefore(d);
  if (!gap) {
    return `${only}It was still the assigned aircraft when we last looked, after the scheduled departure time. ${near}`;
  }
  if (d.near) return `${only}It was still the assigned aircraft close to departure. ${near}`;
  return `${only}We did not see this flight again in the ${gap} before departure, so a change of aircraft in that time would not show here.`;
}

function DeparturePanel({
  flown,
  departure: d,
  heading,
}: {
  flown: FlownAnswer;
  departure: FlownDeparture;
  heading: string;
}) {
  const verdict = flownVerdict(d);
  const seen = zonedDeparture(d.lastSeen, d.zone).full;
  const gap = seenGap(d);
  return (
    <>
      {d.swap && <PlaneSwapNote swap={d.swap} />}
      <Panel className="mb-3" data-flown={verdict}>
        <h2 className="font-display text-xl text-primary text-balance">{heading}</h2>{" "}
        <dl className="mt-3 space-y-1 text-sm">
          {d.destination && (
            <Row label="Route">
              {d.origin} → {d.destination}
            </Row>
          )}
          {d.departure !== null && (
            <Row label="Scheduled">{zonedDeparture(d.departure, d.zone).full}</Row>
          )}
          <Row label="Aircraft">
            {d.href ? (
              <a
                href={d.href}
                className="font-mono text-primary hover:text-accent transition-colors"
              >
                {d.tail}
              </a>
            ) : (
              <span className="font-mono text-primary">{d.tail}</span>
            )}
            {d.aircraft ? ` · ${aircraftName(d.aircraft)}` : ""}
          </Row>
          <Row label="Starlink">
            {statusText(d, flown.date)}
            {d.starlink === true && d.starlinkAsOfFlight && d.confirmed && (
              <>
                {" "}
                <Pill tone={d.probably || d.likely ? "info" : "success"}>
                  {d.probably
                    ? "Probably Starlink"
                    : d.likely
                      ? "Likely Starlink"
                      : "Starlink plane"}
                </Pill>
              </>
            )}
          </Row>
          <Row label="Last seen">
            {`Assigned to ${flown.flightNumber} as of ${seen}${gap ? `, ${gap}` : ""}.`}
          </Row>
        </dl>{" "}
        <p className="mt-3 text-sm text-secondary text-pretty">{certainty(d)}</p>
      </Panel>
    </>
  );
}

function NoRecord({
  flown,
  heading,
  nowSec,
}: {
  flown: FlownAnswer;
  heading: string;
  nowSec: number;
}) {
  const others = otherLegsLine(flown);
  const day = longDate(flown.date) ?? flown.date;
  const since = flown.recordsSince ? longDate(flown.recordsSince) : undefined;
  return (
    <Panel className="mb-3" data-flown={flown.state}>
      <h2 className="font-display text-xl text-primary text-balance">{heading}</h2>{" "}
      {flown.state === "unknown_number" && (
        <p className="mt-2 text-sm text-secondary text-pretty">
          {`No route, schedule or aircraft record of ours has ever held ${flown.flightNumber}, so we can't say which plane flew it. Check the number against your booking.`}
        </p>
      )}
      {flown.state === "before_records" && (
        <p className="mt-2 text-sm text-secondary text-pretty">
          {since
            ? `Our aircraft records start on ${since}, so we can't look up a flight on ${day}.`
            : `We hold no aircraft records yet, so we can't look up a flight on ${day}.`}
        </p>
      )}
      {flown.state === "none" && flown.every && (
        <p className="mt-2 text-sm text-secondary text-pretty">{everyLine(flown, nowSec)}</p>
      )}
      {flown.state === "none" && !flown.every && (
        <>
          <p className="mt-2 text-sm text-secondary text-pretty">
            {`${flown.leg?.doubtful ? "" : "We can't name the plane that flew it. "}We log a flight's aircraft when a plane on our Starlink list is scheduled on it, or when someone checks the flight here before it leaves. Neither happened for ${flown.flightNumber}${flown.leg ? ` ${flown.leg.asked}` : ""} on ${day}.`}
          </p>
          {others && <p className="mt-2 text-sm text-secondary text-pretty">{others}</p>}
          {flown.likelierWithout && (
            <>
              {" "}
              <p className="mt-2 text-sm text-secondary text-pretty">
                A Starlink plane we follow would normally have left a record, so the likelier
                reading is that a plane without Starlink flew it. That is a deduction from what is
                missing, not something we saw.
              </p>
            </>
          )}
        </>
      )}
    </Panel>
  );
}

export function FlownAnswerPanel({ flown, nowSec }: { flown: FlownAnswer; nowSec: number }) {
  const headline = flownHeadline(flown, nowSec);
  if (flown.state !== "record") {
    return <NoRecord flown={flown} heading={headline} nowSec={nowSec} />;
  }
  const several = flown.departures.length > 1;
  const unheld = unheldLine(flown);
  const cancelled = cancelledLine(flown);
  return (
    <>
      {several && (
        <p className="mb-3 text-sm text-secondary text-pretty">
          {flown.repeated.length > 0
            ? `Our records hold departure times more than 12 hours apart for ${flown.flightNumber} from ${flown.repeated.join(" and ")} that day. That is either two flights under one number or one long delay; both are shown, and we can't tell which was yours.`
            : flown.unheld?.length
              ? `${flown.flightNumber} flew more than one leg that day. Each leg we hold an aircraft for is shown with it.`
              : `${flown.flightNumber} flew more than one leg that day. Each is shown with its own aircraft.`}
        </p>
      )}
      {flown.departures.map((d) => (
        <DeparturePanel
          key={`${d.origin}|${d.departure}|${d.tail}`}
          flown={flown}
          departure={d}
          heading={
            several
              ? `${d.destination ? routePairLabel(d.origin, d.destination) : `From ${d.origin}`}: ${clause(d, "apart")}`
              : headline
          }
        />
      ))}
      {cancelled && <p className="mb-3 text-sm text-secondary text-pretty">{cancelled}</p>}
      {unheld && <p className="mb-3 text-sm text-secondary text-pretty">{unheld}</p>}
    </>
  );
}

/**
 * The line a traveller whose connection failed needs to read once: this page
 * is about the aircraft. The connection steps are the airline page's own copy
 * (`access`), never advice of ours.
 */
export function NotWorkingNote({
  access,
  freeHref,
}: {
  access: string;
  freeHref: string | null;
}) {
  return (
    <div className="space-y-3 text-sm leading-relaxed text-secondary">
      <p>
        We follow aircraft, not the connection. We don't know whether Starlink was switched on or
        working on board that day, and nothing on this page measures it.
      </p>
      <p>
        <span className="font-semibold text-primary">How to connect.</span> {access}
        {freeHref && (
          <>
            {" "}
            <a href={freeHref} className={LINK}>
              Is Starlink Wi-Fi free?
            </a>
          </>
        )}
      </p>
    </div>
  );
}

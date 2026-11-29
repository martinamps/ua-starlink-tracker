import { aircraftName } from "../../airlines/aircraft-families";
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

/** "had a Starlink plane" and its siblings: one departure's answer in a clause. */
function verdictClause(d: FlownDeparture): string {
  if (!d.confirmed) return "we can't confirm which plane flew it";
  if (d.starlink === true) return "had a Starlink plane";
  if (d.starlink === false) return "did not have a Starlink plane";
  return "we know the plane, not its Wi-Fi";
}

/** The page's answer in one plain sentence: the card's heading, and the
 * search snippet's opening. */
export function flownHeadline(flown: FlownAnswer, nowSec: number): string {
  const on = `${flown.flightNumber} on ${monthDay(flown.date, nowSec)}`;
  if (flown.state === "unknown_number") return `We have never seen ${flown.flightNumber}`;
  if (flown.state === "before_records") {
    return `${on} is before our aircraft records begin`;
  }
  if (flown.state === "none") return `No aircraft on record for ${on}`;
  const [only] = flown.departures;
  if (flown.departures.length > 1 || !only) {
    return `${on}: ${fmt(flown.departures.length)} departures on record`;
  }
  if (!only.confirmed) return `We can't confirm which plane flew ${on}`;
  if (only.starlink === true) return `${on} had a Starlink plane`;
  if (only.starlink === false) return `${on} did not have a Starlink plane`;
  return `${on}: we know the plane, not its Wi-Fi`;
}

/** The one aircraft a single-departure record names, for a description. */
export function flownPlaneLine(flown: FlownAnswer): string | null {
  const [only] = flown.departures;
  if (flown.state !== "record" || flown.departures.length !== 1 || !only) return null;
  const type = only.aircraft ? ` (${aircraftName(only.aircraft)})` : "";
  return `Last aircraft we saw assigned: ${only.tail}${type}.`;
}

/** "about 2 hours before the scheduled departure", or that it was after it. */
function seenGap(d: FlownDeparture): string | null {
  if (d.departure === null) return null;
  const before = d.departure - d.lastSeen;
  if (before <= 0) return "after the scheduled departure time";
  const hours = Math.round(before / 3600);
  if (hours < 1) return "less than an hour before the scheduled departure";
  if (hours < 48) {
    return `about ${fmt(hours)} ${hours === 1 ? "hour" : "hours"} before the scheduled departure`;
  }
  return `about ${fmt(Math.round(hours / 24))} days before the scheduled departure`;
}

const STATUS: Record<"yes" | "no" | "unknown", string> = {
  yes: "On our Starlink list that day",
  no: "Not a Starlink plane that day",
  unknown: "We had no Wi-Fi record for this aircraft that day",
};

const statusKey = (d: FlownDeparture) =>
  d.starlink === null ? "unknown" : d.starlink ? "yes" : "no";

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <div className="flex gap-3">
        <dt className="w-24 shrink-0 text-muted">{label}</dt>{" "}
        <dd className="min-w-0 text-secondary">{children}</dd>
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
  const near = "That is as near as our records get to which plane flew.";
  return d.swap
    ? `It was still the assigned aircraft close to departure. ${near}`
    : `It is the only aircraft we saw assigned to this departure, and it was still assigned close to departure. ${near}`;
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
  const key = statusKey(d);
  const seen = zonedDeparture(d.lastSeen, d.zone).full;
  const gap = seenGap(d);
  return (
    <>
      {d.swap && <PlaneSwapNote swap={d.swap} />}
      <Panel className="mb-3" data-flown={d.confirmed ? key : "unconfirmed"}>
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
            {STATUS[key]}
            {key === "yes" && d.confirmed && (
              <>
                {" "}
                <Pill tone="success">Starlink plane</Pill>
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

function NoRecord({ flown, heading }: { flown: FlownAnswer; heading: string }) {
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
      {flown.state === "none" && (
        <>
          <p className="mt-2 text-sm text-secondary text-pretty">
            {`We can't name the plane that flew it. We log a flight's aircraft when a plane on our Starlink list is scheduled on it, or when someone checks the flight here before it leaves. Neither happened for ${flown.flightNumber} on ${day}.`}
          </p>{" "}
          <p className="mt-2 text-sm text-secondary text-pretty">
            A Starlink plane we follow would normally have left a record, so the likelier reading is
            that a plane without Starlink flew it. That is a deduction from what is missing, not
            something we saw.
          </p>
        </>
      )}
    </Panel>
  );
}

export function FlownAnswerPanel({ flown, nowSec }: { flown: FlownAnswer; nowSec: number }) {
  const headline = flownHeadline(flown, nowSec);
  if (flown.state !== "record") return <NoRecord flown={flown} heading={headline} />;
  const several = flown.departures.length > 1;
  return (
    <>
      {several && (
        <p className="mb-3 text-sm text-secondary text-pretty">
          {flown.repeated.length > 0
            ? `Our records hold departure times more than 12 hours apart for ${flown.flightNumber} from ${flown.repeated.join(" and ")} that day. That is either two flights under one number or one long delay; both are shown, and we can't tell which was yours.`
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
              ? `${d.destination ? routePairLabel(d.origin, d.destination) : `From ${d.origin}`}: ${verdictClause(d)}`
              : headline
          }
        />
      ))}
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

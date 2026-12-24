import { Fragment } from "react";
import { listed } from "../airlines/published-count";
import { type SiteConfig, hubLookupAirlines, siteAirline } from "../airlines/registry";
import { ButtonLink, type Link, PageHeader, PageShell, primaryNavLinks } from "./layout";

/** What the dead address looked like: a tail we don't track, or a check-flight
 * address that holds no flight number. Says where the answer is, and echoes
 * nothing typed. */
export type NotFoundKind = "page" | "aircraft" | "aircraft-type" | "flight" | "route";

export function notFoundCopy(site: SiteConfig, kind: NotFoundKind): { title: string; dek: string } {
  if (kind === "aircraft") {
    const whose = site.scope === "ALL" ? "" : `${siteAirline(site).shortName} `;
    return {
      title: "Aircraft not found",
      dek: `That tail number isn't one of the ${whose}aircraft we track.${site.features.fleetPage ? " The fleet page lists every one." : ""}`,
    };
  }
  if (kind === "aircraft-type") {
    return {
      title: "Which aircraft did you mean?",
      dek: "That name is used for more than one aircraft type. Pick the one you're flying.",
    };
  }
  if (kind === "flight") {
    const listsThem = site.features.airlinesPages ? " The airlines page lists them." : "";
    // A single-airline site's form names no other airline.
    if (site.scope !== "ALL") {
      return {
        title: "No flight page here",
        dek: `The flight check on the homepage answers flights of the airlines we track, and no others.${listsThem}`,
      };
    }
    // Named, each one: "the airlines we track" told the reader nothing about
    // ZIPAIR or Aer Lingus, whose flights the homepage's form answers. The
    // names are the form's own list, so the page stays the same for every
    // address typed. For most airlines it lists but doesn't answer, the form
    // gives a dated fact (Virgin Australia's own flights get none). A flight
    // number has its own answer page here (hubFlightAnswerPage), so this is
    // only ever an address that holds none.
    const answered = listed(hubLookupAirlines().map((a) => a.shortName));
    return {
      title: "No flight page here",
      dek: `That address holds no flight number. The flight check on the homepage answers ${answered} flights: enter the flight number, with its airline code, and its date there. For most other airlines we list, it gives a dated, sourced note on where Starlink stands at that airline, and no answer for the flight.${listsThem}`,
    };
  }
  if (kind === "route") {
    return {
      title: "No route at that address",
      dek: "A route's address is /route-planner/ and two airport codes, from then to. The route planner finds flights between any two airports, by code or by city.",
    };
  }
  return { title: "Page not found", dek: "That page doesn't exist, or it has moved." };
}

/** Brand-static on purpose: the 404 is edge-cached, so nothing on it may vary
 * by request beyond the host's tenant and the kind of address. */
export default function NotFoundPage({
  site,
  kind = "page",
  choices = [],
}: {
  site: SiteConfig;
  kind?: NotFoundKind;
  /** Pages the address could mean, built by the server from its own config. */
  choices?: Link[];
}) {
  const nav = primaryNavLinks(site);
  // The fleet list is where a tail is found, so it leads for one.
  const links =
    kind === "aircraft" || kind === "aircraft-type"
      ? [...nav].sort((a, b) => +(b.href === "/fleet") - +(a.href === "/fleet"))
      : nav;
  const { title, dek } = notFoundCopy(site, kind);
  // For a flight, the way to the form that answers it comes first, said as
  // that: "Go to the homepage" didn't say the check is there.
  const check = kind === "flight" ? nav.find((l) => l.href.startsWith("/#")) : undefined;
  const rest = links.filter((l) => l !== check);
  return (
    <PageShell site={site}>
      <PageHeader title={title} dek={dek} />
      {choices.length > 0 && (
        <div className="relative mx-auto mb-6 flex flex-wrap justify-center gap-3 text-sm">
          {choices.map((c) => (
            <Fragment key={c.href}>
              <ButtonLink href={c.href}>{c.label}</ButtonLink>{" "}
            </Fragment>
          ))}
        </div>
      )}
      <div className="relative mx-auto mb-12 flex flex-wrap justify-center gap-3 text-sm">
        {check ? (
          <ButtonLink href={check.href}>Check a flight on the homepage</ButtonLink>
        ) : (
          <ButtonLink href="/">Go to the homepage</ButtonLink>
        )}{" "}
        {rest.slice(0, 2).map((l) => (
          <Fragment key={l.href}>
            <ButtonLink href={l.href} variant="secondary">
              {l.label}
            </ButtonLink>{" "}
          </Fragment>
        ))}
      </div>
    </PageShell>
  );
}

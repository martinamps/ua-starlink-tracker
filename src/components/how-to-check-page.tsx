import type React from "react";
import { hasAheadShares } from "../airlines/ahead-shares";
import { type SiteConfig, siteAirline, verifierReadsWifi } from "../airlines/registry";
import { siteShowsAircraftNotWifi } from "../api/check-flight-core";
import { article } from "../utils/grammar";
import { JsonLd } from "./faq";
import { FlightSearchForm } from "./flight-search-form";
import { freeAccess } from "./is-starlink-free-page";
import type { Link } from "./layout";
import { PageHeader, PageShell, Section } from "./layout";

interface HowToCheckPageProps {
  site: SiteConfig;
  pageLinks?: Link[];
  currentPath?: string;
}

interface Step {
  name: string;
  body: React.ReactNode;
  /** Plain-text form for the HowTo JSON-LD (no markup). */
  text: string;
}

export default function HowToCheckPage({ site, pageLinks, currentPath }: HowToCheckPageProps) {
  const cfg = siteAirline(site);
  const short = cfg.shortName;
  const example = `${cfg.iata}123`;
  const host = site.canonicalHost;
  const freeProgram = freeAccess(cfg.code)?.program;
  // Only the united backend observes the Wi-Fi listing itself; other verifiers
  // see the aircraft, so every claim there is about the aircraft, never a
  // Wi-Fi reading, and no line says when the airline assigns it.
  const readsWifi = verifierReadsWifi(cfg);
  const probability = <span className="font-semibold text-primary">probability</span>;

  const steps: Step[] = [
    {
      name: "Find your flight number",
      body: (
        <>
          It's on your confirmation, boarding pass or the airline app: two letters and 1–4 digits,
          like <span className="font-mono text-primary">{example}</span>. The digits alone work too.
        </>
      ),
      text: `Find your flight number on your confirmation, boarding pass or the airline app: two letters and 1-4 digits, like ${example}.`,
    },
    {
      name: "Enter it with your date",
      body: (
        <>
          Type it into the{" "}
          <a href="/check-flight" className="text-accent hover:underline">
            flight checker
          </a>{" "}
          below with your travel date. No sign-up.
        </>
      ),
      text: `Enter the flight number and travel date in the flight checker at https://${host}/check-flight.`,
    },
    readsWifi
      ? {
          name: "Read the answer",
          body: (
            <>
              About 2 days before departure, {short} assigns the aircraft, and the answer comes from
              our record of that aircraft: what our checks of {cfg.verifySite} read, or the
              community spreadsheet where they have not confirmed it. Earlier than that, you get a
              probability based on the aircraft that recently flew that flight number.
            </>
          ),
          text: "About 2 days before departure the answer comes from our record of the assigned aircraft. Earlier, it is a probability based on the aircraft that recently flew that flight number.",
        }
      : {
          name: "Read the answer",
          body: (
            <>
              Once flight-tracking data names the aircraft flying your flight on that date, the
              answer is about that aircraft: whether it is on our list of {short} planes with
              Starlink. Before then, you get a probability based on the aircraft that recently flew
              that flight number.
            </>
          ),
          text: `Once flight-tracking data names the aircraft flying the flight on that date, the answer is whether that aircraft is on the list of ${short} planes with Starlink. Before then, it is a probability based on the aircraft that recently flew that flight number.`,
        },
    {
      name: "Check again on the day you fly",
      body: <>Aircraft can change up to departure. The answer updates as assignments change.</>,
      text: "Aircraft can change up to departure, so check again on the day you fly.",
    },
  ];

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={`How to check if your ${short} flight has Starlink`}
        dek={
          readsWifi
            ? "Starlink depends on the aircraft, and the aircraft is assigned about 2 days out."
            : "Starlink depends on the aircraft, so the answer firms up once the aircraft on your flight is known."
        }
      />

      <Section title="Check by flight number">
        <ol className="space-y-4">
          {steps.map((s, i) => (
            <li key={s.name} className="flex gap-3">
              <span className="w-5 shrink-0 text-right font-semibold text-accent tabular-nums">
                {i + 1}.
              </span>
              <div className="min-w-0">
                <div className="font-semibold text-primary">{s.name}</div>
                <p className="mt-1 text-sm leading-relaxed text-secondary">{s.body}</p>
              </div>
            </li>
          ))}
        </ol>
        {site.features.checkFlightPage && (
          <div className="mt-6 border-t border-subtle pt-5">
            <FlightSearchForm site={site} id="how-to-check-form" prefillDate />
          </div>
        )}
      </Section>

      <Section title="Other ways">
        <ul className="space-y-3 text-sm leading-relaxed text-secondary">
          <li>
            <span className="font-semibold text-primary">By tail number.</span> The registration is
            on the fuselage and in most airline apps. Search it on the{" "}
            <a href="/" className="text-accent hover:underline">
              homepage
            </a>
            .
          </li>
          {site.features.chromeExtension && (
            <li>
              <span className="font-semibold text-primary">While shopping.</span> The free{" "}
              <a href="/chrome" className="text-accent hover:underline">
                Chrome extension
              </a>{" "}
              marks Starlink flights on Google Flights.
            </li>
          )}
          {site.features.routePlannerPage && (
            <li>
              <span className="font-semibold text-primary">Before you book.</span> The{" "}
              <a href="/route-planner" className="text-accent hover:underline">
                route planner
              </a>{" "}
              ranks flights between two airports by their chance of Starlink.
            </li>
          )}
          <li>
            <span className="font-semibold text-primary">On {cfg.verifySite}.</span>{" "}
            {readsWifi ? (
              <>Once an aircraft is assigned, the flight status page lists its Wi-Fi.</>
            ) : (
              <>
                It shows which aircraft flies a flight, not its Wi-Fi, so it can't answer this
                alone.
              </>
            )}
          </li>
        </ul>
      </Section>

      <Section title="What the answer means">
        {readsWifi ? (
          <p className="text-sm leading-relaxed text-secondary">
            A <span className="font-semibold text-primary">verified yes</span> means our checks of{" "}
            {cfg.verifySite} read Starlink on the assigned aircraft. A{" "}
            <span className="font-semibold text-primary">probably</span> means that aircraft is in
            our count, but our checks have not confirmed it yet. A {probability} means we don't know
            the aircraft yet, so it's based on the flight's recent history. Some {short} aircraft
            still have older Wi-Fi while the{" "}
            <a href="/fleet" className="text-accent hover:underline">
              rollout
            </a>{" "}
            continues, so having Wi-Fi isn't the same as having Starlink.
            {site.features.freePage && (
              <>
                {" "}
                <a href="/is-starlink-free" className="text-accent hover:underline">
                  Starlink Wi-Fi is free
                  {freeProgram ? ` with ${freeProgram}` : ""}
                </a>
                .
              </>
            )}
          </p>
        ) : (
          <p className="text-sm leading-relaxed text-secondary">
            A <span className="font-semibold text-primary">likely yes</span> means the aircraft on
            that flight is on our list: a source names it with Starlink, or it is of a type where
            every aircraft has it. But {siteShowsAircraftNotWifi(cfg)}, so we can't confirm it
            there.{" "}
            {hasAheadShares(cfg.code) && (
              <>
                A Starlink plane <span className="font-semibold text-primary">planned</span> means
                that such a plane is down for a flight 12 hours or more ahead, when {short} still
                often swaps it.{" "}
              </>
            )}
            A {probability} means we don't know the aircraft yet, or don't know whether it has
            Starlink, so it's based on the types of aircraft that fly that flight number. {short}'s
            own tracker lists aircraft still waiting for the update, so having Wi-Fi isn't the same
            as having Starlink. The{" "}
            <a href="/methodology" className="text-accent hover:underline">
              methodology
            </a>{" "}
            says where our list comes from.
            {site.features.freePage && (
              <>
                {" "}
                <a href="/is-starlink-free" className="text-accent hover:underline">
                  Starlink Wi-Fi is free
                  {freeProgram ? ` with ${freeProgram}` : ""}
                </a>
                .
              </>
            )}
          </p>
        )}
      </Section>

      <JsonLd
        data={{
          "@context": "https://schema.org",
          "@type": "HowTo",
          name: `How to check if ${article(cfg.name)} ${cfg.name} flight has Starlink Wi-Fi`,
          description: `Check any ${cfg.name} flight for free Starlink Wi-Fi by flight number and date: an answer about the aircraft once it is known, a labeled probability before that.`,
          totalTime: "PT1M",
          step: steps.map((s, i) => ({
            "@type": "HowToStep",
            position: i + 1,
            name: s.name,
            text: s.text,
          })),
        }}
      />
    </PageShell>
  );
}

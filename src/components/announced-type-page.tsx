import { Fragment } from "react";
import type { AircraftPageDef } from "../airlines/aircraft-pages";
import type { SiteConfig } from "../airlines/registry";
import { formatFactDate } from "../airlines/rollout-facts";
import { type AnnouncedType, announcedAnswer } from "../airlines/type-conversions";
import { checksEndedOn } from "../airlines/united-checks";
import type { FleetTail } from "../types";
import { Faq } from "./faq";
import { FlightSearchForm } from "./flight-search-form";
import type { Link } from "./layout";
import { H2, LINK, PANEL, PageHeader, PageShell } from "./layout";
import { tailHref } from "./tail-link";

interface AnnouncedTypePageProps {
  site: SiteConfig;
  pageLinks?: Link[];
  currentPath?: string;
  def: AircraftPageDef;
  model: AnnouncedType;
  faq: Array<{ q: string; a: string }>;
  checkFlight: boolean;
  /** The old type's page, where this host serves one. */
  fromHref: string | null;
}

const H2_CARD = `${H2} mb-3`;
const CARD = `${PANEL} mb-4`;

function TailList({ site, tails }: { site: SiteConfig; tails: FleetTail[] }) {
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-2 font-mono text-xs mt-2">
      {tails.map((t) => (
        <Fragment key={t.tail}>
          <li>
            <a href={tailHref(site, t.tail) ?? `/fleet#t-${t.tail}`} className={LINK}>
              {t.tail}
            </a>
          </li>{" "}
        </Fragment>
      ))}
    </ul>
  );
}

/**
 * /fleet/{slug} for a type the airline has announced and we hold too few
 * tails of for its ordinary type page: the airline's own words, dated and
 * sourced, and the tails we have verified, which may be none.
 */
export default function AnnouncedTypePage({
  site,
  pageLinks,
  currentPath,
  def,
  model,
  faq,
  checkFlight,
  fromHref,
}: AnnouncedTypePageProps) {
  const { conv, airline } = model;
  const answer = announcedAnswer(model);
  const ended = checksEndedOn(model.site);
  const source = (
    <a href={conv.source.url} className={LINK} rel="noopener noreferrer" target="_blank">
      {conv.source.label}
    </a>
  );
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        eyebrow={
          <nav aria-label="Breadcrumb">
            <a href="/fleet" className="hover:text-accent transition-colors">
              Fleet
            </a>{" "}
            › {def.name}
          </nav>
        }
        title={
          <>
            Does the {airline} {def.short} have Starlink?
          </>
        }
      />

      <div className="relative max-w-3xl mx-auto w-full mb-8">
        <section className={`${CARD} verdict verdict-wait`}>
          <p id="answer" className="text-base text-secondary leading-relaxed text-pretty">
            <strong className="font-display text-lg text-primary">{answer.headline}</strong>{" "}
            {answer.sentence}
          </p>{" "}
          <p className="text-sm text-muted mt-3">
            Source: {source}, {formatFactDate(conv.source.published)}.
          </p>
        </section>{" "}
        <section className={CARD}>
          <h2 className={H2_CARD}>What {airline} announced</h2>{" "}
          <ul className="text-sm text-secondary leading-relaxed space-y-2 list-disc pl-5">
            <li>
              First flight: {formatFactDate(conv.firstFlight)}, {conv.firstRouteWords}.
            </li>{" "}
            <li>First routes: {conv.routesWords}.</li>{" "}
            <li>
              The {def.short} is {conv.describedAs}.
            </li>{" "}
            <li>Starlink Wi-Fi, free for MileagePlus members.</li>
          </ul>
        </section>{" "}
        <section className={CARD}>
          <h2 className={H2_CARD}>What we've verified</h2>{" "}
          {model.verified.length > 0 && (
            <div className="mb-3">
              <p className="text-sm text-secondary">
                {def.short}s verified with Starlink on {model.site}:
              </p>{" "}
              <TailList site={site} tails={model.verified} />
            </div>
          )}{" "}
          {model.verifiedOldName.length > 0 && (
            <div className="mb-3">
              <p className="text-sm text-secondary">
                Verified with Starlink on {model.site} while flight data still calls them{" "}
                {conv.fromShort}s, which have no Starlink, so most likely rebuilt {def.short}s:
              </p>{" "}
              <TailList site={site} tails={model.verifiedOldName} />
            </div>
          )}{" "}
          {model.listed.length > 0 && (
            <div className="mb-3">
              <p className="text-sm text-secondary">
                Listed with Starlink by the fleet sheet,{" "}
                {ended
                  ? `not verified on ${model.site} by ${ended}`
                  : `not yet verified on ${model.site}`}
                :
              </p>{" "}
              <TailList site={site} tails={model.listed} />
            </div>
          )}{" "}
          {model.unchecked.length > 0 && (
            <div className="mb-3">
              <p className="text-sm text-secondary">
                Named as {def.short}s in our fleet data, not {ended ? "" : "yet "}checked:
              </p>{" "}
              <TailList site={site} tails={model.unchecked} />
            </div>
          )}{" "}
          <p className="text-sm text-muted">
            {model.verified.length + model.verifiedOldName.length === 0
              ? `No ${def.short} is verified${ended ? "" : " yet"}. `
              : ""}
            A rebuilt jet may still carry the {conv.fromShort} name in flight data, so{" "}
            {ended ? `until ${ended} we checked` : "our checks include"} {airline}'s{" "}
            {conv.fromShort}s too.
            {fromHref && (
              <>
                {" "}
                <a href={fromHref} className={LINK}>
                  The {airline} {conv.fromShort} →
                </a>
              </>
            )}
          </p>
        </section>{" "}
        {checkFlight && (
          <section className={CARD}>
            <h2 className={H2_CARD}>Flying on a {def.short}?</h2>{" "}
            <p className="text-sm text-secondary leading-relaxed">
              {airline} assigns the aircraft about 1–2 days before departure. Check your flight
              then.
            </p>{" "}
            <FlightSearchForm
              site={site}
              id="type-flight-search"
              submitLabel="Check my flight"
              prefillDate
              hideLabels
              className="mt-3"
            />
          </section>
        )}{" "}
        <Faq
          variant="card"
          structuredData={false}
          items={faq.map((item) => ({ q: item.q, ld: item.a, a: item.a }))}
        />
      </div>
    </PageShell>
  );
}

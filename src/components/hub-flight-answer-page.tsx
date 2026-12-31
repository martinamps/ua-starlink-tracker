/**
 * The hub's flight answer at an address of its own: /check-flight/{number}
 * [/{date}] on the all-airlines site, for a flight of an airline with no site
 * of its own (those go on to their site's page). The answer is the one the
 * hub's form prints, word for word: the server asks /api/check-any-flight and
 * prints it with the form's own printer (checkAnyAnswerHtml), so a shared or
 * bookmarked answer says what the form said, no more.
 */
import type { SiteConfig } from "../airlines/registry";
import { FlightSearchForm } from "./flight-search-form";
import { ClientScriptTag, LINK, type Link, PageHeader, PageShell, Panel, Section } from "./layout";
import { longDate } from "./ui/format";

/** The form's id on this page; the Day chip count names it. */
const HUB_ANSWER_FORM_ID = "hub-answer-check";

interface HubFlightAnswerProps {
  site: SiteConfig;
  currentPath?: string;
  pageLinks?: Link[];
  /** The number as the address spells it. */
  flightNumber: string;
  date?: string;
  /** The printed answer; absent on an undated address, which asks for the day. */
  answerHtml?: string;
  askFor?: {
    field: "route" | "type";
    code: string;
    values: Partial<Record<"origin" | "destination" | "aircraft_type", string>>;
  };
}

/** The question the page answers, as its heading and title. */
export function hubAnswerQuestion(flightNumber: string, date?: string): string {
  const day = date ? longDate(date) : undefined;
  return `Does ${flightNumber} have Starlink${day ? ` on ${day}` : ""}?`;
}

/** An answer's words without their markup, for the page's description. */
export function answerText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:)])/g, "$1")
    .trim();
}

export function HubFlightAnswerPage({
  site,
  currentPath,
  pageLinks,
  flightNumber,
  date,
  answerHtml,
  askFor,
}: HubFlightAnswerProps) {
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        eyebrow="Flight check"
        title={hubAnswerQuestion(flightNumber, date)}
        dek={answerHtml === undefined ? "Pick the day you fly, then press Check." : undefined}
      />
      <Section bare>
        <Panel pad="sm" className="mx-auto w-full max-w-xl">
          <FlightSearchForm
            site={site}
            id={HUB_ANSWER_FORM_ID}
            mode="check-any"
            flightNumber={flightNumber}
            date={date}
            prefillDate
            hideLabels
            showNumberCue
            withScript={false}
            answerHtml={answerHtml}
            answerAddress
            askFor={askFor}
          />
        </Panel>
        <p className="mx-auto mt-3 w-full max-w-xl text-sm">
          <a href="/airlines" className={LINK}>
            Every airline we follow, with its dated Starlink facts →
          </a>
        </p>
      </Section>
      <ClientScriptTag name="hub" />
    </PageShell>
  );
}

import type React from "react";
import {
  type FreeTermsRow,
  type FreeTermsSource,
  freeTermsAnnounced,
  freeTermsFlying,
} from "../airlines/free-terms";
import type { SiteConfig } from "../airlines/registry";
import { formatFactDate } from "../airlines/rollout-facts";
import { Faq, type FaqEntry } from "./faq";
import type { Link } from "./layout";
import { Eyebrow, LINK, PageHeader, PageShell, Panel, Section } from "./layout";
import { EYEBROW_TEXT } from "./ui/box-classes";
import { fmt } from "./ui/format";

export const FREE_TERMS_TITLE = "Is Starlink Wi-Fi free? Each airline's terms";

/** For a source that calls the service free and says nothing of an account:
 * the silence, said as silence. */
export const NEED_UNSTATED =
  "The airline doesn't say, in the statement cited here, whether you need an account.";

const OUTBOUND = "underline decoration-dotted underline-offset-2 hover:text-accent";

const names = (rows: readonly FreeTermsRow[]) => {
  const list = rows.map((r) => r.name);
  return list.length < 2
    ? (list[0] ?? "")
    : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
};

const airlines = (n: number) => `${fmt(n)} ${n === 1 ? "airline" : "airlines"}`;

/** The whole question in one line, counted from the rows below it so the
 * line can never say more than the rows do. */
export function freeTermsAnswer(rows: readonly FreeTermsRow[] = freeTermsFlying()): string {
  const of = (access: FreeTermsRow["access"]) => rows.filter((r) => r.access === access);
  const noLogin = of("no-login");
  const account = of("account");
  const signIn = of("sign-in");
  const some = of("some");
  const unstated = of("unstated");
  const unsettled = of("unsettled");
  const parts = [
    noLogin.length > 0 &&
      `${fmt(noLogin.length)} ${noLogin.length === 1 ? "says" : "say"} in words that it is free with no login (${names(noLogin)})`,
    account.length > 0 &&
      `${fmt(account.length)} that it is free once you sign in with a loyalty or airline account`,
    signIn.length > 0 &&
      `${names(signIn)} that it is free after a sign-in that takes an email address or a frequent flyer number`,
    some.length > 0 && `${names(some)} that it is free only for some passengers`,
    unstated.length > 0 &&
      `${fmt(unstated.length)} call it free without saying whether you need an account`,
  ].filter((p): p is string => Boolean(p));
  const counted =
    parts.length < 2
      ? (parts[0] ?? "")
      : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  return `It depends on the airline. Of the ${airlines(rows.length)} flying Starlink whose terms we hold, ${counted}.${
    unsettled.length > 0 ? ` For ${names(unsettled)} our sources leave it open.` : ""
  }`;
}

/** Questions the rows answer, each built from the rows it speaks for. */
export function freeTermsFaq(rows: readonly FreeTermsRow[] = freeTermsFlying()): FaqEntry[] {
  const noLogin = rows.filter((r) => r.access === "no-login");
  const unstated = rows.filter((r) => r.access === "unstated");
  const subscription = rows.filter((r) => /subscri/i.test(r.freeFor));
  return [
    {
      q: "Do I need a Starlink subscription to use Starlink on a plane?",
      a: `None of the airlines here has said you need one. What several ask for is their own loyalty or airline account.${
        subscription.length > 0
          ? ` On ${names(subscription)}, a Starlink Residential or Roam subscription is one of the ways to get access without paying on board.`
          : ""
      }`,
    },
    // Asked only while a row answers it: silence about an account is not an
    // answer, so the airlines that are silent are named as silent.
    ...(noLogin.length > 0
      ? [
          {
            q: "Does any airline say Starlink is free with no login?",
            a: `By the statements listed here, ${names(noLogin)} ${noLogin.length === 1 ? "says" : "say"} so in words, as of the dates in ${noLogin.length === 1 ? "its row" : "their rows"}.${
              unstated.length > 0
                ? ` ${names(unstated)} ${unstated.length === 1 ? "calls" : "call"} it free without saying whether you need an account or a sign-in, so ${unstated.length === 1 ? "it is" : "they are"} not counted as that.`
                : ""
            }`,
          },
        ]
      : []),
  ];
}

export function SourceLine({ sources }: { sources: readonly FreeTermsSource[] }) {
  return (
    <ul className="mt-3 space-y-1 text-xs text-muted">
      {sources.map((s) => (
        <li key={s.url}>
          {s.stamp === "as of" ? "As of" : "Checked"}{" "}
          <time dateTime={s.date} className="text-secondary tabular-nums">
            {formatFactDate(s.date)}
          </time>
          {" · "}
          <span data-source-by={s.by}>
            {s.by === "airline" ? "the airline's own statement" : "reported by"}
          </span>
          {s.by === "airline" ? ": " : " "}
          <a href={s.url} target="_blank" rel="noopener noreferrer" className={OUTBOUND}>
            {s.label}
          </a>
          {s.mirror && (
            <>
              {" · "}
              <a href={s.mirror} target="_blank" rel="noopener noreferrer" className={OUTBOUND}>
                archived copy
              </a>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

function Term({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className={EYEBROW_TEXT}>{label}</dt>{" "}
      <dd className="mt-1 text-sm leading-relaxed text-secondary">{children}</dd>
    </div>
  );
}

function TermsRow({ row }: { row: FreeTermsRow }) {
  return (
    <li className="px-5 py-4" data-free-terms={row.slug}>
      <h3 className="font-display text-base text-primary">
        <a href={`/airlines/${row.slug}`} className="hover:text-accent">
          {row.name}
        </a>
      </h3>{" "}
      <TermsDetails row={row} />
    </li>
  );
}

function TermsDetails({ row, stated = false }: { row: FreeTermsRow; stated?: boolean }) {
  return (
    <>
      <dl className={`mt-2 grid gap-x-6 gap-y-3 ${stated ? "sm:grid-cols-2" : "sm:grid-cols-3"}`}>
        {!stated && <Term label="Free for">{`${row.freeFor}.`}</Term>}
        <Term label="What you need">{row.need ? `${row.need}.` : NEED_UNSTATED}</Term>
        <Term label={row.starts ? "Starts" : "Limits"}>
          {row.starts ? `${row.starts}.` : row.limit ? `${row.limit}.` : "No time limit is stated."}
        </Term>
      </dl>{" "}
      <SourceLine sources={row.sources} />
    </>
  );
}

/** One airline's row from the terms page, on that airline's own page. The
 * row can name less than the page does (British Airways on the IAG page), so
 * then it says whose terms they are. Where the page's header already says who
 * it is free for, the panel is the rest of that one answer: what you need,
 * the limits and every source, without the question or its answer again. */
export function FreeTermsPanel({
  row,
  pageName,
  stated = false,
  allHref,
}: {
  row: FreeTermsRow;
  pageName: string;
  /** The header's free line already gives `row.freeFor` on this page. */
  stated?: boolean;
  /** The every-airline terms page, where the site serves it. */
  allHref?: string | null;
}) {
  return (
    <Panel>
      <Eyebrow as="h2" className="mb-1">
        {stated ? "Free Wi-Fi: the terms" : "Is it free?"}
      </Eyebrow>
      {row.name !== pageName && <p className="text-xs text-muted">{`Terms for ${row.name}:`}</p>}
      <TermsDetails row={row} stated={stated} />
      {allHref && (
        <p className="mt-3 text-xs">
          <a href={allHref} className={LINK}>
            Every airline's terms, side by side →
          </a>
        </p>
      )}
    </Panel>
  );
}

function TermsList({ rows }: { rows: readonly FreeTermsRow[] }) {
  return (
    <Panel pad="none">
      <ul className="divide-y divide-subtle">
        {rows.map((row) => (
          <TermsRow key={row.slug} row={row} />
        ))}
      </ul>
    </Panel>
  );
}

interface FreeTermsPageProps {
  site: SiteConfig;
  pageLinks?: Link[];
  currentPath?: string;
}

export default function FreeTermsPage({ site, pageLinks, currentPath }: FreeTermsPageProps) {
  const flying = freeTermsFlying();
  const announced = freeTermsAnnounced();
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader title={FREE_TERMS_TITLE} dek={freeTermsAnswer(flying)} />

      <Section
        bare
        title="Airlines flying Starlink today"
        dek="Each row is what the airline has said, as of the date in the row. Each source line says whether it is the airline's own statement or another publisher's report of it. Terms change, so a row is true for its date and may not be for yours."
      >
        <TermsList rows={flying} />
      </Section>

      {announced.length > 0 && (
        <Section
          bare
          title="Announced, not flying yet"
          dek="Terms these airlines have stated for a Starlink service that has not started."
        >
          <TermsList rows={announced} />
        </Section>
      )}

      <Section title="Who isn't listed">
        <p className="text-sm leading-relaxed text-secondary">
          An airline is listed only where we hold a dated statement of its price or terms. One that
          has announced Starlink without saying what it will cost is left off rather than guessed,
          and so is one whose free Wi-Fi runs on another provider.
          {site.features.airlinesPages && (
            <>
              {" "}
              The{" "}
              <a href="/airlines" className={LINK}>
                full list of airlines
              </a>{" "}
              has every airline's rollout: the terms only matter on a plane that has Starlink.
            </>
          )}
        </p>
      </Section>

      <Faq items={freeTermsFaq(flying)} />
    </PageShell>
  );
}

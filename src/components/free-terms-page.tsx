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
import { LINK, PageHeader, PageShell, Panel, Section } from "./layout";
import { EYEBROW_TEXT } from "./ui/box-classes";
import { fmt } from "./ui/format";

export const FREE_TERMS_TITLE = "Is Starlink Wi-Fi free? Each airline's terms";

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
  const everyone = of("everyone");
  const account = of("account");
  const some = of("some");
  const unsettled = of("unsettled");
  const parts = [
    everyone.length > 0 && `${fmt(everyone.length)} have said it is free for every passenger`,
    account.length > 0 &&
      `${fmt(account.length)} that it is free once you sign in with a loyalty or airline account`,
    some.length > 0 && `${names(some)} that it is free only for some passengers`,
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
  const everyone = rows.filter((r) => r.access === "everyone");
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
    ...(everyone.length > 0
      ? [
          {
            q: "Which airlines make Starlink free without an account?",
            a: `By the statements listed here: ${names(everyone)}. Each is as of the date in its row.`,
          },
        ]
      : []),
  ];
}

function SourceLine({ sources }: { sources: readonly FreeTermsSource[] }) {
  return (
    <ul className="mt-3 space-y-1 text-xs text-muted">
      {sources.map((s) => (
        <li key={s.url}>
          {s.stamp === "as of" ? "As of" : "Checked"}{" "}
          <time dateTime={s.date} className="text-secondary tabular-nums">
            {formatFactDate(s.date)}
          </time>
          {" · "}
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
      <dl className="mt-2 grid gap-x-6 gap-y-3 sm:grid-cols-3">
        <Term label="Free for">{`${row.freeFor}.`}</Term>
        <Term label="What you need">{row.need ? `${row.need}.` : "Nothing is stated."}</Term>
        <Term label={row.starts ? "Starts" : "Limits"}>
          {row.starts ? `${row.starts}.` : row.limit ? `${row.limit}.` : "No time limit is stated."}
        </Term>
      </dl>{" "}
      <SourceLine sources={row.sources} />
    </li>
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
        dek="Each row is what the airline has said, from its own page or a named report of it, as of the date in the row. Terms change, so a row is true for its date and may not be for yours."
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

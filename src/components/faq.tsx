/**
 * The one FAQ renderer and the one FAQPage JSON-LD builder. The visible Q&A
 * and the structured data come from the same entries, so the markup can never
 * describe answers the page doesn't show (Google's rule). Homepage entries
 * are functions of the stats; homeFaqItems resolves them into plain entries.
 */
import type React from "react";
import { Fragment } from "react";
import ReactDOMServer from "react-dom/server";
import type { ContentStats, FaqSection, HomeFaqEntry } from "../airlines/content";
import { Eyebrow, Panel, Section, SectionTitle } from "./layout";

export interface FaqEntry {
  q: string;
  /** Visible answer. */
  a: React.ReactNode;
  /** Plain-text answer for JSON-LD; derived from `a` when omitted. */
  ld?: string;
}

/** JSON safe inside any <script>: "<" is escaped so a string value holding
 * "</script>" can't end the block. For JSON-LD and page config alike. */
export function scriptSafeJson(payload: unknown): string {
  return JSON.stringify(payload).replace(/</g, "\\u003c");
}

/** A JSON-LD <script> as a string, for the handler-built <head>. */
export function jsonLdBlock(payload: unknown): string {
  return `<script type="application/ld+json">${scriptSafeJson(payload)}</script>`;
}

/** A JSON-LD <script> inside a page body. */
export function JsonLd({ data }: { data: unknown }) {
  return (
    <script
      type="application/ld+json"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped by scriptSafeJson
      dangerouslySetInnerHTML={{ __html: scriptSafeJson(data) }}
    />
  );
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
  "&nbsp;": " ",
};

/** Plain text of a rendered answer: tags dropped, entities decoded, whitespace folded. */
function answerText(node: React.ReactNode): string {
  if (typeof node === "string") return node;
  const html = ReactDOMServer.renderToStaticMarkup(node as React.ReactElement);
  return html
    .replace(/<\/p>\s*<p[^>]*>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:amp|lt|gt|quot|nbsp|#x27|#39);/g, (e) => ENTITIES[e])
    .replace(/\s+/g, " ")
    .trim();
}

export function faqJsonLd(items: FaqEntry[], dateModified?: string) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    dateModified,
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: item.ld ?? answerText(item.a) },
    })),
  };
}

export function breadcrumbJsonLd(host: string, crumbs: Array<{ name: string; path: string }>) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      item: `https://${host}${c.path}`,
    })),
  };
}

export const homeFaqItems = (entries: HomeFaqEntry[], stats: ContentStats): FaqEntry[] =>
  entries.map((e) => ({ q: e.q, a: e.a(stats), ld: e.ld?.(stats) }));

/** Homepage FAQPage JSON-LD as a <script> block, answers rendered from the components the reader sees. */
export function homeFaqJsonLd(
  entries: HomeFaqEntry[],
  stats: ContentStats,
  dateModified?: string
): string {
  if (entries.length === 0) return "";
  return jsonLdBlock(faqJsonLd(homeFaqItems(entries, stats), dateModified));
}

/** In a column under 17rem (a phone at large text) the toggle moves into the
 * panel's right padding, so a question keeps the row's whole width and no
 * word breaks unless it is wider than the row: beside the toggle, a long
 * word in the fallback font pushed the toggle past the screen. */
function Accordion({ item }: { item: FaqEntry }) {
  return (
    <details className="group py-4">
      <summary className="relative flex cursor-pointer list-none items-start justify-between">
        <h3 className="font-display text-base text-secondary transition-colors group-hover:text-accent @max-[17rem]/main:min-w-0 @max-[17rem]/main:wrap-break-word">
          {item.q}
        </h3>
        <svg
          className="ml-4 h-4 w-4 flex-shrink-0 text-muted transition-transform group-open:rotate-45 @max-[17rem]/main:absolute @max-[17rem]/main:-right-4 @max-[17rem]/main:ml-0"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M12 6v6m0 0v6m0-6h6m-6 0H6"
          />
        </svg>
      </summary>{" "}
      <div className="mt-3 text-sm leading-relaxed text-secondary">{item.a}</div>
    </details>
  );
}

/**
 * Questions and answers under one heading. "open" lists them (short answers
 * read faster than they click), "grid" sets the head questions two-up, and
 * "accordion" folds grouped `sections` behind their questions; "card" puts
 * the heading inside the panel, for pages built from a stack of cards. JSON-LD is on
 * by default; pages whose handler emits it, or that are noindex, turn it off.
 */
export function Faq({
  items = [],
  sections,
  title = "Questions",
  variant = "open",
  id,
  wide = false,
  structuredData = true,
}: {
  items?: FaqEntry[];
  sections?: Array<{ title: string; items: FaqEntry[] }>;
  title?: string;
  variant?: "open" | "grid" | "accordion" | "card";
  id?: string;
  /** Data width, for pages whose sections all run wide; accordion groups sit two-up. */
  wide?: boolean;
  structuredData?: boolean;
}) {
  const all = sections ? sections.flatMap((s) => s.items) : items;
  if (all.length === 0) return null;
  const list = (
    <dl className="space-y-5">
      {all.map((item) => (
        <Fragment key={item.q}>
          <div>
            <dt className="font-semibold text-primary">{item.q}</dt>{" "}
            <dd className="mt-1 text-sm leading-relaxed text-secondary">{item.a}</dd>
          </div>{" "}
        </Fragment>
      ))}
    </dl>
  );
  if (variant === "card") {
    return (
      <Panel as="section" id={id} className="mb-4">
        <SectionTitle className="mb-3">{title}</SectionTitle> {list}
        {structuredData && <JsonLd data={faqJsonLd(all)} />}
      </Panel>
    );
  }
  return (
    <Section bare wide={wide} id={id} className="scroll-mt-4" title={title}>
      {variant === "accordion" && sections ? (
        <div className={wide ? "grid grid-cols-1 items-start gap-4 lg:grid-cols-2" : "space-y-4"}>
          {sections.map((s) => (
            <Fragment key={s.title}>
              <div>
                <Eyebrow as="h3" className="mb-2">
                  {s.title}
                </Eyebrow>{" "}
                <Panel pad="none" className="divide-y divide-subtle px-5">
                  {s.items.map((item) => (
                    <Fragment key={item.q}>
                      <Accordion item={item} />{" "}
                    </Fragment>
                  ))}
                </Panel>
              </div>{" "}
            </Fragment>
          ))}
        </div>
      ) : variant === "grid" ? (
        <Panel className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
          {all.map((item) => (
            <Fragment key={item.q}>
              <div className="min-w-0">
                <h3 className="font-display text-base text-primary">{item.q}</h3>{" "}
                <div className="mt-1 text-sm leading-relaxed text-secondary break-words">
                  {item.a}
                </div>
              </div>{" "}
            </Fragment>
          ))}
        </Panel>
      ) : (
        <Panel>{list}</Panel>
      )}
      {structuredData && <JsonLd data={faqJsonLd(all)} />}
    </Section>
  );
}

/** A homepage's grouped FAQ, resolved against its stats. */
export const homeFaqSections = (sections: FaqSection[], stats: ContentStats) =>
  sections.map((s) => ({ title: s.title, items: homeFaqItems(s.items, stats) }));

/**
 * The page shell every HTML page shares (site bar, page header, footer) and
 * the typographic primitives pages compose: sections, panels, eyebrows,
 * inline stats, buttons, chips and table cells.
 */
import React from "react";
import { AIRLINES, SITES, type SiteConfig, liveAirlineSites } from "../airlines/registry";
import { type ClientScript, clientScriptSrc } from "../client/bundle";
import { ShellBanner } from "./shell-banner";
import {
  EYEBROW_TEXT,
  PANEL_PAD,
  SURFACE,
  TABLE,
  TABLE_FRAME,
  TABLE_FRAME_EARLY,
} from "./ui/box-classes";
import { fmt } from "./ui/format";
import { SLASHED_AIRPORT_WORDS } from "./ui/slashed-airport-words";

/** A page's browser bundle, content-hashed; nothing when it isn't built. */
export function ClientScriptTag({ name }: { name: ClientScript }) {
  const src = clientScriptSrc(name);
  return src ? <script src={src} defer /> : null;
}

export interface Link {
  href: string;
  label: string;
}

/** The hub home's flight-check panel: the menu's "Check a flight" lands on it. */
export const HUB_CHECK_ANCHOR = "check";

/** The hub home's route comparison form: where a planner address lands there. */
export const HUB_COMPARE_ANCHOR = "hub-compare-route";

/** The home page's list of aircraft, which ?filter= and ?q= narrow. */
export const AIRCRAFT_LIST_ANCHOR = "aircraft-list";

/** The public repository: the site's source and its only contact. */
export const REPO_URL = "https://github.com/martinamps/ua-starlink-tracker";

/** Inline prose link. */
export const LINK = "text-accent hover:underline";

/**
 * Primary nav, one list for the site bar and the footer so the two never
 * disagree on a label. Feature-gated exactly like the routes themselves.
 */
export function primaryNavLinks(site: SiteConfig): Link[] {
  const f = site.features;
  return [
    ...(f.checkFlightPage ? [{ href: "/check-flight", label: "Check a flight" }] : []),
    // The hub's check is the home page's first panel; its answer pages
    // (/check-flight/{number}/{date}) are reached from that form.
    ...(!f.checkFlightPage && site.scope === "ALL"
      ? [{ href: `/#${HUB_CHECK_ANCHOR}`, label: "Check a flight" }]
      : []),
    ...(f.routePlannerPage ? [{ href: "/route-planner", label: "Route planner" }] : []),
    ...(f.airlinesPages ? [{ href: "/airlines", label: "Airlines" }] : []),
    ...(f.fleetPage ? [{ href: "/fleet", label: "Fleet" }] : []),
    ...(f.routesPage ? [{ href: "/routes", label: "Live routes" }] : []),
    ...(f.timelinePage ? [{ href: "/timeline", label: "Timeline" }] : []),
    ...(f.chromeExtension ? [{ href: "/chrome", label: "Extension" }] : []),
    // The page sets the tracker up in Claude and other AI assistants; "MCP" named the protocol.
    ...(f.mcpPage ? [{ href: "/mcp", label: "AI assistants" }] : []),
  ];
}

/** Brand text for the site bar. The hub keeps its comparison-intent name so
 * it never reads as a rival "X Starlink Tracker" to its own tenants. */
function brandName(site: SiteConfig): string {
  if (site.scope === "ALL") return "Airlines with Starlink";
  return `${AIRLINES[site.scope]?.shortName ?? site.brand.title} Starlink Tracker`;
}

/** Who runs the site, on every page: an airline's own tracker can carry
 * nearly the same name, and a visitor should never take one for the other.
 * The hub names no airline; a tenant names only its own. "Community-oriented",
 * never "community-run": one person runs the site (README). */
export function independenceLine(site: SiteConfig): string {
  return `Independent, community-oriented and open source. Not affiliated with ${independentOf(site)} or SpaceX.`;
}

const independentOf = (site: SiteConfig) =>
  site.scope === "ALL" ? "any airline" : (AIRLINES[site.scope]?.name ?? "the airline");

/**
 * The line above as one sentence for a page's own text, and no more than it
 * says. The line is page chrome and marked out of snippets (NoSnippet), which
 * by the engines' accounts also keeps it out of AI answers, so nothing a
 * search engine or an assistant may quote said the site is not the airline's.
 * /methodology says it once, unmarked.
 */
export function independenceSentence(site: SiteConfig): string {
  return `This site is independent, community-oriented and open source, and is not affiliated with ${independentOf(site)} or SpaceX.`;
}

/**
 * Page chrome a search engine should not show as the text under a result: on
 * Bing our home page's snippet was the menu, and /routes' was the independence
 * line. `data-nosnippet` keeps the words out of snippets (and, by both
 * engines' accounts, out of AI answers) while they stay indexed. Google
 * honours it only on `div`, `span` and `section`, so `nav`, `p` and `footer`
 * cannot carry it themselves. `contents` gives the wrapper no box: its
 * children lay out as the children of its parent, as they did without it.
 * Never around a heading, a count, a verdict or anything else a page answers
 * with.
 */
function NoSnippet({ children }: { children: React.ReactNode }) {
  return (
    <div data-nosnippet="" className="contents">
      {children}
    </div>
  );
}

// A menu this short fits beside the name on a 390px phone (Qatar's three).
const SHORT_MENU = 3;
const WRAPPING_MENU = "flex min-w-0 flex-wrap gap-x-4 gap-y-1 whitespace-nowrap sm:gap-x-5";
const SCROLLING_MENU =
  "flex min-w-0 gap-x-4 whitespace-nowrap max-sm:-mx-4 max-sm:w-[calc(100%+2rem)] max-sm:overflow-x-auto max-sm:pr-10 max-sm:pl-4 max-sm:py-1.5 max-sm:[mask-image:linear-gradient(to_right,#000_calc(100%-2.5rem),transparent)] max-sm:[scrollbar-width:none] max-sm:has-[:focus-visible]:flex-wrap max-sm:has-[:focus-visible]:[mask-image:none] sm:flex-wrap sm:gap-x-5 sm:gap-y-1";

function SiteBar({ site, currentPath }: { site: SiteConfig; currentPath?: string }) {
  const links = primaryNavLinks(site);
  const isCurrent = (href: string) =>
    currentPath === href || (href !== "/" && currentPath?.startsWith(`${href}/`));
  return (
    <nav
      aria-label="Primary"
      className={`relative mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-6 border-b border-subtle text-sm ${links.length > SHORT_MENU ? "pt-3 sm:gap-y-2 sm:py-3" : "gap-y-2 py-3"}`}
    >
      <a
        href="/"
        className="font-display text-lg text-primary hover:text-accent transition-colors"
        aria-current={currentPath === "/" ? "page" : undefined}
      >
        {brandName(site)}
      </a>{" "}
      {/* On a phone a longer menu is one row that scrolls sideways, edge to
          edge, instead of two that wrap: every link stays in the HTML, and the
          faded right edge says there is more. Keyboard focus in it unrolls the
          row (a browser scrolls a half-shown link only partly into view);
          :focus-visible, so a tap never moves a link under the finger. From
          sm up the links wrap beside the name as before. */}
      {links.length > 0 && (
        <ul className={links.length > SHORT_MENU ? SCROLLING_MENU : WRAPPING_MENU}>
          {links.map((l) => (
            <React.Fragment key={l.href}>
              <li>
                <a
                  href={l.href}
                  aria-current={isCurrent(l.href) ? "page" : undefined}
                  // A 25px target: bare, a link was 17px tall, under the 24px
                  // WCAG 2.5.8 asks. Padding on an inline box widens what a
                  // tap hits and moves no line, so the bar keeps its height.
                  className={
                    isCurrent(l.href)
                      ? "py-1 text-primary"
                      : "py-1 text-secondary hover:text-accent transition-colors"
                  }
                >
                  {l.label}
                </a>
              </li>{" "}
            </React.Fragment>
          ))}
        </ul>
      )}
    </nav>
  );
}

/** Small uppercase label above a panel's content. */
export const EYEBROW = `mb-3 ${EYEBROW_TEXT}`;
export const PANEL = `${SURFACE} p-5`;
/** Section frames for bodies that don't use <Section>: reading width and data width. */
export const SECTION = "relative mx-auto mb-8 w-full max-w-3xl";
export const SECTION_WIDE = "relative mx-auto mb-8 w-full max-w-6xl";
/**
 * For a row that holds one line beside another at the default font: it wraps
 * once the page column is under 17rem. rem in a container query is the root's
 * font size, so this follows a reader's larger text; at the default size the
 * column of a 320px phone is 18rem, so the rule never fires and the row is
 * drawn as before. The column is PageShell's <main>.
 */
export const WRAP_AT_LARGE_TEXT = "@max-[17rem]/main:flex-wrap";
// wrap-break-word is the last resort for a word wider than a phone's column;
// headingWords offers the better break first, in an airport's name.
const H1 =
  "font-display text-3xl sm:text-4xl tracking-tight text-primary text-balance wrap-break-word";
export const H2 = "font-display text-xl text-primary wrap-break-word";

// Longest first, so "Wilkes-Barre/Scranton" is never matched by a shorter
// word that it ends with. A match stands alone: not inside a longer word or
// a path.
const SLASHED_AIRPORT_WORD = new RegExp(
  `(?<![\\p{L}\\p{N}/-])(?:${[...SLASHED_AIRPORT_WORDS]
    .sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")})(?![\\p{L}\\p{N}/-])`,
  "gu"
);

/** Where a browser may break a line by itself: at a space, and after a hyphen. */
const breaksBefore = (text: string, i: number) => text[i] === " " || text[i - 1] === "-";

/**
 * A heading's words, with a break inside a slashed airport name that is wider
 * than the heading's column. A browser breaks after a hyphen by itself but
 * keeps "Carbondale/Murphysboro" whole, and at the display size that one word
 * is wider than a 390px phone's column.
 *
 * The run a browser would not break, the name with whatever is tied to it
 * ("Arcata/Eureka\u00a0(ACV)", "Barre/Scranton" after "Wilkes-"), sits in a
 * box of its own. The box moves to the next line whole, as the unbroken run
 * did, so "Seattle/Tacoma" is split nowhere it fitted before, and a code
 * stays tied to its city; only a box wider than the column wraps inside, at
 * the slash. Only the table's own names get one: "N/A", "and/or" and "24/7"
 * stay as they are.
 *
 * `label` is the heading's name when a break was put in: a browser hands a
 * screen reader the two halves with a space between them ("Carbondale/
 * Murphysboro"), and the label says the name as written.
 */
function headingWords(title: React.ReactNode): { words: React.ReactNode; label?: string } {
  if (typeof title !== "string" || !title.includes("/")) return { words: title };
  // Where a break is offered: after each slash of an airport's name.
  const cuts: number[] = [];
  for (const match of title.matchAll(SLASHED_AIRPORT_WORD)) {
    for (let i = match.index; i < match.index + match[0].length; i++) {
      if (title[i] === "/") cuts.push(i + 1);
    }
  }
  if (cuts.length === 0) return { words: title };
  const words: React.ReactNode[] = [];
  let done = 0;
  for (let c = 0; c < cuts.length; ) {
    const slash = cuts[c] - 1;
    let start = slash;
    while (start > done && !breaksBefore(title, start)) start--;
    if (title[start] === " ") start++;
    let end = slash + 1;
    while (end < title.length && !breaksBefore(title, end)) end++;
    // One box for the whole run, with every cut that falls in it: two names
    // tied by an arrow or a no-break space share a run, and a box each
    // printed the second name's end twice.
    const halves: string[] = [];
    let cut = start;
    for (; c < cuts.length && cuts[c] <= end; c++) {
      halves.push(title.slice(cut, cuts[c]));
      cut = cuts[c];
    }
    halves.push(title.slice(cut, end));
    words.push(
      title.slice(done, start),
      <span key={start} className="inline-block max-w-full">
        {halves.map((half, k) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the halves of one fixed run, never reordered
          <React.Fragment key={k}>
            {k > 0 && <wbr />}
            {half}
          </React.Fragment>
        ))}
      </span>
    );
    done = end;
  }
  words.push(title.slice(done));
  return { words, label: title };
}

type Box = React.HTMLAttributes<HTMLElement> & { as?: "div" | "section" | "nav" | "aside" };

/** The surface card. Padding is a prop, not a className, so it never fights p-5. */
export function Panel({
  as: Tag = "div",
  pad = "md",
  className = "",
  children,
  ...rest
}: Box & { pad?: keyof typeof PANEL_PAD }) {
  return (
    <>
      <Tag className={`${SURFACE} ${PANEL_PAD[pad]} ${className}`} {...rest}>
        {children}
      </Tag>{" "}
    </>
  );
}

/** Pass a margin class to replace the default mb-3. */
export function Eyebrow({
  as: Tag = "div",
  className = "mb-3",
  htmlFor,
  children,
}: {
  as?: "div" | "h2" | "h3" | "span" | "label";
  className?: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  // A block eyebrow is followed by a space: it draws nothing beside a block,
  // and keeps the label off the next word in the page's plain text.
  return (
    <>
      <Tag className={`${EYEBROW_TEXT} ${className}`} {...(htmlFor ? { htmlFor } : {})}>
        {children}
      </Tag>
      {Tag !== "span" && Tag !== "label" && " "}
    </>
  );
}

export function SectionTitle({
  className = "",
  children,
}: { className?: string; children: React.ReactNode }) {
  const heading = headingWords(children);
  return (
    <>
      <h2 className={`${H2} ${className}`} aria-label={heading.label}>
        {heading.words}
      </h2>{" "}
    </>
  );
}

const STAT_SIZE = { md: "text-3xl", lg: "text-4xl", xl: "text-5xl sm:text-6xl" } as const;

/** A headline number: display face, aligned figures, an optional muted unit. */
export function StatValue({
  size = "md",
  accent = false,
  unit,
  className = "",
  children,
}: {
  size?: keyof typeof STAT_SIZE;
  accent?: boolean;
  unit?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <div
        className={`font-display ${STAT_SIZE[size]} leading-none tabular-nums ${accent ? "text-accent" : "text-primary"} ${className}`}
      >
        {children}
        {unit && <span className="text-base text-muted"> {unit}</span>}
      </div>{" "}
    </>
  );
}

/** Shown only on keyboard focus, in the corner of its `relative` parent. */
const SKIP_LINK =
  "sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-2 focus:z-50 focus:rounded focus:border focus:border-accent focus:bg-surface-elevated focus:px-3 focus:py-2 focus:text-sm focus:text-primary";

/**
 * A way past a long run of links for a keyboard: first Tab stop of its
 * `relative` section, landing on the `SkipTarget` after the run. The page's
 * own skip link jumps the site bar; this jumps a list that can hold hundreds
 * of stops before the footer.
 */
export function SkipLink({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <>
      <a href={`#${to}`} className={SKIP_LINK}>
        {children}
      </a>{" "}
    </>
  );
}

/** A space in the page's plain text where a margin draws the gap on screen
 * ("103/104 95%", "76 ft"): a crawler that doesn't render, or a reader that
 * ignores layout, gets a word break, and the page draws nothing more. */
export function TextGap() {
  return <span className="sr-only"> </span>;
}

/** Where a SkipLink lands: focusable by script only, so the next Tab moves on from here. */
export function SkipTarget({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <>
      <p id={id} tabIndex={-1} className="sr-only">
        {children}
      </p>{" "}
    </>
  );
}

type ButtonVariant = "primary" | "secondary";
type ButtonSize = "sm" | "md" | "lg";

// A bordered button's edge is border-neutral, like a field's: 3.2:1 on a panel
// where border-subtle is 1.3:1 (WCAG 1.4.11 asks 3:1 of a control's boundary).
// On hover a primary button's text goes to white: the accent on its own
// deepened tint fell to 3.8:1. A label keeps one line while it fits; one wider
// than the column, as a long label is at a reader's larger font on a phone,
// runs to a second line (max-w-full, centered) instead of past the screen.
const BUTTON: Record<`${ButtonVariant}-${ButtonSize}`, string> = {
  "primary-sm":
    "inline-flex max-w-full cursor-pointer items-center justify-center rounded text-center border border-accent bg-accent/20 px-3 py-1.5 font-display text-sm text-accent transition-colors hover:bg-accent/30 hover:text-primary",
  "primary-md":
    "inline-flex max-w-full cursor-pointer items-center justify-center rounded text-center border border-accent bg-accent/20 px-5 py-2 font-display text-accent transition-colors hover:bg-accent/30 hover:text-primary",
  "primary-lg":
    "inline-flex max-w-full cursor-pointer items-center justify-center rounded text-center border border-accent bg-accent/20 px-5 py-3 font-display text-accent transition-colors hover:bg-accent/30 hover:text-primary",
  "secondary-sm":
    "inline-flex max-w-full cursor-pointer items-center justify-center rounded text-center border border-neutral bg-surface-elevated px-3 py-1.5 font-display text-sm text-secondary transition-colors hover:border-accent hover:text-accent",
  "secondary-md":
    "inline-flex max-w-full cursor-pointer items-center justify-center rounded text-center border border-neutral bg-surface-elevated px-5 py-2 font-display text-secondary transition-colors hover:border-accent hover:text-accent",
  "secondary-lg":
    "inline-flex max-w-full cursor-pointer items-center justify-center rounded text-center border border-neutral bg-surface-elevated px-5 py-3 font-display text-secondary transition-colors hover:border-accent hover:text-accent",
};

/** Classes for a <button> or a link styled as one. */
export function buttonClass(variant: ButtonVariant = "primary", size: ButtonSize = "md"): string {
  return BUTTON[`${variant}-${size}`];
}

export function ButtonLink({
  variant = "primary",
  size = "md",
  className = "",
  children,
  ...rest
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  return (
    <a className={`${buttonClass(variant, size)} ${className}`} {...rest}>
      {children}
    </a>
  );
}

const CHIP = {
  sm: "inline-block rounded border border-subtle bg-surface-elevated px-2.5 py-1 font-mono text-xs text-secondary transition-colors hover:border-accent hover:text-accent",
  md: "inline-block rounded border border-subtle bg-surface-elevated px-2.5 py-1 font-mono text-sm text-secondary transition-colors hover:border-accent hover:text-accent",
} as const;

export const chipClass = (size: keyof typeof CHIP = "md") => CHIP[size];

/** A chip that is a toggle button: the chip's look, with its pressed state
 * (aria-pressed) drawn in the accent, as the fleet filters draw theirs. Its
 * edge is a control's (border-neutral, 3:1), not a link chip's. Words in the
 * body face, not the chip's code face: these are words, not codes. */
export const TOGGLE_CHIP =
  "inline-flex min-h-8 items-center justify-center rounded border border-neutral bg-surface-elevated px-1 py-1 text-center text-xs leading-tight text-secondary transition-colors hover:border-accent hover:text-accent aria-pressed:border-accent aria-pressed:bg-accent/20 aria-pressed:text-accent";

/** A small link tag: flight numbers, routes, airline pairs. */
export function Chip({
  href,
  rel,
  size = "md",
  children,
}: {
  href: string;
  rel?: "nofollow";
  size?: keyof typeof CHIP;
  children: React.ReactNode;
}) {
  // Chips sit in a wrapping flex row, where the space after one draws nothing
  // and keeps its label off the next one's in the page's plain text.
  return (
    <>
      <a href={href} rel={rel} className={CHIP[size]}>
        {children}
      </a>{" "}
    </>
  );
}

export function PageHeader({
  eyebrow,
  title,
  figure,
  answer,
  answerNote,
  dek,
  children,
  phoneLead,
}: {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  /** One figure set apart under the title, before any prose: the number a
   * reader takes in at a glance, with its own date and credit. */
  figure?: React.ReactNode;
  /** A short line the reader came for (is it free?), between title and dek. */
  answer?: React.ReactNode;
  /** One short line under the answer for what the reader asks next, each part
   * linked to its page. It stays with the answer, above a phone's lead. */
  answerNote?: React.ReactNode;
  dek?: React.ReactNode;
  /** Anything that belongs to the header but isn't prose — a stat strip. */
  children?: React.ReactNode;
  /**
   * What follows the header, which a phone shows straight after the answer:
   * a form a first screen would otherwise cut off under the dek. The HTML
   * keeps header, dek, then this; only a phone's drawing order differs, so
   * from `sm` up nothing moves. It relies on the page's <main> being a flex
   * column (PageShell).
   */
  phoneLead?: React.ReactNode;
}) {
  const heading = headingWords(title);
  const top = (
    <>
      {eyebrow && <Eyebrow className="mb-2">{eyebrow}</Eyebrow>}
      {eyebrow && " "}
      <h1 className={H1} aria-label={heading.label}>
        {heading.words}
      </h1>{" "}
      {figure && (
        <>
          <div className="mt-3">{figure}</div>{" "}
        </>
      )}
      {answer && (
        <>
          <p className="mx-auto mt-2 max-w-2xl text-base text-primary text-pretty">{answer}</p>{" "}
        </>
      )}
      {answerNote && (
        <>
          <p className="mx-auto mt-1.5 max-w-2xl text-sm text-secondary">{answerNote}</p>{" "}
        </>
      )}
    </>
  );
  const rest = (
    <>
      {dek && <p className="mx-auto mt-2 max-w-2xl text-base text-secondary text-pretty">{dek}</p>}{" "}
      {children && <div className="mt-3">{children}</div>}
    </>
  );
  if (!phoneLead) {
    return (
      <>
        <header className="relative mx-auto w-full max-w-3xl pt-6 pb-5 sm:pt-8 sm:pb-6 text-center">
          {top}
          {rest}
        </header>{" "}
      </>
    );
  }
  return (
    <>
      <header
        // A note is one more line above a phone's lead, so the header gives
        // some of its own padding back and the lead keeps most of its place.
        className={`relative mx-auto w-full max-w-3xl pt-6 text-center max-sm:-order-2 sm:pt-8 ${answerNote ? "max-sm:pt-3 max-sm:pb-3" : "max-sm:pb-4"}`}
      >
        {top}
      </header>{" "}
      <div className="relative mx-auto w-full max-w-3xl pb-5 text-center max-sm:-mt-2 sm:pb-6">
        {rest}
      </div>{" "}
      <div className="max-sm:-order-1">{phoneLead}</div>
    </>
  );
}

export function Section({
  title,
  dek,
  wide = false,
  bare = false,
  id,
  className = "",
  children,
}: {
  title?: React.ReactNode;
  dek?: React.ReactNode;
  /** max-w-6xl for data-dense sections; the default is the max-w-3xl reading width. */
  wide?: boolean;
  /** Skip the panel around the body, for content that brings its own cards. */
  bare?: boolean;
  id?: string;
  className?: string;
  children: React.ReactNode;
}) {
  // The space after the section draws nothing between blocks, but keeps its
  // last word off the next section's first in the page's plain text.
  return (
    <>
      <section id={id} className={`${wide ? SECTION_WIDE : SECTION} ${className}`}>
        {title && <SectionTitle>{title}</SectionTitle>}{" "}
        {dek && <p className="mt-1 text-sm text-secondary text-pretty">{dek}</p>}{" "}
        {bare ? (
          <div className={title || dek ? "mt-4" : ""}>{children}</div>
        ) : (
          <Panel className={title || dek ? "mt-4" : ""}>{children}</Panel>
        )}
      </section>{" "}
    </>
  );
}

/** A number inside a sentence: same face as the prose, heavier and aligned. */
export function StatInline({ n, children }: { n?: number; children?: React.ReactNode }) {
  return (
    <strong className="font-semibold text-primary tabular-nums">
      {n !== undefined ? fmt(n) : children}
    </strong>
  );
}

const TH = `border-b border-subtle pb-2 pr-3 last:pr-0 text-left ${EYEBROW_TEXT}`;
const TD = "border-b border-subtle py-2 tabular-nums";

/** A data table. In a column narrower than 15rem, which a phone gives at a
 * larger browser font, each row becomes a line of its cells that wraps, so
 * the table never pushes the page sideways; wider, it is a plain table.
 * `stackEarly` moves that to 17.5rem, for a table whose cells need more than
 * 15rem side by side (a long airport name, a date and time, a bar), which a
 * phone under about 350px wide gives at the default font. */
export function DataTable({
  className = "",
  stackEarly = false,
  children,
  ...rest
}: React.TableHTMLAttributes<HTMLTableElement> & { stackEarly?: boolean }) {
  return (
    <div className={stackEarly ? TABLE_FRAME_EARLY : TABLE_FRAME}>
      <table className={className ? `${TABLE} ${className}` : TABLE} {...rest}>
        {children}
      </table>
    </div>
  );
}

export function Th({
  numeric = false,
  optional = false,
  className = "",
  children,
}: {
  numeric?: boolean;
  /** Hidden below sm — for low-priority columns. */
  optional?: boolean;
  className?: string;
  children?: React.ReactNode;
}) {
  // The space after a cell draws nothing in a table row, and keeps the
  // cell's last word off the next cell's first in the page's plain text.
  return (
    <>
      <th
        scope="col"
        className={`${TH} ${numeric ? "text-right" : ""} ${optional ? "hidden sm:table-cell" : ""}${className ? ` ${className}` : ""}`}
      >
        {children}
      </th>{" "}
    </>
  );
}

export function Td({
  numeric = false,
  optional = false,
  label,
  labelInline = false,
  className = "",
  children,
}: {
  numeric?: boolean;
  optional?: boolean;
  /** Shown above the cell only once DataTable stacks its rows and hides the
   * headings; give it to a cell whose value doesn't say what it is (a bare
   * count). Screen readers keep the heading and skip this. */
  label?: string;
  /** Draw the label just before the value on its line, not above it: for a
   * one-character mark such as "#" before a rank. */
  labelInline?: boolean;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <>
      <td
        className={`${TD} ${numeric ? "text-right" : ""} ${optional ? "hidden sm:table-cell" : ""} ${className}`}
        data-label={label}
        data-label-inline={label && labelInline ? "" : undefined}
      >
        {children}
      </td>{" "}
    </>
  );
}

/** Footer links wrap onto several rows on a phone; the padding keeps each a
 * 24px-tall target (WCAG 2.5.8) where rows of 16px text would sit 4px apart.
 * From lg up each group is one row, spaced by its own margin. */
const FOOTER_LINK = "inline-block py-1 lg:py-0 text-secondary hover:text-primary transition-colors";

/**
 * One-line cross-domain footer links, rendered on every site. Registry-derived
 * (live sites only) and plain followed links — the sister domains are the same
 * publisher, so no nofollow. The hub, whose site bar already carries
 * /airlines, links only its sisters.
 */
function CrossSiteLinks({ site }: { site: SiteConfig }) {
  const links: Link[] = liveAirlineSites()
    .filter(({ site: s }) => s.key !== site.key)
    .map(({ site: s, airline }) => ({
      href: `https://${s.canonicalHost}/`,
      label: `${airline.shortName} Starlink Tracker`,
    }));
  if (site.scope !== "ALL") {
    links.push({
      href: `https://${SITES.airline.canonicalHost}/airlines`,
      label: "All airlines with Starlink",
    });
  }
  // data-cross-site-links marks the block as a deliberate cross-tenant
  // mention — the tenant-matrix canary sweep strips it before scanning.
  return (
    <div data-cross-site-links className="mt-3 text-xs text-muted">
      Also tracking:{" "}
      {links.map((l, i) => (
        <React.Fragment key={l.href}>
          {i > 0 && <span className="mx-1.5 text-subtle">·</span>}
          <a href={l.href} className={FOOTER_LINK}>
            {l.label}
          </a>
        </React.Fragment>
      ))}
    </div>
  );
}

/**
 * Internal nav for the secondary URL families (/newly-equipped, /install-rate,
 * /embed). They are sitemapped and indexable, so without an inbound href from
 * a real page they are orphans — no PageRank path in and no way for a human to
 * find them. The server builds this list from the same sitePages() filter the
 * sitemap uses (feature flag AND data gate), so a link here can never point at
 * a 404, and the current page is dropped so nothing self-links.
 */
function PageNavLinks({ links }: { links?: Link[] }) {
  if (!links?.length) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs">
      {links.map((l, i) => (
        <React.Fragment key={l.href}>
          {i > 0 && <span className="text-subtle">·</span>}
          <a href={l.href} className={FOOTER_LINK}>
            {l.label}
          </a>
        </React.Fragment>
      ))}
    </div>
  );
}

/** /chrome is canonical on United's site, so other hosts link there directly
 * rather than through a cross-domain canonical. That link is a deliberate
 * cross-tenant mention, marked like CrossSiteLinks. */
function ChromeExtensionLink({ site }: { site: SiteConfig }) {
  const className = FOOTER_LINK;
  if (site.key === SITES.united.key) {
    return (
      <a href="/chrome" className={className}>
        Chrome extension
      </a>
    );
  }
  return (
    <div data-cross-site-links className="inline">
      <a href={`https://${SITES.united.canonicalHost}/chrome`} className={className}>
        Chrome extension
      </a>
    </div>
  );
}

function SiteFooter({ site, pageLinks }: { site: SiteConfig; pageLinks?: Link[] }) {
  return (
    <footer className="relative mt-auto border-t border-subtle py-6 text-center text-sm text-muted">
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4">
        <a
          href="https://x.com/martinamps"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center py-1 lg:py-0 text-secondary hover:text-primary transition-colors"
        >
          Built with{" "}
          <svg
            className="w-4 h-4 mx-1 text-danger"
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-label="Heart"
            role="img"
          >
            <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
          </svg>{" "}
          by @martinamps
        </a>
        <span className="text-subtle" aria-hidden="true">
          ·
        </span>
        <a href={REPO_URL} target="_blank" rel="noopener noreferrer" className={FOOTER_LINK}>
          GitHub
        </a>
        <span className="text-subtle" aria-hidden="true">
          ·
        </span>
        <a href="/privacy" className={FOOTER_LINK}>
          Privacy
        </a>
        <span className="text-subtle" aria-hidden="true">
          ·
        </span>
        <ChromeExtensionLink site={site} />
        {site.features.freePage && (
          <>
            <span className="text-subtle" aria-hidden="true">
              ·
            </span>
            <a href="/is-starlink-free" className={FOOTER_LINK}>
              Is it free?
            </a>
          </>
        )}
      </div>{" "}
      <PageNavLinks links={pageLinks} /> <CrossSiteLinks site={site} />
    </footer>
  );
}

/**
 * Outer frame for every page: background, site bar, footer. `children` is the
 * page header plus body.
 */
export function PageShell({
  site,
  currentPath,
  pageLinks,
  children,
}: {
  site: SiteConfig;
  currentPath?: string;
  pageLinks?: Link[];
  children: React.ReactNode;
}) {
  // Above the site bar: the onboard passenger banner, where the server set one.
  const before = React.useContext(ShellBanner);
  // wrap-break-word: a word wider than its line (a domain, a path, a long
  // label at a reader's larger font) breaks rather than pushing the page
  // sideways. It moves only such a word, and never changes a box's width.
  return (
    <div className="w-full mx-auto px-4 sm:px-6 md:px-8 bg-base min-h-screen flex flex-col relative wrap-break-word">
      <div className="absolute inset-0 grid-pattern opacity-50 pointer-events-none" />
      {/* First in the tab order, shown only on focus: the site bar's links
          repeat on every page, and /fleet puts hundreds more before its end. */}
      <NoSnippet>
        <SkipLink to="main">Skip to content</SkipLink>
      </NoSnippet>{" "}
      {before}
      <NoSnippet>
        <SiteBar site={site} currentPath={currentPath} />{" "}
        <p
          data-independence
          className="relative mx-auto w-full max-w-6xl pt-2 text-xs text-muted text-balance"
        >
          {independenceLine(site)}
        </p>
      </NoSnippet>{" "}
      {/* A column like its parent, so each page's header and sections lay out
          exactly as they did as the shell's own children. */}
      <main
        id="main"
        tabIndex={-1}
        className="@container/main flex w-full flex-1 flex-col outline-none"
      >
        {children}
      </main>{" "}
      <NoSnippet>
        <SiteFooter site={site} pageLinks={pageLinks} />
      </NoSnippet>
    </div>
  );
}

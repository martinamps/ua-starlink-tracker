/**
 * /airlines' stated-counts chart: each airline's own dated count of aircraft
 * with Starlink as a line, and under it the same counts as a table with
 * their sources. Server-rendered inline SVG, no script; the geometry and the
 * rules it keeps are in count-lines-math.ts, the counts in count-history.ts.
 *
 * The SVG is laid out three times, for a phone, a tablet and a desktop
 * column, and the stylesheet shows one. A single SVG stretched to its box
 * would scale its lettering with the page, and names placed clear of the
 * lines at one width would sit on them at another.
 */
import { type CountPoint, type CountSeries, statedCountSeries } from "../../airlines/count-history";
import { formatFactDate } from "../../airlines/rollout-facts";
import { DataTable, Section, Td, Th } from "../layout";
import { fmt } from "../ui/format";
import {
  type ChartLayout,
  type PlacedSeries,
  TICK_GAP,
  VARIANTS,
  type VariantKey,
  byPeak,
  chartDescription,
  chartLayout,
  countWords,
  seriesColor,
  worthDrawing,
} from "./count-lines-math";
import { pathOf } from "./sparkline";

const TITLE = "Stated counts over time";

const SHOWN_AT: Record<VariantKey, string> = {
  phone: "block h-auto w-full max-w-sm sm:hidden",
  tablet: "hidden h-auto w-full max-w-2xl sm:block lg:hidden",
  desktop: "hidden h-auto w-full lg:block",
};

const INK = {
  primary: { fill: "var(--color-text-primary)" },
  secondary: { fill: "var(--color-text-secondary)" },
  muted: { fill: "var(--color-text-muted)" },
};
const HAIRLINE = { stroke: "var(--color-border)" };
const SURFACE = "var(--color-surface)";
const MARK_R = 4;

const whose = (p: CountPoint) =>
  p.by === "airline" ? "The airline's own" : "A publisher's report";
/** The same, with what the source leaves open about the count. */
const whoseInFull = (p: CountPoint) => `${whose(p)}${p.note ? `. ${p.note}` : ""}`;

function Line({ placed }: { placed: PlacedSeries }) {
  const { series, color, marks, label } = placed;
  return (
    <g data-count-line={series.slug}>
      {marks.length > 1 && (
        <path
          d={pathOf(marks.map((m) => [m.x, m.y] as const))}
          fill="none"
          stroke={color}
          strokeWidth={2}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}
      {marks.map((m) => (
        <g key={m.point.on}>
          <title>
            {`${series.name}: ${countWords(m.point)} on ${formatFactDate(m.point.on)}. ${whose(m.point)}, ${m.point.source.label}.${m.point.note ? ` ${m.point.note}.` : ""}`}
          </title>
          {/* A wider target than the mark, so the browser's own tooltip is easy to reach. */}
          <circle cx={m.x} cy={m.y} r={MARK_R * 2.5} fill="transparent" />
          {m.point.atLeast ? (
            <circle
              cx={m.x}
              cy={m.y}
              r={MARK_R - 1}
              fill={SURFACE}
              stroke={color}
              strokeWidth={2}
            />
          ) : (
            <circle cx={m.x} cy={m.y} r={MARK_R} fill={color} stroke={SURFACE} strokeWidth={2} />
          )}
        </g>
      ))}
      {label.leader && (
        <line
          x1={label.leader[0]}
          y1={label.leader[1]}
          x2={label.leader[2]}
          y2={label.leader[3]}
          style={{ stroke: "var(--color-text-muted)" }}
          strokeWidth={1}
        />
      )}
      {/* The name wears the text inks, never the line's colour; the surface-coloured
          outline keeps it readable where it crosses a gridline. */}
      <text
        x={label.x}
        y={label.y}
        stroke={SURFACE}
        strokeWidth={3}
        strokeLinejoin="round"
        paintOrder="stroke"
      >
        <tspan style={INK.secondary}>{label.name}</tspan>{" "}
        <tspan style={INK.primary} fontWeight={600}>
          {label.value}
        </tspan>
      </text>
    </g>
  );
}

function Plot({
  layout,
  variant,
  description,
}: { layout: ChartLayout; variant: VariantKey; description: string }) {
  const { width, height, font, left, gridRight } = layout;
  const small = font - 1;
  const titleId = `stated-counts-${variant}-title`;
  const descId = `stated-counts-${variant}-desc`;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className={SHOWN_AT[variant]}
      role="img"
      aria-labelledby={`${titleId} ${descId}`}
      fontSize={font}
      data-count-chart={variant}
    >
      <title id={titleId}>Aircraft with Starlink, as each airline stated it</title>
      <desc id={descId}>{description}</desc>
      {layout.panels.map((panel) => (
        <g key={panel.top}>
          {panel.caption && (
            <text x={left} y={panel.captionY} fontSize={small} style={INK.muted}>
              {panel.caption}
            </text>
          )}
          {panel.ticks.map((t) => (
            <g key={t.value}>
              <line x1={left} x2={gridRight} y1={t.y} y2={t.y} style={HAIRLINE} strokeWidth={1} />
              <text
                x={left - TICK_GAP}
                y={t.y + small * 0.35}
                textAnchor="end"
                fontSize={small}
                style={{ ...INK.muted, fontVariantNumeric: "tabular-nums" }}
              >
                {fmt(t.value)}
              </text>
            </g>
          ))}
          {panel.series.map((placed) => (
            <Line key={placed.series.slug} placed={placed} />
          ))}
        </g>
      ))}
      {layout.months.map((m) => (
        <g key={m.x}>
          <line
            x1={m.x}
            x2={m.x}
            y1={layout.axisY}
            y2={layout.axisY + 4}
            style={HAIRLINE}
            strokeWidth={1}
          />
          {m.label && (
            <text
              x={m.x}
              y={layout.axisY + 6 + small}
              textAnchor="middle"
              fontSize={small}
              style={INK.muted}
            >
              {m.label}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}

function SourceLink({ source }: { source: CountPoint["source"] }) {
  return (
    <>
      <a
        href={source.url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-accent hover:underline"
      >
        {source.label}
      </a>
      {source.mirror && (
        <>
          {" · "}
          <a
            href={source.mirror}
            target="_blank"
            rel="noopener noreferrer"
            className="text-secondary hover:underline"
          >
            archived copy
          </a>
        </>
      )}
    </>
  );
}

/** The stack-early frame's content box is 2.5rem under the table's width, so
 * 19rem here is a 21.5rem table. */
const WHOSE_COLUMN = "hidden sm:@min-[19rem]:table-cell";
const WHOSE_UNDER_SOURCE = "block text-xs text-muted sm:@min-[19rem]:hidden";
/** Once the rows stack and their headings are hidden, a count says what it
 * counts in words of its own: real text, so find-in-page reads it, which a
 * Td label (drawn by the stylesheet) is not. Screen readers keep the heading. */
const STACKED_ONLY = "hidden @max-[15rem]:inline";

/** What a reader without the chart gets: every count drawn, with its date,
 * whose figure it is and its source. Highest count first, then by date. */
function CountsTable({ series, all }: { series: CountSeries[]; all: readonly CountSeries[] }) {
  // Date, count and source side by side need about 16rem, so a 320px phone's
  // column (15.4rem) stacks them rather than pushing the sources past the
  // frame. With "Whose figure" too they need about 21.5rem: that column shows
  // only from sm and where the frame gives that much, which at the default
  // font it always does from sm; at a reader's larger font it folds back
  // under the source instead of pushing the table past its frame.
  return (
    <DataTable stackEarly>
      <thead>
        <tr>
          <Th>Date</Th>
          <Th numeric>With Starlink</Th>
          <Th className={WHOSE_COLUMN}>Whose figure</Th>
          <Th>Source</Th>
        </tr>
      </thead>
      {series.map((s) => (
        <tbody key={s.slug} data-count-rows={s.slug}>
          <tr>
            <th
              scope="rowgroup"
              colSpan={4}
              className="pt-4 pb-1 text-left font-normal text-primary"
            >
              <span
                aria-hidden="true"
                className="mr-2 inline-block h-2 w-2 rounded-full align-middle"
                style={{ background: seriesColor(all.indexOf(s)) }}
              />
              {s.name}
            </th>
          </tr>
          {s.points.map((p) => (
            <tr key={p.on}>
              <Td className="whitespace-nowrap text-secondary align-top pr-3">
                {formatFactDate(p.on)}
              </Td>
              <Td numeric className="text-primary align-top pr-3">
                {countWords(p)}
                <span aria-hidden="true" className={STACKED_ONLY}>
                  {" with Starlink"}
                </span>
              </Td>
              <Td className={`${WHOSE_COLUMN} text-secondary align-top pr-3`}>{whoseInFull(p)}</Td>
              <Td className="align-top">
                <SourceLink source={p.source} />
                <span className={WHOSE_UNDER_SOURCE}>{whoseInFull(p)}</span>
              </Td>
            </tr>
          ))}
        </tbody>
      ))}
    </DataTable>
  );
}

/** Nothing while fewer than four airlines have two dated counts: a chart of
 * dots would say less than the list above it. */
export function StatedCountsSection({ series = statedCountSeries() }: { series?: CountSeries[] }) {
  if (!worthDrawing(series)) return null;
  const description = chartDescription(series);
  const floors = series.some((s) => s.points.some((p) => p.atLeast));
  const counts = series.reduce((n, s) => n + s.points.length, 0);
  return (
    <Section
      id="stated-counts"
      title={TITLE}
      dek="Each point is a count of aircraft with Starlink on the date shown, given by the airline itself or reported by a named publisher; the airlines report on different days, so each line ends at its own last date."
      wide
    >
      <figure className="m-0" data-stated-counts="">
        {(Object.keys(VARIANTS) as VariantKey[]).map((key) => (
          <Plot
            key={key}
            variant={key}
            layout={chartLayout(series, VARIANTS[key])}
            description={description}
          />
        ))}
        {floors && (
          <figcaption className="mt-3 flex items-center gap-2 text-xs text-muted">
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 shrink-0 rounded-full border-2"
              style={{ borderColor: "var(--color-text-secondary)" }}
            />
            A ring is a count the airline gave as “more than”; the line is drawn at that number.
          </figcaption>
        )}
      </figure>
      <details className="mt-4 border-t border-subtle" data-count-table="">
        <summary className="cursor-pointer py-3 text-sm text-secondary">
          All {fmt(counts)} counts, each with its date and source
        </summary>
        <CountsTable series={byPeak(series)} all={series} />
      </details>
    </Section>
  );
}

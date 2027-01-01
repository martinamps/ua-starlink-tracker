/**
 * The hub's route comparer: /api/compare-route per airline, one bar each. The
 * form and its preset chips are RouteComparePanel (content/hub.tsx).
 */
import { KINDS_LEAD, aboutEven } from "../components/route-compare-copy";
import { approxProb, fmt, pct, probPct, shareLabel } from "../components/ui/format";
import { pillStyle } from "../components/ui/tone-classes";
import type { RouteCompareKind } from "../scripts/starlink-predictor";
import { esc } from "./esc";
import { meterHtml } from "./meter";
import { inTime } from "./timed-fetch";

interface Breakdown {
  label?: string;
  hint?: string;
  pct: number;
  equipped?: number | null;
  total?: number;
}

interface CompareResult {
  kind: RouteCompareKind;
  name: string;
  shortName?: string;
  reason?: string;
  /** On no_data: the airline flew the pair in this month, as `reason` says. */
  flownMonth?: string;
  /** On no_data: the pair is on record and no Starlink plane was seen on it, as `reason` says. */
  starlinkUnseen?: boolean;
  probability: number;
  /** The average odds of its regular flights on the pair, and that in words. */
  flightsAverage?: number;
  flightsSummary?: string;
  accentText?: string;
  accentColor?: string;
  routePlannerBase?: string | null;
  breakdown?: Breakdown[];
}

interface CompareBody {
  error?: string;
  origin?: string;
  destination?: string;
  results?: CompareResult[];
  /** The pair's flight-by-flight page, or null. */
  flights_page?: string | null;
}

function pill(href: string, text: string, color: string): string {
  const c = esc(color);
  return `<a href="${esc(href)}" class="ml-2 font-mono text-[9px] px-1.5 py-0.5 rounded-full whitespace-nowrap hover:underline" style="${pillStyle(c)};border:1px solid color-mix(in srgb,${c} 40%,transparent)">${esc(text)} →</a>`;
}

const shorten = (label?: string) =>
  String(label || "")
    .replace(/\s*Fleet$/i, "")
    .trim();

const fleetTip = (b: Breakdown) =>
  `${esc(fmt(b.equipped ?? 0))} of ${esc(fmt(b.total ?? 0))} ${esc(shorten(b.label))} aircraft have Starlink`;

function tip(cls: string, tipText: string, inner: string): string {
  if (!tipText) return `<span class="${cls}">${inner}</span>`;
  return `<span class="${cls} tip" tabindex="0" data-tip="${tipText}">${inner}</span>`;
}

/** One kind of plane and the share of its whole fleet that has Starlink. */
function kindRow(b: Breakdown, bar: boolean, color: string): string {
  const counts = b.equipped != null ? `${esc(b.equipped)}/${esc(b.total)} aircraft · ` : "";
  return `<div class="${bar ? "mt-1.5" : "mt-0.5"} ml-3"><div class="relative flex justify-between font-mono text-xs">${tip("tip-row text-secondary", b.hint ? `Flight numbers ${esc(b.hint)}` : "", esc(shorten(b.label)))}${tip("text-accent tip-l", b.equipped != null ? fleetTip(b) : "", `${counts}${b.equipped != null && b.total ? pct(b.equipped, b.total) : shareLabel(b.pct)}`)}</div>${bar ? meterHtml(b.pct, { color }) : ""}</div>`;
}

export function renderResult(a: CompareResult, O: string, D: string): string {
  const color = a.accentText || a.accentColor || "var(--color-accent)";
  // The planner's search, not the pair's page: a pair held one way round has none the other.
  const rp = a.routePlannerBase ? `${a.routePlannerBase}?origin=${O}&destination=${D}` : null;
  if (a.starlinkUnseen) {
    const search = rp ? pill(rp, "try a connection", color) : "";
    return `<div class="mb-3"><div class="flex justify-between items-center font-mono text-xs"><span class="text-primary">${esc(a.name)}${search}</span><span class="text-muted">—</span></div><div class="font-mono text-xs text-muted">${esc(a.reason)}</div></div>`;
  }
  if (a.kind === "no_data") {
    // A month it was flown is an answer, so it isn't dimmed like a gap.
    const [box, name, line] = a.flownMonth
      ? ["mb-3", "text-primary", esc(a.reason)]
      : ["mb-3 opacity-60", "text-muted", "No route data yet"];
    return `<div class="${box}"><div class="flex justify-between items-center font-mono text-xs"><span class="${name}">${esc(a.name)}${rp ? pill(rp, "check route planner", color) : ""}</span><span class="text-muted">—</span></div><div class="font-mono text-xs text-muted">${line}</div></div>`;
  }
  const kinds = (bars: boolean) => (a.breakdown || []).map((b) => kindRow(b, bars, color)).join("");
  if (a.flightsAverage !== undefined) {
    const chip = probPct(a.flightsAverage) < 50 && rp ? pill(rp, "try a connection", color) : "";
    const depends = a.kind === "observed_mixed" ? `<div>${esc(a.reason)}</div>` : "";
    return `<div class="mb-4"><div class="flex justify-between items-center font-mono text-xs"><span class="text-primary">${esc(a.name)}${chip}</span><span class="text-accent">${esc(approxProb(a.flightsAverage))}</span></div><div class="font-mono text-xs text-secondary">${esc(a.flightsSummary)}.</div>${meterHtml(a.flightsAverage, { color })}<div class="mt-1.5 ml-3 font-mono text-xs text-muted">${depends}<div>${KINDS_LEAD}:</div></div>${kinds(false)}</div>`;
  }
  if (a.kind === "observed_mixed") {
    const head = `<div class="flex justify-between items-center font-mono text-xs"><span class="text-primary">${esc(a.name)}</span></div><div class="font-mono text-xs text-muted">${esc(a.reason)}</div>`;
    return `<div class="mb-3">${head}${kinds(true)}</div>`;
  }
  const first = (a.breakdown || [])[0];
  const pctTip = first && first.equipped != null ? fleetTip(first) : "";
  const chip =
    probPct(a.probability) < 50 && a.kind !== "type_rule" && rp
      ? pill(rp, "try a connection", color)
      : "";
  return `<div class="mb-3"><div class="flex justify-between items-center font-mono text-xs"><span class="text-primary">${esc(a.name)}${chip}</span>${tip("text-accent tip-l", pctTip, shareLabel(a.probability))}</div><div class="font-mono text-xs text-muted">${esc(a.reason)}</div>${meterHtml(a.probability, { color })}</div>`;
}

export function wireRouteCompare(): void {
  const form = document.getElementById("hub-compare-route") as HTMLFormElement | null;
  const out = document.getElementById("hub-compare-result");
  if (!form || !out) return;
  const footer = document.getElementById("hub-compare-footer");
  const plannerLink = document.getElementById("hub-compare-rp") as HTMLAnchorElement | null;
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;

  // A comparison that ends after a later one was asked for is dropped.
  let latest = 0;
  const compare = (origin: string, dest: string, day = "") => {
    const mine = ++latest;
    out.classList.remove("hidden");
    out.textContent = "Comparing…";
    inTime(async (signal) => {
      const r = await fetch(
        `/api/compare-route?origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(dest)}`,
        { signal }
      );
      return (await r.json()) as CompareBody;
    })
      .then((d) => {
        if (mine !== latest) return;
        if (d.error) {
          out.innerHTML = `<span class="text-warn font-mono text-xs">${esc(d.error)}</span>`;
          return;
        }
        const O = esc((d.origin || "").toUpperCase());
        const D = esc((d.destination || "").toUpperCase());
        const results = d.results || [];
        const list = d.flights_page + (day ? `?${new URLSearchParams({ date: day })}` : "");
        const board = d.flights_page
          ? `<p class="mt-1 font-mono text-xs"><a href="${esc(list)}" class="text-accent hover:underline">See each ${O} → ${D} flight →</a></p>`
          : "";
        const even = aboutEven(results)
          .map((s) => `<p class="mb-3 font-mono text-xs text-secondary">${esc(s)}</p>`)
          .join("");
        out.innerHTML =
          even + results.map((r) => renderResult(r, O, D)).join("") + board ||
          `<span class="font-mono text-xs text-muted">No tracked airline has data for a nonstop on ${O} ⇄ ${D}.</span>`;
        footer?.classList.remove("hidden");
        // The hub has no planner of its own; United's is the one that exists.
        if (plannerLink)
          plannerLink.href = `${plannerLink.href.replace(/\/route-planner.*$/, "/route-planner")}?origin=${O}&destination=${D}`;
      })
      .catch(() => {
        if (mine === latest) {
          out.textContent =
            "Couldn't compare this route. Check your connection and press Compare again.";
        }
      });
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    // The day a route typed in the flight box came with (wireCheckAny), once.
    const day = form.dataset.day;
    delete form.dataset.day;
    compare(field("origin").value, field("destination").value, day);
  });
  for (const btn of Array.from(document.querySelectorAll<HTMLElement>("[data-preset-origin]"))) {
    btn.addEventListener("click", () => {
      const o = btn.dataset.presetOrigin || "";
      const d = btn.dataset.presetDest || "";
      field("origin").value = o;
      field("destination").value = d;
      compare(o, d);
    });
  }
}

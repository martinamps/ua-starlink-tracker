/**
 * Datadog APM Tracer Module
 *
 * IMPORTANT: This module must be imported FIRST in server.ts before any other imports.
 * profiling and runtimeMetrics must stay disabled under Bun.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { redactOutboundSpan } from "./outbound-url";

export type Span = import("dd-trace").Span;

type TraceTags = Record<string, string | number>;
type TraceContextCarrier = Record<string, unknown>;

interface TracerLike {
  dogstatsd: {
    increment(name: string, value: number, tags?: TraceTags): void;
    gauge(name: string, value: number, tags?: TraceTags): void;
    distribution(name: string, value: number, tags?: TraceTags): void;
  };
  inject(context: unknown, format: unknown, record: TraceContextCarrier): void;
  scope(): { active(): Span | null };
  trace<T>(name: string, fn: (span: Span) => T | Promise<T>): T | Promise<T>;
  use(plugin: string, config?: Record<string, unknown>): TracerLike;
}

const isEnabled = process.env.DD_TRACE_ENABLED === "true";

const noopSpan = {
  addTags(_tags: TraceTags) {},
  context() {
    return null;
  },
  setTag(_name: string, _value: unknown) {},
} as unknown as Span;

const noopTracer: TracerLike = {
  dogstatsd: {
    distribution(_name, _value, _tags) {},
    gauge(_name, _value, _tags) {},
    increment(_name, _value, _tags) {},
  },
  inject(_context, _format, _record) {},
  scope() {
    return { active: () => null };
  },
  trace(_name, fn) {
    return fn(noopSpan);
  },
  use(_plugin, _config) {
    return noopTracer;
  },
};

/** Exported so a test can pin the privacy settings without starting dd-trace. */
export const TRACER_OPTIONS = {
  service: process.env.DD_SERVICE || "ua-starlink-tracker",
  env: process.env.DD_ENV || "development",
  version: process.env.DD_VERSION || "unknown",
  // No global `airline` tag: DogStatsD concatenates global + per-call tags
  // (airline:hawaiian,united). The default is injected per-call in metrics.ts.
  logInjection: true,
  profiling: false,
  runtimeMetrics: false,
  startupLogs: false,
  // Visitor addresses and request headers stay out of traces, whatever the
  // environment sets: no client-IP collection (http.client_ip) and no
  // header-to-tag mapping (http.useragent and friends). Spans carry the
  // bounded client_class instead (src/server/app.ts).
  clientIpEnabled: false,
  headerTags: [],
  // Disable auto-instrumentation by default — `net`/`dns` plugins trace
  // Playwright pipe FDs (tcp.connect localhost:0 noise). Re-enable only fetch.
  plugins: false,
} satisfies import("dd-trace").TracerOptions;

/**
 * Exported so a test can pin them. The Qatar schedule ingester hits one
 * endpoint ~6.7k times/day; blocklist it (the fetch plugin has no per-plugin
 * sampleRate). vendor.request keeps full-rate success/error/latency for those
 * calls. The request hook keeps credentials that ride in a URL (Slack webhook
 * path, Sheets API key) out of http.url (outbound-url.ts).
 */
export const FETCH_PLUGIN_OPTIONS = {
  blocklist: [/qoreservices\.qatarairways\.com/],
  hooks: { request: redactOutboundSpan },
};

let tracer: TracerLike = noopTracer;
let logFormat: unknown = null;

if (isEnabled) {
  const [{ default: ddTracer }, { default: ddFormats }] = await Promise.all([
    import("dd-trace"),
    import("dd-trace/ext/formats"),
  ]);

  ddTracer.init(TRACER_OPTIONS);

  tracer = ddTracer as unknown as TracerLike;
  tracer.use("fetch", FETCH_PLUGIN_OPTIONS);
  logFormat = ddFormats.LOG;
}

export async function withSpan<T>(
  name: string,
  fn: (span: Span) => Promise<T>,
  tags?: TraceTags
): Promise<T> {
  return tracer.trace(name, async (span) => {
    if (tags) {
      span.addTags(tags);
    }
    try {
      return await fn(span);
    } catch (err) {
      span.setTag("error", err);
      throw err;
    }
  }) as Promise<T>;
}

export function getActiveSpan(): Span | null {
  return tracer.scope().active();
}

const unlinkedLogs = new AsyncLocalStorage<true>();

/** Runs `fn` so that no log line written in it, or in what it starts, carries
 * a trace id: for a request whose span says something of its visitor that must
 * not be joined to what a log line names. */
export function withUnlinkedLogs<T>(fn: () => T): T {
  return unlinkedLogs.run(true, fn);
}

export function injectTraceContext(record: TraceContextCarrier): void {
  if (unlinkedLogs.getStore()) return;
  const span = tracer.scope().active();
  if (span && logFormat) {
    tracer.inject(span.context(), logFormat, record);
  }
}

export { tracer };

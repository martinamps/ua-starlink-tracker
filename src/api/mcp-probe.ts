/**
 * The `probe` word on starlink.mcp.tool_call: whether a tool call was an MCP
 * directory's or health checker's probe rather than someone's assistant, so a
 * read counts people's calls as `probe:none` with no join by the minute.
 *
 * Both rules are wrong only towards `none`: a probe can pass as a person, a
 * person's call is never tagged a probe.
 *
 * - `name`: a refused tool name that says it was made up to be refused
 *   (`__mcpcheckup_probe_nonexistent_tool__`, `__mcp_index_nonexistent__`).
 *   No assistant invents such a name for a traveller.
 * - `sweep`: one caller asked SWEEP_TOOLS different tools, none twice, inside
 *   one minute. Directories test every tool that way with empty or sample
 *   inputs. Only callers whose agent names no assistant are watched
 *   (`other`, `unknown`): claude.ai's and ChatGPT's connectors call from a
 *   few shared addresses, where several people's calls could look like one
 *   caller's sweep. A tool asked twice ends the watch for that minute, since
 *   a sweep asks each tool once and a person's assistant retries.
 *
 * A watched call's count waits until its caller's minute settles, so every
 * call of a sweep carries the word, the first ones too. The memory is
 * bounded: at most MAX_CALLERS callers, each holding at most one waiting
 * count per tool, and a caller past the bound is counted `none` at once.
 */

import { capBucket } from "../server/client-ip";

export type ProbeKind = "none" | "name" | "sweep";

const PROBE_NAME = /non[-_ ]?exist|(?:^|[^a-z])probe(?:[^a-z]|$)/i;

/** A refused tool name that announces itself as a probe. */
export function isProbeToolName(name: string): boolean {
  return PROBE_NAME.test(name);
}

const WATCHED_CLASSES = new Set(["other", "unknown"]);

/**
 * The key a caller's sweep is watched under: its address as the limiter
 * counts it, the site, and its class. `null` (counted at once, `none`) for a
 * named assistant, our own check, or a call with no address.
 */
export function sweepCallerKey(
  callerIp: string | undefined,
  scope: string,
  clientClass: string
): string | null {
  if (!callerIp || callerIp === "unknown" || !WATCHED_CLASSES.has(clientClass)) return null;
  return `${capBucket(callerIp)}|${scope}|${clientClass}`;
}

export const SWEEP_TOOLS = 6;
const WINDOW_MS = 60_000;
const MAX_CALLERS = 512;

type Count = (probe: ProbeKind) => void;

interface CallerMinute {
  start: number;
  tools: Set<string>;
  waiting: Count[];
  state: "open" | "sweep" | "settled";
}

interface SweepWatchOptions {
  now?: () => number;
  later?: (fn: () => void, ms: number) => void;
  maxCallers?: number;
}

function laterUnref(fn: () => void, ms: number): void {
  const timer = setTimeout(fn, ms);
  (timer as { unref?: () => void }).unref?.();
}

export function createSweepWatch(opts: SweepWatchOptions = {}) {
  const now = opts.now ?? Date.now;
  const later = opts.later ?? laterUnref;
  const maxCallers = opts.maxCallers ?? MAX_CALLERS;
  const minutes = new Map<string, CallerMinute>();

  const release = (m: CallerMinute, probe: ProbeKind) => {
    const waiting = m.waiting;
    m.waiting = [];
    for (const count of waiting) count(probe);
  };

  const close = (key: string, m: CallerMinute) => {
    if (minutes.get(key) === m) minutes.delete(key);
    if (m.state === "open") {
      m.state = "settled";
      release(m, "none");
    }
  };

  /** Run `count` with the call's probe word, now or when its minute settles. */
  function count(key: string | null, tool: string, countAs: Count): void {
    const [probe] = settleNow(key, tool, countAs);
    if (probe) countAs(probe);
  }

  /** The word to count this call with at once, or none while its minute is open. */
  function settleNow(key: string | null, tool: string, countAs: Count): [] | [ProbeKind] {
    if (key === null) return ["none"];
    let m = minutes.get(key);
    if (m && now() - m.start >= WINDOW_MS) {
      close(key, m);
      m = undefined;
    }
    if (!m) {
      if (minutes.size >= maxCallers) return ["none"];
      const fresh: CallerMinute = { start: now(), tools: new Set(), waiting: [], state: "open" };
      minutes.set(key, fresh);
      later(() => close(key, fresh), WINDOW_MS);
      m = fresh;
    }
    if (m.state === "sweep") return ["sweep"];
    if (m.state === "settled") return ["none"];
    if (m.tools.has(tool)) {
      m.state = "settled";
      release(m, "none");
      return ["none"];
    }
    m.tools.add(tool);
    m.waiting.push(countAs);
    if (m.tools.size >= SWEEP_TOOLS) {
      m.state = "sweep";
      release(m, "sweep");
    }
    return [];
  }

  return {
    count,
    /** Callers being watched now. */
    size: () => minutes.size,
  };
}

/**
 * What the dispatcher adds to an MCP tool call once it ends: the `answer` tag
 * on mcp.tool_call (how much the answer said) and the line that opens an
 * answer whose date was read from another form. Both are set deep in the
 * tools (where a flight or route answer records its lookup, where a search
 * finds nothing, where a date is read), so they ride with the call through
 * its awaits rather than through every function's arguments.
 *
 * A call answered as several parts (a city code's airport pairs) runs each
 * part with notes of its own and its metrics held, then sends on what the
 * call as a whole should record: one part's lookup, as the call's own, and
 * every shown part's per-flight points, since each part shows its own flights.
 */

import { AsyncLocalStorage } from "node:async_hooks";

interface CallNotes {
  answer?: string;
  dateLine?: string;
  /** Set on a part of a call: the metrics it recorded, not yet sent. */
  held?: (() => void)[];
  /** Set on a part of a call: its per-flight points, sent if the part is shown. */
  shown?: (() => void)[];
}

const slot = new AsyncLocalStorage<CallNotes>();

/** Runs one tool call and returns its result with what the call noted. */
export async function withCallNotes<T>(run: () => Promise<T>): Promise<{ value: T } & CallNotes> {
  const notes: CallNotes = {};
  const value = await slot.run(notes, run);
  return { value, ...notes };
}

/** What one part of a call noted, and the metrics it holds. */
export interface PartNotes<T> {
  value: T;
  answer?: string;
  dateLine?: string;
  held: (() => void)[];
  shown: (() => void)[];
}

/** Runs one part of a call with notes of its own; its metrics are held, not sent. */
export async function withPartNotes<T>(run: () => Promise<T>): Promise<PartNotes<T>> {
  const notes: CallNotes = { held: [], shown: [] };
  const value = await slot.run(notes, run);
  return {
    value,
    answer: notes.answer,
    dateLine: notes.dateLine,
    held: notes.held ?? [],
    shown: notes.shown ?? [],
  };
}

/** Sends a metric now, or holds it when this is one part of a call. */
export function recordForCall(record: () => void): void {
  const held = slot.getStore()?.held;
  if (held) held.push(record);
  else record();
}

/** Sends a metric for one shown flight now, or holds it until its part is shown. */
export function recordForPart(record: () => void): void {
  const shown = slot.getStore()?.shown;
  if (shown) shown.push(record);
  else record();
}

/** Notes the call's answer word; a later note in the same call wins. */
export function noteAnswer(answer: string): void {
  const notes = slot.getStore();
  if (notes) notes.answer = answer;
}

/** Notes how the call's date was read, for its answer's first line. */
export function noteDateLine(line: string | null): void {
  const notes = slot.getStore();
  if (notes && line) notes.dateLine = line;
}

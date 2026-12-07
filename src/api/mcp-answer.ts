/**
 * What the dispatcher adds to an MCP tool call once it ends: the `answer` tag
 * on mcp.tool_call (how much the answer said) and the line that opens an
 * answer whose date was read from another form. Both are set deep in the
 * tools (where a flight or route answer records its lookup, where a search
 * finds nothing, where a date is read), so they ride with the call through
 * its awaits rather than through every function's arguments.
 */

import { AsyncLocalStorage } from "node:async_hooks";

interface CallNotes {
  answer?: string;
  dateLine?: string;
}

const slot = new AsyncLocalStorage<CallNotes>();

/** Runs one tool call and returns its result with what the call noted. */
export async function withCallNotes<T>(run: () => Promise<T>): Promise<{ value: T } & CallNotes> {
  const notes: CallNotes = {};
  const value = await slot.run(notes, run);
  return { value, ...notes };
}

/** Notes the call's answer word; a later note in the same call wins. */
export function noteAnswer(answer: string): void {
  const notes = slot.getStore();
  if (notes) notes.answer = answer;
}

/** The answer word noted so far in this call. */
export function notedAnswer(): string | undefined {
  return slot.getStore()?.answer;
}

/** Notes how the call's date was read, for its answer's first line. */
export function noteDateLine(line: string | null): void {
  const notes = slot.getStore();
  if (notes && line) notes.dateLine = line;
}

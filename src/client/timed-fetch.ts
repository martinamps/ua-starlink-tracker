/**
 * A look-up on a connection that may stop answering. A browser waits minutes
 * for a request that hangs, and for good where only the body stalls, so every
 * look-up a visitor waits on gives up here and says so instead.
 */

/**
 * Past the server's own lookup deadline and queue wait together, so an answer
 * this late is the connection's fault and never a slow lookup's.
 */
export const ANSWER_TIMEOUT_MS = 20_000;

export class TimedOut extends Error {}

/**
 * What `ask` gives, or TimedOut once `timeoutMs` is over. `until` ends the
 * request early (a newer search was sent).
 */
export async function inTime<T>(
  ask: (signal: AbortSignal) => Promise<T>,
  { timeoutMs = ANSWER_TIMEOUT_MS, until }: { timeoutMs?: number; until?: AbortSignal } = {}
): Promise<T> {
  const abort = new AbortController();
  until?.addEventListener("abort", () => abort.abort(), { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Raced as well as aborted: a body that stalls after its headers ends here too.
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new TimedOut());
      abort.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([ask(abort.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

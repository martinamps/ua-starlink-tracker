/**
 * An answer is worked out in one go on the process's one thread. One caller's
 * requests start one per turn of the event loop, and other callers' requests
 * are answered in between. Only the start waits: requests that wait on an
 * outside answer still run side by side.
 *
 * setImmediate and not a timer, which would add a millisecond to every turn.
 */

export function createCallerTurns() {
  // One entry per caller with a start under way, dropped when its line is empty.
  const lines = new Map<string, Promise<void>>();
  /** Resolves when this request of `caller`'s may start; undefined = at once. */
  return (caller: string): Promise<void> | undefined => {
    const ahead = lines.get(caller);
    const turn = (ahead ?? Promise.resolve()).then(
      () => new Promise<void>((resolve) => setImmediate(resolve))
    );
    lines.set(caller, turn);
    void turn.then(() => {
      if (lines.get(caller) === turn) lines.delete(caller);
    });
    return ahead;
  };
}

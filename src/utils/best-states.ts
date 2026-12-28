/** Some way of a search that ends short of its goal, not worked out: how many
 * states it adds at the most, and what their odds are at the most. */
export interface DeadEnd<T> {
  states: () => T[];
  atMost: number;
  joint: () => number;
}

/** What one step of a search found: states that can go on, or a dead end. */
export type Found<T> = T[] | DeadEnd<T>;

/**
 * The `limit` states with the best joint odds, the first found on a tie, less
 * those of dead ends: they lead nowhere, but keep the places they take. As few
 * of them are worked out as settle who is in.
 */
export function bestStates<T extends { joint: number }>(
  found: readonly Found<T>[],
  limit: number
): T[] {
  const placed: { state: T; place: number; goesOn: boolean }[] = [];
  const deadEnds: (DeadEnd<T> & { place: number })[] = [];
  const put = (states: readonly T[], place: number, goesOn: boolean) => {
    for (const state of states) placed.push({ state, place, goesOn });
  };
  found.forEach((f, place) => {
    if (Array.isArray(f)) put(f, place, true);
    else deadEnds.push({ ...f, place });
  });
  const best = () =>
    placed.sort((a, b) => b.state.joint - a.state.joint || a.place - b.place).slice(0, limit);
  const fits = (ends: readonly { atMost: number }[]) =>
    ends.reduce((n, end) => n + end.atMost, placed.length) <= limit;

  let top = best();
  if (top.length === 0 || fits(deadEnds)) return top.map((p) => p.state);
  // A dead end that can't reach the last state that goes on moves none out.
  const lowest = placed[placed.length - 1].state.joint;
  const rivals = deadEnds
    .map((d) => ({ ...d, joint: d.joint() }))
    .filter((d) => d.joint >= lowest)
    .sort((a, b) => b.joint - a.joint);
  if (!fits(rivals)) {
    for (let i = 0; i < rivals.length; i++) {
      // Now and then: sorting them all costs more than working one out.
      if (i % 64 === 0) top = best();
      if (top.length === limit && rivals[i].joint < top[limit - 1].state.joint) break;
      put(rivals[i].states(), rivals[i].place, false);
    }
    top = best();
  }
  return top.filter((p) => p.goesOn).map((p) => p.state);
}

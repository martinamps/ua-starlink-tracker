/**
 * The homepage's route search. The boxes get the planner's own name search
 * (wireAirportNames), and a search goes to the planner's address with the two
 * codes, where the planner runs it. With no script the form sends what was
 * typed to the same address.
 */
import { wireAirportNames } from "./route-planner";

export function wireHomeRouteSearch(): void {
  const form = document.getElementById("home-route-search") as HTMLFormElement | null;
  const originInput = document.getElementById("home-route-origin") as HTMLInputElement | null;
  const destInput = document.getElementById("home-route-destination") as HTMLInputElement | null;
  if (!form || !originInput || !destInput) return;
  const codeOf = wireAirportNames(form, [originInput, destInput]);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!originInput.value.trim() || !destInput.value.trim()) return;
    // One box at a time: a box that needs a choice takes the focus.
    const origin = await codeOf(originInput);
    const dest = origin ? await codeOf(destInput) : null;
    if (!origin || !dest) return;
    const query = new URLSearchParams({ origin, destination: dest });
    window.location.assign(`${form.action}?${query}`);
  });
}

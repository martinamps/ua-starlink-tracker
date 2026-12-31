/**
 * The homepage's route search. The boxes get the planner's own name search
 * (wireAirportNames), and a search goes to the planner's address with the two
 * codes, where the planner runs it. A day picked under the boxes (the flight
 * form's chips, or the date) goes on as the planner's `date`; with none the
 * address is the two codes alone, and one typed in part stops at its box. With no script the form sends what was
 * typed to the same address.
 */
import { wireDayChips } from "./day-chips";
import { splitTypedRoute, wireAirportNames } from "./route-planner";

export function wireHomeRouteSearch(): void {
  const form = document.getElementById("home-route-search") as HTMLFormElement | null;
  const originInput = document.getElementById("home-route-origin") as HTMLInputElement | null;
  const destInput = document.getElementById("home-route-destination") as HTMLInputElement | null;
  const dateInput = document.getElementById("home-route-date") as HTMLInputElement | null;
  if (!form || !originInput || !destInput) return;
  const codeOf = wireAirportNames(form, [originInput, destInput]);
  if (dateInput) wireDayChips(form, dateInput);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    splitTypedRoute(originInput, destInput);
    // One box at a time: a box that needs a choice takes the focus.
    const origin = await codeOf(originInput);
    const dest = origin ? await codeOf(destInput) : null;
    if (!origin || !dest) return;
    // A half-typed date reads as none. The browser names it at the field, as it
    // would on its own but for noValidate, which wireAirportNames sets.
    if (dateInput?.reportValidity() === false) return;
    const query = new URLSearchParams({ origin, destination: dest });
    const date = dateInput?.value ?? "";
    if (date) query.set("date", date);
    window.location.assign(`${form.action}?${query}`);
  });
}

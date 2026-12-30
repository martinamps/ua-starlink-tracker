/** The viewer's local calendar day, `offset` days on; toISOString() is the
 * UTC day, which is already tomorrow for US evenings. */
export function localDay(offset = 0, now = new Date()): string {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return day.toLocaleDateString("en-CA");
}

/** Which day chip a date field's value is: today and tomorrow by the viewer's
 * own calendar, any other date "other", and an empty field none. */
export function dayChipFor(value: string, now = new Date()): "today" | "tomorrow" | "other" | null {
  if (!value) return null;
  if (value === localDay(0, now)) return "today";
  if (value === localDay(1, now)) return "tomorrow";
  return "other";
}

const daysFrom = (today: string, day: string) => (Date.parse(day) - Date.parse(today)) / 86_400_000;

/**
 * The date meant by a month and day typed over a year the field already held.
 * The forms open on today, so on New Year's Eve "01/02" lands on the January 2
 * a year back, and on New Year's Day "12/30" on the December 30 a year ahead.
 * A day over nine months back is taken as the one coming, and one further
 * ahead than airlines sell (about 340 days) as the one just gone. Any other
 * date stays, and so does one whose year isn't the held one: that year was
 * chosen.
 */
export function settleTypedYear(value: string, held: string, today = localDay()): string {
  if (value === held || value.slice(0, 4) !== held.slice(0, 4)) return value;
  const off = daysFrom(today, value);
  const farOff = off < -275 || off > 340;
  // No neighbouring year has a February 29.
  if (!farOff || value.endsWith("-02-29")) return value;
  const near = `${Number(value.slice(0, 4)) + (off < 0 ? 1 : -1)}${value.slice(4)}`;
  // A year wrong by more than the turn stays too.
  return Math.abs(daysFrom(today, near)) <= 91 ? near : value;
}

/** Settles a date field's typed year as the form is sent, so the box, the
 * answer and its address all show the date checked. Wire it before the
 * handler that reads the date. */
export function wireTypedYear(form: HTMLFormElement, date: HTMLInputElement): void {
  let held = date.value;
  form.addEventListener("submit", () => {
    const settled = settleTypedYear(date.value, held);
    if (settled !== date.value) {
      date.value = settled;
      date.dispatchEvent(new Event("change", { bubbles: true }));
    }
    held = date.value;
  });
}

type Plausible = (event: string, options: { props: Record<string, string> }) => void;

/**
 * The day chips before a form's date (DayChips: every FlightSearchForm with a
 * date, and the route search on United's homepage). Today and Tomorrow
 * set the date by the viewer's calendar; Other day hands over to the date
 * field and opens its picker. The pressed chip follows the field, so a date
 * typed or picked there presses the chip it is. Each tap is counted in
 * Plausible as "Day chip", with the day and the form's id.
 */
export function wireDayChips(form: HTMLFormElement, date: HTMLInputElement): void {
  const chips = Array.from(form.querySelectorAll<HTMLButtonElement>("button[data-day]"));
  if (chips.length === 0) return;
  // Other day stays pressed after its tap only while the field is empty: a
  // field that still holds today's date says Today, whatever was tapped.
  let chosenOther = false;
  const press = (day: string | null) => {
    for (const chip of chips) chip.setAttribute("aria-pressed", String(chip.dataset.day === day));
  };
  const sync = () => {
    const day = dayChipFor(date.value);
    if (day) chosenOther = false;
    press(day ?? (chosenOther ? "other" : null));
  };
  for (const chip of chips) {
    chip.addEventListener("click", () => {
      const day = chip.dataset.day ?? "";
      const plausible = (window as unknown as { plausible?: Plausible }).plausible;
      plausible?.("Day chip", { props: { day, form: form.id } });
      if (day === "today" || day === "tomorrow") {
        date.value = localDay(day === "today" ? 0 : 1);
        sync();
        return;
      }
      chosenOther = !date.value;
      sync();
      date.focus();
      // Opens the calendar where the browser can; elsewhere the focus is enough.
      try {
        date.showPicker?.();
      } catch {
        // Not allowed here (a cross-origin frame, an old browser).
      }
    });
  }
  date.addEventListener("input", sync);
  date.addEventListener("change", sync);
  sync();
}

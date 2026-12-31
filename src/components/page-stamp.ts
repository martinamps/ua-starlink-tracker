import { utcDateTime } from "./ui/format";

/**
 * The date under a page that lists flights. `of` says what the time measures,
 * because the two are written by different jobs: "schedule" is the newest
 * write to the airline's upcoming flights, "data" the airline's lastUpdated
 * stamp, used only while no flights are held.
 */
export interface PageStamp {
  at: string;
  of: "schedule" | "data";
}

/** The schedule's time when flights are held, else the data stamp, else none.
 * Never request time. `oldRead`, where the page dates its flights by it: the
 * first planes read after a silence are newer. */
export function pageStamp(
  reader: {
    getScheduleUpdatedRaw(): string | null;
    getLastUpdatedRaw(): string | null;
  },
  oldRead?: number
): PageStamp | null {
  if (oldRead) return { at: new Date(oldRead * 1000).toISOString(), of: "schedule" };
  const schedule = reader.getScheduleUpdatedRaw();
  if (schedule) return { at: schedule, of: "schedule" };
  const data = reader.getLastUpdatedRaw();
  return data ? { at: data, of: "data" } : null;
}

/**
 * The footnote sentence, with its leading space. The schedule's time is one
 * plane's write and the updater reads one plane at a time, so the sentence
 * says the rest are older instead of dating every flight with it. `brief`
 * drops that clause where the same page already prints it under its table.
 */
export function stampSentence(stamp: PageStamp | null | undefined, brief = false): string {
  if (!stamp) return "";
  if (stamp.of === "data") return ` Data updated ${utcDateTime(stamp.at)}.`;
  const refreshed = ` Schedule last refreshed ${utcDateTime(stamp.at)}`;
  return brief
    ? `${refreshed}.`
    : `${refreshed}; planes are re-read one at a time, so some flights were read hours earlier.`;
}

/**
 * The note beside odds that rest mostly on other planes (src/api/odds-note.ts),
 * drawn by the server and by the browser's re-checks alike: its text, with
 * the plane's name linked to the section that cites the airline.
 */
import type { OddsNote } from "../api/odds-note";
import { esc } from "./esc";

/** Our own type-page address, re-checked so a stray value can't become an off-site link. */
const TYPE_SECTION = /^\/fleet\/[a-z0-9-]+#[a-z0-9-]+$/;

export function oddsNoteHtml(note: OddsNote | null | undefined, className: string): string {
  if (!note) return "";
  const text = esc(note.text);
  const name = esc(note.name);
  const linked =
    note.href && TYPE_SECTION.test(note.href)
      ? text.replace(name, `<a href="${note.href}" class="text-accent hover:underline">${name}</a>`)
      : text;
  return ` <p data-odds-note class="${className}">${linked}</p>`;
}

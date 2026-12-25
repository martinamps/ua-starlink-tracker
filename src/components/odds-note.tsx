import type { OddsNote } from "../api/odds-note";
import { LINK } from "./layout";

/** oddsNoteHtml (src/client/odds-note.ts) for a page React draws. */
export function OddsNoteLine({ note, className }: { note: OddsNote; className: string }) {
  const at = note.href ? note.text.indexOf(note.name) : -1;
  return (
    <p data-odds-note className={className}>
      {at < 0 || !note.href ? (
        note.text
      ) : (
        <>
          {note.text.slice(0, at)}
          <a href={note.href} className={LINK}>
            {note.name}
          </a>
          {note.text.slice(at + note.name.length)}
        </>
      )}
    </p>
  );
}

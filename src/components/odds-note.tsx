import type { OddsNote } from "../api/odds-note";
import { LINK } from "./layout";

/** oddsNoteHtml (src/client/odds-note.ts) for a page React draws. */
export function OddsNoteLine({ note, className }: { note: OddsNote; className: string }) {
  return (
    <p data-odds-note className={className}>
      <OddsNoteText note={note} />
    </p>
  );
}

/** The note's words, its plane linked, for a line that has more to say. */
export function OddsNoteText({ note }: { note: OddsNote }) {
  const at = note.href ? note.text.indexOf(note.name) : -1;
  if (at < 0 || !note.href) return <>{note.text}</>;
  return (
    <>
      {note.text.slice(0, at)}
      <a href={note.href} className={LINK}>
        {note.name}
      </a>
      {note.text.slice(at + note.name.length)}
    </>
  );
}

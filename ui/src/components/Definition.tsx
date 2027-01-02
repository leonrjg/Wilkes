import { useEffect, useState } from "react";
import { ExternalLink } from "react-feather";
import type { Defined, Sense, TermPlace } from "../lib/definitions";
import { openLink } from "../lib/openLink";
import { api } from "../services";
import { PaneError } from "./PaneError";

const LINK = "text-[var(--accent-blue)] hover:underline focus-visible:outline-none focus-visible:underline";

type Lookup =
  | { kind: "looking" }
  | { kind: "failed"; error: string }
  /** `picking` while the meaning is still being chosen. */
  | { kind: "found"; defined: Defined; picking: boolean };

/** What a meaning is called. One that is a part of an article goes by the name
 *  it was found by: what the part is called is often only its address. */
function called(sense: Sense): string {
  return sense.section === null ? sense.title : sense.name;
}

/** One meaning, as its source words it, and where that can be read whole. */
function SenseText({ sense }: { sense: Sense }) {
  return (
    <div className="space-y-1">
      <p className="font-semibold text-[var(--text-main)] [overflow-wrap:anywhere]">{called(sense)}</p>
      {sense.section !== null && (
        <p className="text-[11px] text-[var(--text-dim)]">
          Covered in the article “{sense.title}”, which begins:
        </p>
      )}
      <p className="selectable max-h-44 overflow-y-auto whitespace-pre-line leading-relaxed text-[var(--text-muted)] [overflow-wrap:anywhere]">
        {sense.text === "" ? sense.description : sense.text}
      </p>
      <p className="flex flex-wrap items-center gap-x-1.5 text-[10px] text-[var(--text-dim)]">
        <a
          href={sense.url}
          onClick={(event) => {
            event.preventDefault();
            openLink(sense.url).catch((cause) => console.error("Open definition failed:", cause));
          }}
          className={`inline-flex items-center gap-1 ${LINK}`}
        >
          {sense.source_name}
          <ExternalLink size={9} aria-hidden="true" />
        </a>
        <span aria-hidden="true">·</span>
        <a
          href={sense.license_url}
          onClick={(event) => {
            event.preventDefault();
            openLink(sense.license_url).catch((cause) => console.error("Open licence failed:", cause));
          }}
          className={LINK}
        >
          {sense.license}
        </a>
      </p>
    </div>
  );
}

/** Why nothing was picked among the meanings that follow. Null when one was,
 *  and when there is only the one and nothing to say of it. */
function unpicked({ senses, choice, undecided }: Defined): string | null {
  const several = senses.length > 1;
  if (choice?.kind === "neither") {
    if (!several) return "This may not be what it means here.";
    return choice.nearest === null
      ? "None of these seems to be what it means here."
      : "None of these is clearly what it means here. The first is the nearest.";
  }
  switch (undecided?.kind) {
    case "no_model":
      return several
        ? "It can mean any of these. With a decision model, chosen in Settings › LOVM, Wilkes picks the one meant here."
        : null;
    case "model_loading":
      return several ? "It can mean any of these. The decision model that picks one is still loading." : null;
    default:
      return null;
  }
}

function Senses({ defined, picking }: { defined: Defined; picking: boolean }) {
  const { senses, choice, undecided } = defined;
  const picked = choice?.kind === "sense" ? choice.index : null;
  const [open, setOpen] = useState<number | null>(picked ?? (senses.length === 1 && choice === null && !picking ? 0 : null));
  const [listed, setListed] = useState(picked === null);
  const note = unpicked(defined);
  const nearest = choice?.kind === "neither" ? choice.nearest : null;
  const order = [...senses.keys()].sort((a, b) => Number(b === nearest) - Number(a === nearest));
  const others = senses.length - (open === null ? 0 : 1);

  return (
    <div className="space-y-2">
      {undecided?.kind === "failed" && (
        <PaneError title="The meaning here could not be picked" detail={undecided.error} />
      )}
      {open !== null && <SenseText key={open} sense={senses[open]} />}
      {picking && <p className="text-[11px] italic text-[var(--text-dim)]">Picking the one meant here…</p>}
      {note && !picking && open === null && <p className="text-[11px] leading-snug text-[var(--text-muted)]">{note}</p>}
      {others > 0 && !listed && (
        <button type="button" onClick={() => setListed(true)} className={`text-[11px] font-medium ${LINK}`}>
          {others === 1 ? "1 other meaning" : `${others} other meanings`}
        </button>
      )}
      {others > 0 && listed && (
        <ul aria-label="Meanings" className="max-h-44 divide-y divide-[var(--border-main)] overflow-y-auto border-t border-[var(--border-main)]">
          {order.map((index) => [index, senses[index]] as const).map(([index, sense]) => index !== open && (
            <li key={`${sense.url} ${sense.name}`}>
              <button
                type="button"
                onClick={() => setOpen(index)}
                className="w-full py-1 text-left leading-snug transition-colors hover:text-[var(--accent-blue)]"
              >
                <span className="text-[var(--text-main)]">{called(sense)}</span>
                <span className="text-[var(--text-dim)]"> {sense.section === null ? sense.description : `in ${sense.title}`}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * What a term means where it was met, looked up when this is shown.
 *
 * The meaning is the one the decision model picked from the words around the
 * term. Where nothing was picked the meanings are listed, and none is put
 * forward: the first of them is no likelier than the others.
 */
export default function Definition({ term, place, onOpenSettings }: {
  term: string;
  place: TermPlace;
  /** Where the definitions are downloaded. */
  onOpenSettings?: () => void;
}) {
  const [lookup, setLookup] = useState<Lookup>({ kind: "looking" });
  const where = JSON.stringify(place);

  useEffect(() => {
    let wanted = true;
    setLookup({ kind: "looking" });
    api.definitionsOf(term)
      .then(async (found) => {
        if (!wanted) return;
        const picking = found.senses.length > 0;
        setLookup({ kind: "found", defined: found, picking });
        if (!picking) return;
        const defined = await api.define(term, JSON.parse(where) as TermPlace);
        if (wanted) setLookup({ kind: "found", defined, picking: false });
      })
      .catch((cause) => {
        // One that was put away was withdrawn, which is no failure.
        if (!wanted) return;
        console.error("A term could not be looked up:", cause);
        setLookup({ kind: "failed", error: cause instanceof Error ? cause.message : String(cause) });
      });
    return () => {
      wanted = false;
      api.defineCancel().catch((cause) => console.error("A lookup could not be withdrawn:", cause));
    };
  }, [term, where]);

  return (
    <section aria-label={`Definition of ${term}`} aria-live="polite" className="text-xs">
      {lookup.kind === "looking" && <p className="italic text-[var(--text-dim)]">Looking it up…</p>}
      {lookup.kind === "failed" && <PaneError title="It could not be looked up" detail={lookup.error} />}
      {lookup.kind === "found" && !lookup.defined.held && (
        <div className="space-y-1 text-[var(--text-muted)]">
          <p>There is nothing to look it up in yet.</p>
          {onOpenSettings
            ? <button type="button" onClick={onOpenSettings} className={`font-medium ${LINK}`}>Download definitions…</button>
            : <p>Download definitions in Settings › Integrations.</p>}
        </div>
      )}
      {lookup.kind === "found" && lookup.defined.held && lookup.defined.senses.length === 0 && (
        <p className="text-[var(--text-muted)] [overflow-wrap:anywhere]">No definition of “{term}” was found.</p>
      )}
      {lookup.kind === "found" && lookup.defined.senses.length > 0 && (
        // Anew once the meaning is picked, which decides what is opened.
        <Senses key={String(lookup.picking)} defined={lookup.defined} picking={lookup.picking} />
      )}
    </section>
  );
}

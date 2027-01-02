import { useEffect, useRef, useState } from "react";
import { X } from "react-feather";
import type { DocumentSelection } from "@leonrjg/wilkes-reader";
import type { SelectionSlotApi } from "@leonrjg/wilkes-reader";
import { isTerm, type TermPlace } from "../lib/definitions";
import Definition from "./Definition";

interface SelectionActionsProps {
  selection: DocumentSelection;
  api: SelectionSlotApi;
  onAddBookmark?: (selection: DocumentSelection) => void;
  showChatActions?: boolean;
  onExplain?: (selection: DocumentSelection) => void;
  onAsk?: (selection: DocumentSelection, question: string) => void;
  /** The document selections are made in, for a term in it to be defined. */
  documentPath?: string;
  /** Where the definitions are downloaded. */
  onOpenDefinitionSettings?: () => void;
}

/**
 * Wilkes' own selection chrome, passed to a reader through the
 * `slots.selectionActions` slot.
 *
 * It lives outside `preview/` deliberately: "Bookmark", "Explain" and "Ask
 * about this" are this application's offer, not a reading affordance, and the
 * readers must not ship them to a host that has no chat and no bookmarks.
 *
 * It is no longer positioned here. Where a selection popover belongs is a fact
 * about the reader's geometry, which only the reader knows; what it offers is a
 * fact about the application, which only the host knows. The reader hands over
 * a positioned box and this fills it.
 */
export default function SelectionActions({
  selection,
  api,
  onAddBookmark,
  showChatActions = false,
  onExplain,
  onAsk,
  documentPath,
  onOpenDefinitionSettings,
}: SelectionActionsProps) {
  const [askDraft, setAskDraft] = useState("");
  const [isAskOpen, setIsAskOpen] = useState(false);
  const [isDefining, setIsDefining] = useState(false);
  const askInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setAskDraft("");
    setIsAskOpen(false);
    setIsDefining(false);
  }, [selection]);

  useEffect(() => {
    if (isAskOpen) askInputRef.current?.focus();
  }, [isAskOpen]);

  // Focusing the question input collapses the document selection. Tell the
  // reader to hold the popover open across that, or typing a question destroys
  // the thing being typed into.
  useEffect(() => {
    api.setPinned(isAskOpen || isDefining);
    return () => api.setPinned(false);
  }, [api, isAskOpen, isDefining]);

  const place: TermPlace | null = documentPath !== undefined && isTerm(selection.quote)
    ? { kind: "document", path: documentPath, origin: selection.origin, text_range: selection.text_range }
    : null;

  if (!onAddBookmark && !place && !(showChatActions && (onExplain || onAsk))) return null;

  const finish = () => {
    setIsAskOpen(false);
    setIsDefining(false);
    setAskDraft("");
    api.clear();
    api.dismiss();
  };

  if (isDefining && place) {
    return (
      <div className="w-80 max-w-[90vw] rounded border border-[var(--border-main)] bg-[var(--bg-app)] p-2.5 text-xs text-[var(--text-main)] shadow-lg">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <Definition
              term={selection.quote.trim()}
              place={place}
              onOpenSettings={onOpenDefinitionSettings && (() => {
                finish();
                onOpenDefinitionSettings();
              })}
            />
          </div>
          <button
            type="button"
            aria-label="Close definition"
            onClick={finish}
            className="shrink-0 rounded p-0.5 text-[var(--text-dim)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      onMouseDown={(event) => event.preventDefault()}
      className="rounded border border-[var(--border-main)] bg-[var(--bg-app)] text-xs text-[var(--text-main)] shadow-lg"
    >
      {isAskOpen ? (
        <form
          className="flex items-center gap-1 p-1"
          onSubmit={(event) => {
            event.preventDefault();
            const question = askDraft.trim();
            if (!question || !onAsk) return;
            onAsk(selection, question);
            finish();
          }}
        >
          <input
            ref={askInputRef}
            value={askDraft}
            onChange={(event) => setAskDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setIsAskOpen(false);
                setAskDraft("");
              }
            }}
            placeholder="Ask about this…"
            className="w-48 bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-1.5 py-0.5 text-xs outline-none focus:border-[var(--accent-blue)]"
          />
          <button type="submit" disabled={!askDraft.trim()} className="px-1.5 py-0.5 rounded bg-[var(--accent-blue)] text-white disabled:opacity-40">
            Send
          </button>
          <button type="button" onClick={() => { setIsAskOpen(false); setAskDraft(""); }} className="px-1.5 py-0.5 rounded hover:bg-[var(--bg-active)]">
            Cancel
          </button>
        </form>
      ) : (
        <div className="flex items-center">
          {onAddBookmark && (
            <button type="button" onClick={() => { onAddBookmark(selection); finish(); }} className="px-2 py-1 hover:bg-[var(--bg-active)]">
              Bookmark
            </button>
          )}
          {place && (
            <button type="button" onClick={() => setIsDefining(true)} className="px-2 py-1 border-l border-[var(--border-main)] first:border-l-0 hover:bg-[var(--bg-active)]">
              Define
            </button>
          )}
          {showChatActions && onExplain && (
            <button type="button" onClick={() => { onExplain(selection); finish(); }} className="px-2 py-1 border-l border-[var(--border-main)] hover:bg-[var(--bg-active)]">
              Explain
            </button>
          )}
          {showChatActions && onAsk && (
            <button type="button" onClick={() => setIsAskOpen(true)} className="px-2 py-1 border-l border-[var(--border-main)] hover:bg-[var(--bg-active)]">
              Ask about this
            </button>
          )}
        </div>
      )}
    </div>
  );
}

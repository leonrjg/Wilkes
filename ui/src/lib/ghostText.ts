import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";

/** Who may show text at the caret that is not in the document. Only one does
 *  at a time, and a completion the writer can accept goes before the words the
 *  reader expects (docs/lovm.md, 3.10), which they cannot. */
export type GhostSource = "completion" | "expected";

export interface Ghost {
  position: number;
  text: string;
}

export const setGhost = StateEffect.define<{ source: GhostSource; ghost: Ghost | null }>();

const CLASS_NAMES: Record<GhostSource, string> = {
  completion: "cm-grounded-ghost",
  expected: "cm-expected-ghost",
};

class GhostWidget extends WidgetType {
  constructor(readonly source: GhostSource, readonly text: string) {
    super();
  }

  eq(other: GhostWidget) {
    return other.source === this.source && other.text === this.text;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = CLASS_NAMES[this.source];
    span.textContent = this.text;
    return span;
  }

  ignoreEvent() {
    return true;
  }
}

interface Ghosts {
  completion: Ghost | null;
  expected: Ghost | null;
  decorations: DecorationSet;
}

function draw(state: EditorState, completion: Ghost | null, expected: Ghost | null): DecorationSet {
  const caret = state.selection.main;
  const [source, ghost] = completion
    ? ["completion" as const, completion]
    : ["expected" as const, caret.empty && expected?.position === caret.head ? expected : null];
  if (!ghost) return Decoration.none;
  return Decoration.set([
    Decoration.widget({ widget: new GhostWidget(source, ghost.text), side: 1 }).range(ghost.position),
  ]);
}

const ghostField = StateField.define<Ghosts>({
  create: () => ({ completion: null, expected: null, decorations: Decoration.none }),
  update(value, transaction) {
    let { completion, expected } = value;
    if (transaction.docChanged) {
      completion &&= { ...completion, position: transaction.changes.mapPos(completion.position, 1) };
      // It followed from the text before the edit.
      expected = null;
    }
    for (const effect of transaction.effects) {
      if (!effect.is(setGhost)) continue;
      const ghost = effect.value.ghost?.text ? effect.value.ghost : null;
      if (effect.value.source === "completion") completion = ghost;
      else expected = ghost;
    }
    if (completion === value.completion && expected === value.expected && !transaction.selection) return value;
    return { completion, expected, decorations: draw(transaction.state, completion, expected) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

const ghostTheme = EditorView.baseTheme({
  ".cm-grounded-ghost, .cm-expected-ghost": {
    color: "var(--text-dim)",
    opacity: "0.62",
    whiteSpace: "pre-wrap",
    pointerEvents: "none",
  },
  // Set apart from what Tab accepts.
  ".cm-expected-ghost": { fontStyle: "italic", textDecoration: "underline dotted" },
});

export const ghostText: Extension = [ghostField, ghostTheme];

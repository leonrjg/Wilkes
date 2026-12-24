import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { lintKeymap } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";

export interface EditorSetupOptions {
  /** Show the line-number gutter: the user's setting. */
  lineNumbers: boolean;
  /** The document reads as prose (see `isProse`) and is laid out like the
   *  rendered page: its face, size and measure, no fold gutter and no
   *  active-line band, in the text or beside its number. Line numbers still
   *  follow the setting. */
  prose: boolean;
}

/** Whether a document is prose, edited on the page, or source, edited in the
 *  monospace editor: Markdown and plain text, which has no language, are
 *  prose. */
export function isProse(language: string | null): boolean {
  return language === null || language === "markdown";
}

/** The reader's monospace stack: line numbers, and code within prose. */
export const MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

/** The reader's page around `.prose .prose-document`: `px-6 py-5` padding
 *  and a 90rem measure. `.cm-content` is border-box, so the measure is
 *  widened by the padding. */
const PAGE_PADDING_X = "24px";
const PAGE_PADDING_Y = "20px";
const MEASURE = `calc(90rem + 2 * ${PAGE_PADDING_X})`;

/** Height of a line of body text, which its line number takes so it sits
 *  level with the text beside it. */
const TEXT_LINE = "calc(16px * 1.65)";

/** Prose is laid out the way the reader renders it (the `.prose` and
 *  `.prose-document` rules of wilkes-reader's stylesheet): the same face,
 *  size and measure. Below whatever a language adds to it: Markdown gives
 *  some lines other heights, and their numbers with them. */
const pageTheme = Prec.low(EditorView.theme({
  // Over the source editor's dark background, the page's own, as the reader.
  "&.cm-editor": { backgroundColor: "var(--bg-app)" },
  ".cm-content": {
    fontFamily: "var(--default-font-family)",
    fontSize: "16px",
    lineHeight: "1.65",
    color: "var(--text-main)",
    maxWidth: MEASURE,
    margin: "0 auto",
    padding: `${PAGE_PADDING_Y} ${PAGE_PADDING_X}`,
  },
  ".cm-line": { padding: "0" },
  // Line numbers, when the setting shows them, on the page rather than in a
  // panel of their own.
  "&.cm-editor .cm-gutters": {
    backgroundColor: "var(--bg-app)",
    color: "var(--text-dim)",
    borderRight: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    lineHeight: TEXT_LINE,
    paddingLeft: "12px",
    fontFamily: MONO,
    fontSize: "13px",
    fontWeight: "400",
    color: "var(--text-dim)",
  },
}));

export interface EditorSetup {
  extension: Extension;
  /** Show or hide the line-number gutter of the editor this setup belongs to. */
  setLineNumbers(view: EditorView, show: boolean): void;
}

function lineNumberGutter(show: boolean, prose: boolean): Extension {
  if (!show) return [];
  return prose ? lineNumbers() : [lineNumbers(), highlightActiveLineGutter()];
}

/** CodeMirror's `basicSetup`, taken apart as its documentation recommends
 *  for a configurable editor, so the line numbers can be switched off. One
 *  setup per editor: the line numbers live in a compartment of its own. */
export function editorSetup({ lineNumbers, prose }: EditorSetupOptions): EditorSetup {
  const gutter = new Compartment();
  return {
    extension: [
      gutter.of(lineNumberGutter(lineNumbers, prose)),
      prose ? pageTheme : [],
      highlightSpecialChars(),
      history(),
      prose ? [] : foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      rectangularSelection(),
      crosshairCursor(),
      prose ? [] : highlightActiveLine(),
      highlightSelectionMatches(),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        ...lintKeymap,
        // Tab indents rather than leaving the editor for the next control.
        // Escape, then Tab, still moves focus on: CodeMirror's own way out.
        indentWithTab,
      ]),
    ],
    setLineNumbers(view, show) {
      view.dispatch({ effects: gutter.reconfigure(lineNumberGutter(show, prose)) });
    },
  };
}

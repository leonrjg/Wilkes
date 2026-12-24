import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Badge, LovmSettings, SentenceUnit, TextSpan, Verdict } from "../lib/lovm";
import { sentenceAt, visibleVerdicts } from "../lib/lovm/analysis";
import { lovmEditor, marksOf, setLovmFocus, setLovmMarks, type LovmEditorHost } from "../lib/lovm/editor";
import { LovmSession, errorMessage, type LovmSnapshot } from "../lib/lovm/session";
import { setGhost } from "../lib/ghostText";
import { api } from "../services";
import { useReaderStore } from "../stores/useReaderStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useGenerationStream } from "./useGenerationStream";
import { useSignalMeasurement, type SignalMeasurement } from "./useSignalMeasurement";

export type LovmPanelTab = "marks" | "brief" | "versions";

const NO_SNAPSHOT = () => null;
const NO_SUBSCRIPTION = () => () => {};

/** The session of one open document, for as long as there is something to
 *  read it with. */
function useSession(path: string, active: boolean): LovmSession | null {
  const [session, setSession] = useState<LovmSession | null>(null);
  useEffect(() => {
    if (!active) return;
    const opened = new LovmSession(api, path);
    setSession(opened);
    return () => {
      opened.close();
      setSession(null);
    };
  }, [active, path]);
  return session;
}

export interface MarginRemarks {
  enabled: boolean;
  setEnabled(enabled: boolean): void;
  /** How many flagged sentences still wait for one. */
  waiting: number;
  /** How many no remark could be written for. */
  failed: number;
  /** Why the last of those could not. */
  error: string | null;
  /** Try those again. */
  retry(): void;
}

/** Asks for the reader's remark on each flagged sentence, one at a time and
 *  in document order, while the writer has remarks switched on. */
function useMarginRemarks(
  session: LovmSession | null,
  snapshot: LovmSnapshot | null,
  verdicts: Verdict[],
  available: boolean,
): MarginRemarks {
  const [wanted, setWanted] = useState(false);
  // The sentences no remark could be written for, and why the last one could
  // not: they are passed over, so one that fails does not hold up the rest.
  const [failed, setFailed] = useState<{ sentences: ReadonlySet<number>; error: string | null }>(
    { sentences: new Set(), error: null },
  );
  const enabled = wanted && available;
  const waiting = enabled && snapshot
    ? verdicts.filter(({ sentence }) =>
      !snapshot.remarks.has(sentence) && !snapshot.edited.has(sentence) && !failed.sentences.has(sentence))
    : [];
  // Stay with the sentence being written about while it still needs it: one
  // flagged above it in the meantime waits its turn.
  const writing = useRef<number | null>(null);
  if (!waiting.some(({ sentence }) => sentence === writing.current)) writing.current = waiting[0]?.sentence ?? null;
  const sentence = writing.current;
  const start = useCallback(
    (requestId: string) => session!.inOrder(() => api.lovmRemark(requestId, session!.path, sentence!)),
    [session, sentence],
  );
  const { phase } = useGenerationStream({
    enabled: enabled && session !== null && sentence !== null,
    requestKey: sentence === null || !session ? null : `${session.path}:${sentence}`,
    task: "margin_remark",
    start,
  });
  const remark = phase.kind === "done" ? phase.text.trim() : null;
  const failure = phase.kind === "failed" ? phase.error : null;
  useEffect(() => {
    if (sentence === null) return;
    if (remark !== null) session?.setRemark(sentence, remark);
    if (failure !== null) {
      // The bar says so once for all of them; an error each would be a toast each.
      console.warn(`LOVM could not write a remark on sentence ${sentence}:`, failure);
      setFailed((before) => ({ sentences: new Set(before.sentences).add(sentence), error: failure }));
    }
  }, [remark, failure, sentence, session]);
  // Another document's sentences are other sentences.
  useEffect(() => setFailed({ sentences: new Set(), error: null }), [session]);

  return {
    enabled,
    setEnabled: setWanted,
    waiting: waiting.length,
    failed: enabled ? failed.sentences.size : 0,
    error: enabled ? failed.error : null,
    retry: () => setFailed({ sentences: new Set(), error: null }),
  };
}

export interface LovmAssistant {
  session: LovmSession;
  snapshot: LovmSnapshot;
  settings: LovmSettings;
  /** Why the last change to those settings did not save. */
  settingsError: string | null;
  setShowTentative(show: boolean): void;
  /** What the signals are worth on the models in use. */
  measurement: SignalMeasurement;
  openSettings: (() => void) | null;
  /** What the writer is shown, in document order. */
  verdicts: Verdict[];
  /** Whether the checks that failed are listed, under the marks. */
  showFailures: boolean;
  setShowFailures(show: boolean): void;
  /** The one kind of mark being gone through, or null for all of them. */
  only: Badge | null;
  setOnly(badge: Badge | null): void;
  /** The sentence the caret is in: the one everything here is about. */
  current: SentenceUnit | null;
  caret: number;
  canWrite: boolean;
  panel: LovmPanelTab | null;
  /** Set when the panel was opened from the keyboard, and should take focus. */
  panelTakesFocus: boolean;
  openPanel(tab: LovmPanelTab): void;
  closePanel(): void;
  setHovered(sentence: number | null): void;
  goTo(span: TextSpan): void;
  goToSentence(sentence: number): void;
  step(direction: 1 | -1): boolean;
  showExpected: boolean;
  setShowExpected(show: boolean): void;
  /** Which profile the line across the piece shows, or null for the reader's thread. */
  lineProfile: string | null;
  setLineProfile(profile: string | null): void;
  remarks: MarginRemarks;
  /** Put a rewrite in the sentence's place. Says why when it cannot. */
  acceptRewrite(sentence: number, original: string, rewrite: string): string | null;
}

/**
 * The editor assistant of one open document. `extension` is always installed
 * in the editor and draws nothing by itself; `assistant` is null, and the
 * editor renders as if none of this existed, unless LOVM is enabled and a
 * reader is ready.
 */
export function useLovm({
  documentPath,
  view,
  caret,
  generationReady,
  readOnly,
  onOpenSettings = null,
}: {
  documentPath: string;
  view: EditorView | null;
  caret: number;
  generationReady: boolean;
  readOnly: boolean;
  onOpenSettings?: (() => void) | null;
}): { extension: Extension; assistant: LovmAssistant | null } {
  const readerReady = useReaderStore((state) => state.ready);
  const settings = useSettingsStore((state) => state.settings?.lovm ?? null);
  const session = useSession(documentPath, readerReady && Boolean(settings?.enabled));
  const snapshot = useSyncExternalStore(
    session ? session.subscribe : NO_SUBSCRIPTION,
    session ? session.getSnapshot : NO_SNAPSHOT,
  );
  // What the tiers depend on; any of it changing is another configuration.
  const reader = useSettingsStore((state) => state.settings?.reader ?? null);
  const configuration = session
    ? JSON.stringify([reader, settings?.style_embedder, generationReady])
    : null;
  const measurement = useSignalMeasurement(api, { revision: configuration });
  const showTentative = settings?.show_tentative ?? false;
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [panel, setPanel] = useState<LovmPanelTab | null>(null);
  const [panelTakesFocus, setPanelTakesFocus] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  const [showExpected, setShowExpected] = useState(true);
  const [lineProfile, setLineProfile] = useState<string | null>(null);
  const [showFailures, setShowFailures] = useState(false);
  const [only, setOnly] = useState<Badge | null>(null);

  const analysis = snapshot?.analysis ?? null;
  const verdicts = useMemo(
    () => (analysis ? visibleVerdicts(analysis, showTentative) : []),
    [analysis, showTentative],
  );
  const remarks = useMarginRemarks(session, snapshot, verdicts, generationReady);
  const current = analysis && snapshot ? sentenceAt(analysis, snapshot.doc, caret) : null;

  const goTo = (span: TextSpan) => {
    view?.dispatch({
      selection: { anchor: span.start },
      effects: EditorView.scrollIntoView(span.start, { y: "center" }),
    });
  };
  const goToSentence = (id: number) => {
    const sentence = session?.getSnapshot()?.analysis?.sentences.find((candidate) => candidate.id === id);
    if (sentence) goTo(sentence.span);
  };
  const step = (direction: 1 | -1): boolean => {
    if (!analysis) return false;
    const at = new Map(analysis.sentences.map((sentence) => [sentence.id, sentence.span.start]));
    const from = current?.span.start ?? caret;
    const marked = verdicts.filter(({ badge }) => only === null || badge === only);
    const ahead = marked.filter(({ sentence }) => (at.get(sentence)! - from) * direction > 0);
    // Past the last one it comes round to the first, and the other way about.
    const next = direction === 1 ? ahead[0] ?? marked[0] : ahead[ahead.length - 1] ?? marked[marked.length - 1];
    if (next) goToSentence(next.sentence);
    // With no mark to go to the key still belongs to the assistant.
    return true;
  };
  const openPanel = (tab: LovmPanelTab, takeFocus = false) => {
    setPanelTakesFocus(takeFocus);
    setPanel(tab);
  };

  const host = useRef<LovmEditorHost>(null!);
  host.current = {
    edited: (changes, doc, cursor) => {
      const followed = session?.getSnapshot();
      if (!session || !followed) return;
      if (followed.doc.length === changes.length) session.edit(changes, doc, cursor);
      else session.attach(doc, cursor);
    },
    explain: (sentence) => {
      goToSentence(sentence);
      openPanel("marks");
    },
    explainCaret: () => {
      if (!session) return false;
      openPanel("marks", true);
      return true;
    },
    step,
  };
  const [extension] = useState(() => lovmEditor({
    edited: (...edit) => host.current.edited(...edit),
    explain: (sentence) => host.current.explain(sentence),
    explainCaret: () => host.current.explainCaret(),
    step: (direction) => host.current.step(direction),
  }));

  useEffect(() => {
    if (!session || !view) return;
    session.attach(view.state.doc, view.state.selection.main.head);
    return () => {
      view.dispatch({
        effects: [
          setLovmMarks.of(null),
          setLovmFocus.of({ current: null, hovered: null }),
          setGhost.of({ source: "expected", ghost: null }),
        ],
      });
    };
  }, [session, view]);

  /** Positions are only good in the text they are in: a snapshot the editor
   *  has typed past is followed by another. */
  const draw = (effects: (latest: LovmSnapshot) => Parameters<EditorView["dispatch"]>[0]["effects"]) => {
    const latest = session?.getSnapshot();
    if (view && latest?.doc.eq(view.state.doc)) view.dispatch({ effects: effects(latest) });
  };

  useEffect(() => {
    draw((latest) => {
      const expected = latest.analysis?.revision === latest.revision ? latest.analysis.expected : null;
      return [
        setLovmMarks.of(marksOf(latest, { tentative: showTentative, remarks: remarks.enabled })),
        setGhost.of({ source: "expected", ghost: showExpected && !readOnly ? expected : null }),
      ];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, view, showTentative, remarks.enabled, showExpected, readOnly]);

  const currentId = panel === null ? null : current?.id ?? null;
  useEffect(() => {
    draw((latest) => {
      const spanOf = (id: number | null) =>
        latest.analysis?.sentences.find((sentence) => sentence.id === id)?.span ?? null;
      return setLovmFocus.of({ current: spanOf(currentId), hovered: spanOf(hovered) });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analysis, view, currentId, hovered]);

  const setShowTentative = (show: boolean) => {
    const patch = { lovm: { ...settings!, show_tentative: show } };
    setSettingsError(null);
    api.updateSettings(patch)
      .then(() => useSettingsStore.getState().applySettingsPatch(patch))
      .catch((error) => {
        console.error("Could not save the switch for tentative signals:", error);
        setSettingsError(`Could not save the switch for tentative signals: ${errorMessage(error)}`);
      });
  };

  const acceptRewrite = (id: number, original: string, rewrite: string): string | null => {
    const latest = session?.getSnapshot();
    const span = latest?.analysis?.sentences.find((sentence) => sentence.id === id)?.span;
    if (!view || !session || !span || view.state.sliceDoc(span.start, span.end) !== original) {
      return "The sentence has changed since this rewrite was made. Ask for another.";
    }
    const before = verdicts.find((verdict) => verdict.sentence === id)?.badge ?? null;
    view.dispatch({
      changes: { from: span.start, to: span.end, insert: rewrite },
      selection: { anchor: span.start },
    });
    session.followRewrite({ start: span.start, end: span.start + rewrite.length }, before);
    return null;
  };

  return {
    extension,
    assistant: session && snapshot && settings
      ? {
          session,
          snapshot,
          settings,
          settingsError,
          setShowTentative,
          measurement,
          openSettings: onOpenSettings,
          verdicts,
          showFailures,
          setShowFailures,
          only,
          setOnly,
          current,
          caret,
          canWrite: generationReady,
          panel,
          panelTakesFocus,
          openPanel,
          closePanel: () => {
            setPanel(null);
            // Nothing says so once the panel is closed.
            setOnly(null);
            view?.focus();
          },
          setHovered,
          goTo,
          goToSentence,
          step,
          showExpected,
          setShowExpected,
          lineProfile,
          setLineProfile,
          remarks,
          acceptRewrite,
        }
      : null,
  };
}

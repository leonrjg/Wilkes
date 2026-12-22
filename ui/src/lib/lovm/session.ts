import { ChangeSet, type Text } from "@codemirror/state";
import type { SearchApi } from "../../services/api";
import type {
  Analysis,
  Badge,
  Brief,
  Draft,
  DraftComparison,
  Lens,
  LensSpan,
  ReaderState,
  TextSpan,
} from "../lovm";
import { editedSentences, fromWire, mapSpan, throughEdit, type EditorAnalysis } from "./analysis";
import { CodePointIndex } from "./offsets";

type SessionApi = Pick<
  SearchApi,
  | "lovmOpen" | "lovmEdit" | "lovmClose" | "lovmRunIdle" | "lovmLens" | "lovmStateAt"
  | "lovmSetBrief" | "lovmDismiss" | "lovmRestore"
  | "lovmSaveDraft" | "lovmDeleteDraft" | "lovmCompareDraft" | "onLovmAnalysis"
>;

/** A rewrite the writer accepted, followed until the reader has read it. */
export interface Regrade {
  span: TextSpan | null;
  before: Badge | null;
  /** The first revision that holds the rewrite. */
  revision: number;
}

export interface LovmSnapshot {
  status: "opening" | "open" | "failed";
  /** The text every position below is in. */
  doc: Text;
  revision: number;
  brief: Brief | null;
  drafts: Draft[];
  analysis: EditorAnalysis | null;
  /** Sentences edited since the analysis read them. */
  edited: ReadonlySet<number>;
  lens: Lens | null;
  lensSpans: LensSpan[];
  /** The lens shows something the reader has yet to read for. */
  lensWaiting: boolean;
  comparison: DraftComparison | null;
  /** The reader's reactions, by sentence. */
  remarks: ReadonlyMap<number, string>;
  regrade: Regrade | null;
  error: string | null;
}

/** One sent or pending version of the text, and the edit that led to it. */
interface Version {
  revision: number;
  doc: Text;
  changes: ChangeSet | null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The backend runs commands side by side, so the order they are sent in is
 *  kept here: by path rather than by session, because a document closed and
 *  opened again must not have the first session's close land on the second. */
const turns = new Map<string, Promise<void>>();

function inTurn<T>(path: string, task: () => Promise<T>): Promise<T> {
  const result = (turns.get(path) ?? Promise.resolve()).then(task);
  const settled = result.then(() => {}, () => {});
  turns.set(path, settled);
  void settled.then(() => {
    if (turns.get(path) === settled) turns.delete(path);
  });
  return result;
}

/**
 * The editor's end of one document's analysis session. It gives the backend
 * every text worth reading, with an increasing revision, and keeps what comes
 * back in the positions of the text as it is now: an analysis of an earlier
 * revision is carried through the edits made since, and one older than what is
 * shown, or of a text this session never sent, is dropped.
 */
export class LovmSession {
  private snapshot: LovmSnapshot | null = null;
  private versions: Version[] = [];
  private cursor = 0;
  /** The last revision the backend has been given. */
  private sentRevision = 0;
  private editQueued = false;
  private sendFailed = false;
  private openedRemotely = false;
  private closed = false;
  private lensRunning = false;
  private lensStale = false;
  private unlisten: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly api: SessionApi,
    readonly path: string,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Null until the session has been given a text. */
  readonly getSnapshot = (): LovmSnapshot | null => this.snapshot;

  private set(patch: Partial<LovmSnapshot>) {
    if (!this.snapshot || this.closed) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  private fail(what: string, error: unknown) {
    if (this.closed) return;
    console.error(`LOVM could not ${what} ${this.path}:`, error);
    this.set({ error: `Could not ${what}: ${errorMessage(error)}` });
  }

  // ── The text ───────────────────────────────────────────────────────────────

  /** Follow an editor showing `doc`: open on the first, and treat any other
   *  text than the one last seen as an edit of the whole. */
  attach(doc: Text, cursor: number) {
    if (!this.snapshot) {
      this.snapshot = {
        status: "opening",
        doc,
        revision: 0,
        brief: null,
        drafts: [],
        analysis: null,
        edited: new Set(),
        lens: null,
        lensSpans: [],
        lensWaiting: false,
        comparison: null,
        remarks: new Map(),
        regrade: null,
        error: null,
      };
      this.versions = [{ revision: 0, doc, changes: null }];
      this.cursor = cursor;
      for (const listener of this.listeners) listener();
      this.open();
      return;
    }
    if (!doc.eq(this.snapshot.doc)) {
      const before = this.snapshot.doc.length;
      this.edit(ChangeSet.of({ from: 0, to: before, insert: doc }, before), doc, cursor);
    }
  }

  private open() {
    const { doc } = this.snapshot!;
    this.set({ status: "opening", error: null });
    void inTurn(this.path, async () => {
      if (this.closed) return;
      this.unlisten ??= await this.api.onLovmAnalysis((analysis) => this.receive(analysis));
      if (this.closed) {
        this.stopListening();
        return;
      }
      const opened = await this.api.lovmOpen(this.path, doc.toString());
      this.openedRemotely = true;
      this.set({ status: "open", brief: opened.brief, drafts: opened.drafts });
      // It describes the text just opened, whatever revision it was made at.
      if (opened.analysis && !this.snapshot!.analysis) this.receive({ ...opened.analysis, revision: 0 });
    }).then(
      () => this.queueEdit(),
      (error) => {
        this.set({ status: "failed" });
        this.fail("read", error);
      },
    );
  }

  /** Send again after a failure: the opening, or the text as it is. */
  retry() {
    if (!this.snapshot) return;
    if (this.snapshot.status === "failed") {
      // A session's opening text is its revision 0, and what was typed since
      // the failed one is part of it.
      this.versions = [{ revision: 0, doc: this.snapshot.doc, changes: null }];
      this.set({ revision: 0 });
      this.open();
      return;
    }
    const { doc } = this.snapshot;
    this.set({ error: null });
    this.edit(ChangeSet.empty(doc.length), doc, this.cursor);
  }

  edit(changes: ChangeSet, doc: Text, cursor: number) {
    const before = this.snapshot;
    if (!before || this.closed) return;
    if (changes.length !== before.doc.length) {
      throw new RangeError(`An edit of ${changes.length} was given to a text of ${before.doc.length}`);
    }
    const revision = before.revision + 1;
    this.versions.push({ revision, doc, changes });
    this.cursor = cursor;
    this.set({ ...this.carry(before, changes), doc, revision });
    this.queueEdit();
  }

  /** What is shown, in the positions of the text `changes` leads to. */
  private carry(before: LovmSnapshot, changes: ChangeSet): Partial<LovmSnapshot> {
    if (changes.empty) return {};
    const patch: Partial<LovmSnapshot> = {
      lensSpans: throughEdit.lens(before.lensSpans, changes),
      comparison: before.comparison && throughEdit.comparison(before.comparison, changes),
      regrade: before.regrade && {
        ...before.regrade,
        span: before.regrade.span && mapSpan(before.regrade.span, changes),
      },
    };
    if (!before.analysis) return patch;
    const edited = new Set([...before.edited, ...editedSentences(before.analysis.sentences, changes)]);
    const analysis = throughEdit.analysis(before.analysis, changes);
    return {
      ...patch,
      analysis,
      edited,
      // A reaction is to the words as they were.
      remarks: new Map([...before.remarks].filter(([id]) =>
        !edited.has(id) && analysis.sentences.some((sentence) => sentence.id === id))),
    };
  }

  /** One edit waits at a time, and takes the text as it is when its turn
   *  comes, so typing faster than the backend answers queues nothing up. */
  private queueEdit() {
    if (this.editQueued || !this.openedRemotely || this.sentRevision === this.snapshot!.revision) return;
    this.editQueued = true;
    inTurn(this.path, async () => {
      this.editQueued = false;
      await this.sendEdit();
    }).catch((error) => this.fail("send the latest text of", error));
  }

  private async sendEdit() {
    const { doc, revision } = this.snapshot!;
    if (this.closed || this.sentRevision === revision) return;
    const text = doc.toString();
    const cursor = new CodePointIndex(text).toCodePoint(this.cursor);
    const previous = this.sentRevision;
    this.sentRevision = revision;
    try {
      await this.api.lovmEdit(this.path, text, cursor, revision);
    } catch (error) {
      this.sentRevision = previous;
      this.sendFailed = true;
      throw error;
    }
    if (this.sendFailed) {
      this.sendFailed = false;
      this.set({ error: null });
    }
  }

  private receive(raw: Analysis) {
    const before = this.snapshot;
    if (this.closed || !before || raw.path !== this.path) return;
    if (before.analysis && raw.revision < before.analysis.revision) return;
    const at = this.versions.findIndex((version) => version.revision === raw.revision);
    if (at < 0) {
      console.warn(`LOVM dropped an analysis of revision ${raw.revision} of ${this.path}, which it did not send`);
      return;
    }
    let analysis: EditorAnalysis;
    const edited = new Set<number>();
    try {
      analysis = fromWire.analysis(raw, this.versions[at].doc);
    } catch (error) {
      this.fail("place the reading of", error);
      return;
    }
    for (const { changes } of this.versions.slice(at + 1)) {
      for (const id of editedSentences(analysis.sentences, changes!)) edited.add(id);
      if (!changes!.empty) analysis = throughEdit.analysis(analysis, changes!);
    }
    // Nothing older can be shown any more, so nothing older is needed to map it.
    this.versions = this.versions.slice(at);
    const sentences = new Set(analysis.sentences.map((sentence) => sentence.id));
    this.set({
      analysis,
      edited,
      remarks: new Map([...before.remarks].filter(([id]) => sentences.has(id))),
    });
    if (before.lens?.kind === "dependency" && !sentences.has(before.lens.sentence)) this.setLens(null);
    else this.refreshLens();
  }

  // ── Asking ─────────────────────────────────────────────────────────────────

  /** Send a command once the backend holds the text as it is now. */
  readonly inOrder = <T>(call: () => Promise<T>): Promise<T> =>
    // The call itself is not waited for in the queue: a slow answer must not
    // hold back the edits behind it.
    inTurn(this.path, async () => {
      if (this.closed) throw new Error("The document was closed");
      if (!this.openedRemotely) throw new Error("The document has not been opened for reading");
      await this.sendEdit();
      return { answer: call() };
    }).then(({ answer }) => answer);

  /** Ask something answered in offsets. The answer does not say which text it
   *  measured, so one that an edit overtook is asked again. */
  private async measure<T, U>(
    call: (index: CodePointIndex) => Promise<T>,
    locate: (answer: T, doc: Text) => U,
  ): Promise<U> {
    for (;;) {
      let asked = -1;
      const answer = await this.inOrder(() => {
        asked = this.snapshot!.revision;
        return call(new CodePointIndex(this.snapshot!.doc.toString()));
      });
      if (this.closed) throw new Error("The document was closed");
      const { revision, doc } = this.snapshot!;
      if (asked === revision) return locate(answer, doc);
    }
  }

  setLens(lens: Lens | null) {
    this.set({ lens, lensSpans: [], lensWaiting: false });
    this.refreshLens();
  }

  /** A lens shows the reading as it stands, so it is asked for again with
   *  every analysis; one request runs at a time. */
  private refreshLens() {
    if (!this.snapshot!.lens) return;
    if (this.lensRunning) {
      this.lensStale = true;
      return;
    }
    const lens = this.snapshot!.lens;
    this.lensRunning = true;
    this.lensStale = false;
    this.measure(() => this.api.lovmLens(this.path, lens), (spans, doc) => spans && fromWire.lens(spans, doc))
      .then((spans) => {
        if (this.snapshot!.lens === lens) this.set({ lensSpans: spans ?? [], lensWaiting: spans === null });
      })
      .catch((error) => {
        if (this.snapshot!.lens !== lens) return;
        this.set({ lens: null, lensSpans: [], lensWaiting: false });
        this.fail("apply the lens to", error);
      })
      .finally(() => {
        this.lensRunning = false;
        if (!this.closed && (this.lensStale || this.snapshot!.lens !== lens)) this.refreshLens();
      });
  }

  /** What the reader holds at an editor position of the current text. Null if
   *  the text was edited away from under the question. */
  async stateAt(position: number): Promise<ReaderState | null> {
    const { revision } = this.snapshot!;
    return this.measure(
      (index) => this.snapshot!.revision === revision
        ? this.api.lovmStateAt(this.path, index.toCodePoint(position))
        : Promise.resolve(null),
      (state, doc) => state && fromWire.state(state, doc),
    );
  }

  runIdle(): Promise<void> {
    return this.inOrder(() => this.api.lovmRunIdle(this.path));
  }

  async setBrief(brief: Brief): Promise<void> {
    await this.inOrder(() => this.api.lovmSetBrief(this.path, brief));
    this.set({ brief });
  }

  async dismiss(sentence: number, badge: Badge, decision: string | null, reason: string): Promise<void> {
    await this.inOrder(() => this.api.lovmDismiss(this.path, sentence, badge, decision, reason));
    this.setDismissal(sentence, badge, decision, reason);
  }

  async restore(sentence: number, badge: Badge, decision: string | null): Promise<void> {
    await this.inOrder(() => this.api.lovmRestore(this.path, sentence, badge, decision));
    this.setDismissal(sentence, badge, decision, null);
  }

  /** The next analysis says the same; this only spares the wait for it. */
  private setDismissal(sentence: number, badge: Badge, decision: string | null, reason: string | null) {
    const analysis = this.snapshot!.analysis;
    if (!analysis) return;
    this.set({
      analysis: {
        ...analysis,
        verdicts: analysis.verdicts.map((verdict) =>
          verdict.sentence === sentence && verdict.badge === badge && verdict.decision === decision
            ? { ...verdict, dismissed: reason === null ? null : { badge, reason } }
            : verdict),
      },
    });
  }

  async saveDraft(name: string): Promise<void> {
    const draft = await this.inOrder(() => this.api.lovmSaveDraft(this.path, name));
    this.set({ drafts: [...this.snapshot!.drafts, draft] });
  }

  async deleteDraft(id: string): Promise<void> {
    await this.inOrder(() => this.api.lovmDeleteDraft(this.path, id));
    const { drafts, comparison } = this.snapshot!;
    this.set({
      drafts: drafts.filter((draft) => draft.id !== id),
      comparison: comparison?.draft.id === id ? null : comparison,
    });
  }

  async compareDraft(id: string): Promise<void> {
    const comparison = await this.measure(
      () => this.api.lovmCompareDraft(this.path, id),
      fromWire.comparison,
    );
    this.set({ comparison });
  }

  clearComparison() {
    this.set({ comparison: null });
  }

  setRemark(sentence: number, remark: string) {
    this.set({ remarks: new Map(this.snapshot!.remarks).set(sentence, remark) });
  }

  /** Follow the passage an accepted rewrite was just put in, for its grade. */
  followRewrite(span: TextSpan, before: Badge | null) {
    this.set({ regrade: { span, before, revision: this.snapshot!.revision } });
  }

  private stopListening() {
    this.unlisten?.();
    this.unlisten = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopListening();
    inTurn(this.path, async () => {
      if (this.openedRemotely) await this.api.lovmClose(this.path);
    }).catch((error) => console.error(`LOVM could not close ${this.path}:`, error));
  }
}

/** The badges an accepted rewrite was given, or null while the reader has yet
 *  to finish with it. */
export function regradeResult(snapshot: LovmSnapshot, showTentative: boolean): Badge[] | null {
  const { regrade, analysis } = snapshot;
  if (!regrade?.span || !analysis || analysis.revision < regrade.revision) return null;
  if (analysis.running.some((cadence) => cadence !== "idle")) return null;
  const { start, end } = regrade.span;
  const within = new Set(analysis.sentences
    .filter(({ span }) => span.start < end && span.end > start)
    .map((sentence) => sentence.id));
  return analysis.verdicts
    .filter((verdict) => within.has(verdict.sentence) && !verdict.dismissed && (showTentative || !verdict.tentative))
    .map((verdict) => verdict.badge);
}

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AcquiredFiles,
  BrowseControls,
  CatalogueGrain,
  FilterControl,
  LiteratureProviderInfo,
  LiteratureSearchResult,
} from "../lib/types";

vi.mock("./Toast", () => ({ useToasts: () => ({ addToast: vi.fn() }) }));

vi.mock("../services", () => ({
  isTauri: true,
  api: {
    listSavedWorks: vi.fn(() => Promise.resolve([])),
    saveWork: vi.fn(),
    removeSavedWork: vi.fn(() => Promise.resolve()),
    markSavedWorkAcquired: vi.fn(() => Promise.resolve(null)),
    updateSavedWorkNote: vi.fn(),
    catalogueAcquireCourse: vi.fn(),
    literatureProviders: vi.fn(),
    literatureSearch: vi.fn(),
    literatureBrowse: vi.fn(),
    literatureFilterSuggest: vi.fn(),
    literatureCompose: vi.fn(),
    literatureComposeCancel: vi.fn(() => Promise.resolve()),
    literatureAcquire: vi.fn(),
    listFiles: vi.fn(() => Promise.resolve({ files: [], omitted: [] })),
    feedsList: vi.fn(() => Promise.resolve([])),
    feedItems: vi.fn(() => Promise.resolve({ items: [], inbox_total: 0 })),
    feedAdd: vi.fn(),
    onFeedsChanged: vi.fn(() => Promise.resolve(() => {})),
  },
  source: {
    type: "desktop",
    deletionKind: "trash",
    importFiles: vi.fn(() => Promise.resolve([])),
  },
}));

import { api, source } from "../services";
import CataloguePane from "./CataloguePane";
import { useCatalogueStore } from "../stores/useCatalogueStore";

/** What a pane's own search holds, as against what every pane shares. */
const SEARCH_KEYS = new Set([
  "query",
  "providers",
  "literatureLoading",
  "literatureMore",
  "literatureMoreError",
  "literature",
  "literatureError",
  "browseOpen",
  "refinements",
  "listings",
  "composing",
  "composed",
  "composeError",
  "composedQuery",
]);

/** The pane in use. */
function pane() {
  const { panes, focusedPane } = useCatalogueStore.getState();
  return panes.find((candidate) => candidate.id === focusedPane)!;
}

/** The pane's search and what it shares with the others, read as one. */
function held() {
  return { ...useCatalogueStore.getState(), ...pane().search.getState() };
}

/** Sets each field where it lives: in the pane's search, or in what is shared. */
function setCatalogue(partial: Record<string, unknown>) {
  const search: Record<string, unknown> = {};
  const shared: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(partial)) {
    (SEARCH_KEYS.has(key) ? search : shared)[key] = value;
  }
  pane().search.setState(search);
  useCatalogueStore.setState(shared);
}
import { useGenerationStore } from "../stores/useGenerationStore";
import { useSavedWorksStore } from "../stores/useSavedWorksStore";
import { useViewerStore } from "../stores/useViewerStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useWorkspaceStore } from "../stores/useWorkspaceStore";

const WORK: LiteratureSearchResult = {
  id: "W1",
  doi: "10.1000/lists",
  title: "Persistent Lists Revisited",
  year: 2021,
  publication_date: null,
  venue: "Journal of Functional Programming",
  citation_count: 12,
  is_open_access: true,
  pdf_url: "https://example.invalid/lists.pdf",
  landing_page_url: null,
  image_url: null,
  open_access_status: "gold",
  license: "cc-by",
  authors: null,
  publisher: null,
  language: null,
  file_format: null,
  file_size: null,
  summary: null,
  subject: null,
  kind: null,
  pages: null,
  recall_score: null,
  acquisition: "direct",
};

/** What a learning catalogue answers with: the same result, carrying the
 *  facts a catalogue knows and none a bibliographic index does. */
const REFERENCE: LiteratureSearchResult = {
  ...WORK,
  id: "python~3.12",
  doi: null,
  title: "Python 3.12",
  year: null,
  venue: null,
  citation_count: null,
  pdf_url: null,
  landing_page_url: "https://example.invalid/python",
  image_url: null,
  open_access_status: null,
  license: "PSF",
  authors: "PSF",
  summary: "The language reference and standard library.",
  subject: "Programming",
  kind: "reference",
  recall_score: 6.1,
  acquisition: "none",
};

const control = (
  name: string,
  label: string,
  input: FilterControl["input"],
  rest: Partial<FilterControl> = {},
): FilterControl => ({
  name,
  label,
  group: null,
  input,
  options: [],
  modes: [],
  from_result: null,
  ...rest,
});

/** A small declaration with one filter of each plain kind, said the way the
 *  backend reports it. */
const OPENALEX_BROWSE: BrowseControls = {
  keyword: true,
  keyword_required: false,
  total: true,
  paged: true,
  sort: {
    default: "cited_by_count:desc",
    keyword_default: "relevance_score:desc",
    options: [
      { value: "cited_by_count:desc", label: "Most cited" },
      { value: "publication_date:desc", label: "Newest first" },
    ],
  },
  modes: [
    { value: "any", label: "Any of" },
    { value: "none", label: "None of" },
  ],
  filters: [
    control("year_from", "From", "integer", { group: "Year" }),
    control("year_to", "To", "integer", { group: "Year" }),
    control("type", "Type", "options", {
      options: [
        { value: "article", label: "Article" },
        { value: "book", label: "Book" },
      ],
    }),
    control("open_access", "Open access only", "toggle"),
  ],
};

/** A declaration with the richer value sources: several values combined by a
 *  mode, values the provider suggests, and a value taken from a row. */
const RICH_BROWSE: BrowseControls = {
  ...OPENALEX_BROWSE,
  filters: [
    control("language", "Language", "options", {
      modes: ["any", "none"],
      options: [
        { value: "en", label: "English" },
        { value: "fr", label: "French" },
      ],
    }),
    control("author", "Author", "suggest", { modes: ["any", "none"] }),
    control("title", "Title mentions", "text"),
    control("cites", "Works citing", "result", { from_result: "id" }),
  ],
};

function provider(
  id: string,
  name: string,
  browse: BrowseControls | null = null,
  enabled = true,
): LiteratureProviderInfo {
  return {
    provider: id,
    name,
    enabled,
    builtin: true,
    base_url: `https://api.${id}.example`,
    default_base_url: `https://api.${id}.example`,
    capabilities: {
      paged_search: true,
      browse,
      lookup: true,
      references: false,
      resolve_download: false,
      mirrored: false,
    },
    secrets: [],
    mirror: null,
  };
}

/** A learning catalogue as the registry reports it: a provider answered from
 *  the mirror, on because the mirror holds it. */
function catalogue(id: string, name: string, grain: CatalogueGrain): LiteratureProviderInfo {
  return {
    ...provider(id, name),
    default_base_url: null,
    capabilities: {
      paged_search: false,
      browse: null,
      lookup: false,
      references: false,
      resolve_download: false,
      mirrored: true,
    },
    mirror: { grain, records: 700, synced_at_ms: 1 },
  };
}

const providers = api.literatureProviders as unknown as ReturnType<typeof vi.fn>;
const literature = api.literatureSearch as unknown as ReturnType<typeof vi.fn>;
const browse = api.literatureBrowse as unknown as ReturnType<typeof vi.fn>;
const literatureAcquire = api.literatureAcquire as unknown as ReturnType<typeof vi.fn>;
const composeCall = api.literatureCompose as unknown as ReturnType<typeof vi.fn>;
const composeCancel = api.literatureComposeCancel as unknown as ReturnType<typeof vi.fn>;
const acquireCourse = api.catalogueAcquireCourse as unknown as ReturnType<typeof vi.fn>;
const importFiles = (source as unknown as { importFiles: ReturnType<typeof vi.fn> }).importFiles;


/** A source's checkbox in the Search in picker, opening the picker first. */
async function findSource(name: string): Promise<HTMLInputElement> {
  const picker = await screen.findByRole("button", { name: /^Sources:/ });
  if (picker.getAttribute("aria-expanded") !== "true") fireEvent.click(picker);
  return screen.getByRole("checkbox", { name }) as HTMLInputElement;
}

describe("CataloguePane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useCatalogueStore.getState().reset();
    // The filters outlive a reset by design, so a test that means "nothing
    // filtered" says so rather than assuming the last test left it that way.
    // A fresh pane is a fresh search; the stored choice it starts on is reset.
    useCatalogueStore.setState({
      panes: [],
      focusedPane: null,
      preferredProviders: null,
      legacy: undefined,
      providerOptions: [],
      providerOptionsError: null,
    });
    useCatalogueStore.getState().newPane();
    useSettingsStore.setState({ directory: "/library", refreshFileList: vi.fn() as never });
    useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null } as never);
    useGenerationStore.setState({ ready: false });
    useSavedWorksStore.setState({ works: [] });
    composeCancel.mockResolvedValue(undefined);
    providers.mockResolvedValue([
      provider("semantic_scholar", "Semantic Scholar"),
      provider("openalex", "OpenAlex", OPENALEX_BROWSE),
    ]);
    literature.mockResolvedValue({
      query: "python lists",
      providers: [{ provider: "openalex", name: "OpenAlex", results: [WORK], error: null }],
    });
  });

  const submit = (text: string) => {
    fireEvent.change(screen.getByLabelText("Search catalogues and literature"), {
      target: { value: text },
    });
    fireEvent.submit(screen.getByLabelText("Search catalogues and literature"));
  };

  /** The installation the unification is about: a catalogue the mirror holds
   *  beside an index the user enabled. */
  const withCatalogue = () => {
    providers.mockResolvedValue([
      catalogue("devdocs", "DevDocs", "reference"),
      provider("openalex", "OpenAlex", OPENALEX_BROWSE),
    ]);
    literature.mockResolvedValue({
      query: "python lists",
      providers: [
        { provider: "devdocs", name: "DevDocs", results: [REFERENCE], error: null },
        { provider: "openalex", name: "OpenAlex", results: [WORK], error: null },
      ],
    });
  };

  /// What was kept is listed as the rows a search shows, newest first, each
  /// with where it landed in the library and the user's note.
  it("lists the saved works with where each landed and a note to edit", async () => {
    const openFile = vi.fn();
    useViewerStore.setState({ openFile } as never);
    const older = {
      id: "s1",
      provider: "openalex",
      work: WORK,
      note: "read the proofs",
      saved_at: "2026-10-01T00:00:00Z",
      acquired: { path: "/library/lists.pdf", acquired_at: "2026-10-02T00:00:00Z" },
    };
    const newer = {
      id: "s2",
      provider: "devdocs",
      work: REFERENCE,
      note: null,
      saved_at: "2026-10-03T00:00:00Z",
      acquired: null,
    };
    useSavedWorksStore.setState({ works: [older, newer] });
    (api.updateSavedWorkNote as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...newer,
      note: "the dict chapter",
    });
    render(<CataloguePane pane={pane()} />);

    fireEvent.click(screen.getByRole("button", { name: "Saved works" }));
    expect(screen.queryByLabelText("Search catalogues and literature")).toBeNull();
    const titles = screen
      .getAllByText(/Persistent Lists Revisited|Python 3\.12/)
      .map((element) => element.textContent);
    expect(titles).toEqual(["Python 3.12", "Persistent Lists Revisited"]);
    expect(screen.getByText("read the proofs")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Open Persistent Lists Revisited from the library"));
    expect(openFile).toHaveBeenCalledWith("/library/lists.pdf");

    fireEvent.click(screen.getByLabelText("Add note for Python 3.12"));
    fireEvent.change(screen.getByLabelText("Note for Python 3.12"), {
      target: { value: "the dict chapter" },
    });
    fireEvent.click(screen.getByText("Save note"));
    await waitFor(() =>
      expect(api.updateSavedWorkNote).toHaveBeenCalledWith("s2", "the dict chapter"),
    );
    expect(await screen.findByText("the dict chapter")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Saved works" }));
    expect(screen.getByLabelText("Search catalogues and literature")).toBeTruthy();
  });

  it("says when nothing has been saved", () => {
    render(<CataloguePane pane={pane()} />);
    fireEvent.click(screen.getByRole("button", { name: "Saved works" }));
    expect(screen.getByText(/Nothing saved yet/)).toBeTruthy();
  });

  it("clears the catalogue query and results, refocuses the input, and preserves filters and downloads", async () => {
    render(<CataloguePane pane={pane()} />);
    expect(screen.queryByRole("button", { name: "Clear catalogue search" })).toBeNull();
    submit("python lists");
    await screen.findByText("Persistent Lists Revisited");
    const refinement = { filters: { type: ["book"] }, modes: {}, labels: {}, sort: null };
    act(() => setCatalogue({
      refinements: { openalex: refinement },
      adding: { "openalex:W1": "fetching" },
      acquired: { "already-added": "/library/book.pdf" },
    }));
    const before = held();
    const clear = screen.getByRole("button", { name: "Clear catalogue search" });
    expect(clear.parentElement).toBe(screen.getByLabelText("Search catalogues and literature").parentElement);
    fireEvent.click(clear);
    const input = screen.getByLabelText("Search catalogues and literature");
    expect(input).toHaveProperty("value", "");
    expect(document.activeElement).toBe(input);
    expect(screen.queryByText("Persistent Lists Revisited")).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear catalogue search" })).toBeNull();
    const state = held();
    expect(state.query).toBe("");
    expect(state.literature).toBeNull();
    expect(state.refinements).toEqual(before.refinements);
    expect(state.adding).toEqual(before.adding);
    expect(state.acquired).toEqual(before.acquired);
    expect(literature).toHaveBeenCalledTimes(1);
  });

  it("ignores a pending search response after clearing the catalogue search", async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.literatureSearch>>) => void;
    literature.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await waitFor(() => expect(literature).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Clear catalogue search" }));
    await act(async () => { finish(answerOf("openalex", "OpenAlex", [WORK])); });
    expect(screen.queryByText("Persistent Lists Revisited")).toBeNull();
    expect(held().literature).toBeNull();
    expect(held().literatureLoading).toBe(false);
  });

  /// A catalogue is one more provider: one request asks it and the index, and
  /// each answers under its own name in the one list.
  it("asks a catalogue and an index the same question, each under its own name", async () => {
    withCatalogue();
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    submit("python lists");
    expect(await screen.findByText("Python 3.12")).toBeTruthy();
    expect(screen.getByText("Persistent Lists Revisited")).toBeTruthy();
    expect(literature).toHaveBeenCalledTimes(1);
    expect(literature).toHaveBeenCalledWith("python lists", 10, undefined);
    // No second section and no second filter: both are sources of the one picker.
    expect(screen.getAllByRole("group", { name: "Search in" })).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "Open catalogues" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Textbooks" })).toBeNull();
    // What a catalogue holds is said beside its name, which does not say it.
    expect(screen.getByRole("heading", { name: /DevDocs\s*Reference · 1/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /OpenAlex\s*1/ })).toBeTruthy();
  });

  /// Deselecting a catalogue is deselecting a provider: it is not asked, and
  /// nothing else is asked again.
  it("leaves a deselected catalogue out of the question", async () => {
    withCatalogue();
    render(<CataloguePane pane={pane()} />);
    fireEvent.click(await findSource("DevDocs"));
    submit("python lists");
    await screen.findByText("Persistent Lists Revisited");
    expect(literature).toHaveBeenCalledWith("python lists", 10, ["openalex"]);
    expect(screen.queryByText("Python 3.12")).toBeNull();
  });

  /// A result carries the facts its source knows and the row shows those: a
  /// catalogue's record has a subject and a blurb, and no year or
  /// citation count to show a blank for.
  it("shows a catalogue's result by what a catalogue knows about it", async () => {
    withCatalogue();
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Python 3.12");
    expect(screen.getByText("The language reference and standard library.")).toBeTruthy();
    // Authors and publisher are both "PSF"; the line says it once.
    expect(screen.getByText("Programming · PSF")).toBeTruthy();
    expect(screen.getByText(/No downloadable copy/)).toBeTruthy();
  });

  /// A catalogue that cannot answer says why under its own name, like any
  /// provider that cannot. "Nothing found" for a word that was never looked
  /// for would be a lie by omission.
  it("says under a catalogue's name why it could not search for a query", async () => {
    withCatalogue();
    literature.mockResolvedValue({
      query: "C",
      providers: [
        {
          provider: "devdocs",
          name: "DevDocs",
          results: null,
          error: "nothing in “C” could be searched for; single letters and very common words are dropped before the query runs",
        },
      ],
    });
    render(<CataloguePane pane={pane()} />);
    submit("C");
    await expectPaneError("DevDocs could not answer", /nothing in “C” could be searched for/);
  });

  /// A course is many files and a syllabus, fetched from its landing page and
  /// imported into a folder of its own — through the same row and the same
  /// button as a single file.
  it("adds a course from a catalogue into its own folder", async () => {
    const course: LiteratureSearchResult = {
      ...REFERENCE,
      id: "18.06",
      title: "Linear Algebra",
      kind: "course",
      landing_page_url: "https://ocw.example.invalid/18-06",
      image_url: null,
      acquisition: "course",
    };
    providers.mockResolvedValue([catalogue("mit_ocw", "MIT OCW", "course")]);
    literature.mockResolvedValue({
      query: "linear algebra",
      providers: [{ provider: "mit_ocw", name: "MIT OCW", results: [course], error: null }],
    });
    acquireCourse.mockResolvedValue({
      directory: "/uploads/18-06",
      folder: "18-06 Linear Algebra",
      document: "/uploads/18-06/course.md",
      documents: [{ path: "/uploads/18-06/lecture-1.pdf" }],
      failures: [],
      skipped: [{}],
    });
    render(<CataloguePane pane={pane()} />);
    submit("linear algebra");
    fireEvent.click(await screen.findByLabelText("Add Linear Algebra to library"));
    await waitFor(() => {
      expect(acquireCourse).toHaveBeenCalledWith("https://ocw.example.invalid/18-06");
      expect(importFiles).toHaveBeenCalledWith(
        ["/uploads/18-06/course.md", "/uploads/18-06/lecture-1.pdf"],
        "/library",
        "move",
        "18-06 Linear Algebra",
      );
    });
    expect(await screen.findByText(/1 document and a syllabus, 1 skipped/)).toBeTruthy();
    expect(literatureAcquire).not.toHaveBeenCalled();
  });

  /// The pane used to store a grain filter beside the provider filter. What
  /// they amounted to together is one selection, and upgrading keeps it: the
  /// catalogues of the grains that were on, and the providers that were.
  it("turns a stored grain filter into the catalogues it meant", async () => {
    localStorage.setItem(
      "wilkes.catalogue.filters",
      JSON.stringify({ grains: ["reference"], providers: null, collapsed: ["literature"] }),
    );
    setCatalogue({ providers: null, legacy: { grains: ["reference"] } });
    providers.mockResolvedValue([
      catalogue("libretexts", "LibreTexts", "textbook"),
      catalogue("devdocs", "DevDocs", "reference"),
      provider("openalex", "OpenAlex"),
    ]);
    render(<CataloguePane pane={pane()} />);
    await waitFor(() => {
      expect(held().providers).toEqual(["devdocs", "openalex"]);
    });
    expect(JSON.parse(localStorage.getItem("wilkes.catalogue.filters") ?? "null")).toEqual({
      providers: ["devdocs", "openalex"],
    });
    expect((await findSource("LibreTexts")).checked).toBe(false);
  });

  /// Nothing was filtered before, so nothing is now — and a source added
  /// later still joins, which an enumeration of today's would not allow.
  it("keeps an unfiltered stored choice unfiltered", async () => {
    setCatalogue({ providers: null, legacy: { grains: null } });
    providers.mockResolvedValue([
      catalogue("devdocs", "DevDocs", "reference"),
      provider("openalex", "OpenAlex"),
    ]);
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    expect(held().providers).toBeNull();
    expect(held().legacy).toBeUndefined();
  });

  /// Narrowing to one provider asks that provider alone. Filtering the answer
  /// afterwards would have spent the request on a rate-limited service for
  /// results it then threw away.
  it("asks only the selected providers and remembers the choice", async () => {
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    fireEvent.click(await findSource("Semantic Scholar"));
    submit("python lists");
    await screen.findByText("Persistent Lists Revisited");
    expect(literature).toHaveBeenCalledWith("python lists", 10, ["openalex"]);
    expect(JSON.parse(localStorage.getItem("wilkes.catalogue.filters") ?? "null")).toEqual({
      providers: ["openalex"],
    });
  });

  /// Turning a provider back off is free: its siblings' answers are held and
  /// the row is simply no longer listed.
  it("narrows without asking anything again", async () => {
    literature.mockResolvedValue({
      query: "python lists",
      providers: [
        { provider: "semantic_scholar", name: "Semantic Scholar", results: [], error: null },
        { provider: "openalex", name: "OpenAlex", results: [WORK], error: null },
      ],
    });
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    submit("python lists");
    await screen.findByText("Persistent Lists Revisited");
    fireEvent.click(await findSource("OpenAlex"));
    await waitFor(() => expect(screen.queryByText("Persistent Lists Revisited")).toBeNull());
    expect(literature).toHaveBeenCalledTimes(1);
  });

  /// Re-selecting a provider asks that provider, and only that provider: the
  /// siblings already answered this question.
  it("asks only the provider a widened filter adds", async () => {
    setCatalogue({ providers: ["openalex"] });
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    submit("python lists");
    await screen.findByText("Persistent Lists Revisited");
    literature.mockResolvedValue({
      query: "python lists",
      providers: [
        { provider: "semantic_scholar", name: "Semantic Scholar", results: [], error: null },
      ],
    });
    fireEvent.click(await findSource("Semantic Scholar"));
    await waitFor(() => {
      expect(literature).toHaveBeenLastCalledWith("python lists", 10, [
        "semantic_scholar",
      ]);
    });
    // The first provider's answer survived the second request.
    expect(screen.getByText("Persistent Lists Revisited")).toBeTruthy();
    expect(screen.getByText(/Semantic Scholar returned nothing/)).toBeTruthy();
  });

  /// A widening that fails must not take the results the user is already
  /// reading with it.
  it("keeps the answers it holds when a widening request fails", async () => {
    setCatalogue({ providers: ["openalex"] });
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    submit("python lists");
    await screen.findByText("Persistent Lists Revisited");
    literature.mockRejectedValue(new Error("network is down"));
    fireEvent.click(await findSource("Semantic Scholar"));
    expect(await screen.findByText(/network is down/)).toBeTruthy();
    expect(screen.getByText("Persistent Lists Revisited")).toBeTruthy();
  });

  /// Deselecting every provider is a thing a user is allowed to mean. It is
  /// not "ask them all", and it is not a search.
  it("asks nobody when no provider is selected", async () => {
    setCatalogue({ providers: [] });
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    expect(await screen.findByText(/No source selected/)).toBeTruthy();
    expect(literature).not.toHaveBeenCalled();
  });

  /// A stored filter naming a provider the user has since removed would be
  /// refused by the backend on every search, so it is dropped on the way in.
  it("drops a stored provider that no longer exists", async () => {
    setCatalogue({ providers: ["openalex", "custom:gone"] });
    render(<CataloguePane pane={pane()} />);
    await waitFor(() => {
      expect(held().providers).toEqual(["openalex"]);
    });
  });

  /// The filter is offered from the registry, so a failure to read it is said
  /// rather than shown as an empty row that reads like "none configured".
  it("says when the provider list could not be read", async () => {
    providers.mockRejectedValue(new Error("no backend"));
    render(<CataloguePane pane={pane()} />);
    await expectPaneError("The sources could not be listed", /no backend/);
  });

  /// A provider that is down is reported beside the ones that answered.
  it("reports a failing provider without hiding the others", async () => {
    literature.mockResolvedValue({
      query: "python lists",
      providers: [
        { provider: "semantic_scholar", name: "Semantic Scholar", results: null, error: "429 Too Many Requests" },
        { provider: "openalex", name: "OpenAlex", results: [WORK], error: null },
      ],
    });
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await expectPaneError("Semantic Scholar could not answer", /429/);
    expect(screen.getByText("Persistent Lists Revisited")).toBeTruthy();
  });

  /// No source being on is a setting to change, not "nothing found".
  it("says when no source is on", async () => {
    providers.mockResolvedValue([]);
    literature.mockResolvedValue({ query: "python lists", providers: [] });
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    expect(await screen.findByText(/No sources enabled/)).toBeTruthy();
  });

  // ── Reading on in a keyword search ───────────────────────────────────────

  const hits = (count: number, from = 0): LiteratureSearchResult[] =>
    Array.from({ length: count }, (_, i) => ({
      ...WORK,
      id: `S${from + i}`,
      title: `Searched work ${from + i}`,
    }));
  const answerOf = (id: string, name: string, results: LiteratureSearchResult[]) => ({
    query: "python lists",
    providers: [{ provider: id, name, results, error: null }],
  });

  it("reads on in a keyword search, one provider at a time, appending to what it said", async () => {
    literature
      .mockResolvedValueOnce({
        query: "python lists",
        providers: [
          { provider: "semantic_scholar", name: "Semantic Scholar", results: hits(2), error: null },
          { provider: "openalex", name: "OpenAlex", results: hits(10), error: null },
        ],
      })
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(4, 10)));
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Searched work 9");

    // Semantic Scholar's page was short, so it has no next one; OpenAlex's was
    // full, so it has.
    expect(screen.queryByRole("button", { name: "Load more from Semantic Scholar" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load more from OpenAlex" }));
    expect(await screen.findByText("Searched work 13")).toBeTruthy();
    // Only that provider was asked, for the next page of the same question.
    expect(literature).toHaveBeenLastCalledWith("python lists", 10, ["openalex"], 2);
    // And a short page was the last.
    expect(screen.queryByRole("button", { name: "Load more from OpenAlex" })).toBeNull();
  });

  /// A provider whose manifest names no page would answer its first again.
  /// A keyword alone needs no listing: a provider that only searches is
  /// followed through its search.
  it("offers to follow a keyword answer from a provider with no listing", async () => {
    literature.mockResolvedValue({
      query: "python lists",
      providers: [{ provider: "semantic_scholar", name: "Semantic Scholar", results: [], error: null }],
    });
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    expect(await screen.findByRole("button", { name: "Follow Semantic Scholar" })).toBeTruthy();
  });

  it("lists a work once when two pages both return it", async () => {
    literature
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10)))
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", [...hits(1, 9), ...hits(2, 10)]));
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Searched work 9");
    fireEvent.click(screen.getByRole("button", { name: "Load more from OpenAlex" }));
    await screen.findByText("Searched work 11");
    expect(screen.getAllByText("Searched work 9")).toHaveLength(1);
  });

  /// Kitsu, filtered, answers an offset with the page before it: page 2 is
  /// page 1 again. The press reads past it to page 3 rather than doing nothing.
  it("reads past a next page that repeats what is shown", async () => {
    literature
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10)))
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10)))
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10, 10)));
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Searched work 9");
    fireEvent.click(screen.getByRole("button", { name: "Load more from OpenAlex" }));
    expect(await screen.findByText("Searched work 19")).toBeTruthy();
    expect(literature).toHaveBeenNthCalledWith(2, "python lists", 10, ["openalex"], 2);
    expect(literature).toHaveBeenNthCalledWith(3, "python lists", 10, ["openalex"], 3);
    expect(screen.queryByText(/already shown/)).toBeNull();
    // The next press goes on from the page that was read.
    literature.mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10, 20)));
    fireEvent.click(screen.getByRole("button", { name: "Load more from OpenAlex" }));
    expect(await screen.findByText("Searched work 29")).toBeTruthy();
    expect(literature).toHaveBeenNthCalledWith(4, "python lists", 10, ["openalex"], 4);
  });

  it("says so when the page after a repeated one repeats too, and skips no further", async () => {
    literature
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10)))
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10)))
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10)));
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Searched work 9");
    fireEvent.click(screen.getByRole("button", { name: "Load more from OpenAlex" }));
    expect(
      await screen.findByText(
        "OpenAlex answered pages 2–3 with works already shown, so nothing was added. Load more asks for page 4.",
      ),
    ).toBeTruthy();
    expect(literature).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText("Searched work 9")).toHaveLength(1);
    // A page that adds something clears it.
    literature.mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10, 10)));
    fireEvent.click(screen.getByRole("button", { name: "Load more from OpenAlex" }));
    expect(await screen.findByText("Searched work 19")).toBeTruthy();
    expect(screen.queryByText(/already shown/)).toBeNull();
  });

  it("offers no next page for a provider whose search cannot be read past its first", async () => {
    providers.mockResolvedValue([
      { ...provider("openalex", "OpenAlex", OPENALEX_BROWSE), capabilities: {
        ...provider("openalex", "OpenAlex", OPENALEX_BROWSE).capabilities,
        paged_search: false,
      } },
    ]);
    literature.mockResolvedValue(answerOf("openalex", "OpenAlex", hits(10)));
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Searched work 9");
    expect(screen.queryByRole("button", { name: /Load more from/ })).toBeNull();
  });

  it("says why the next page failed and keeps what was read", async () => {
    literature
      .mockResolvedValueOnce(answerOf("openalex", "OpenAlex", hits(10)))
      .mockResolvedValueOnce({
        query: "python lists",
        providers: [
          { provider: "openalex", name: "OpenAlex", results: null, error: "rate limit reached" },
        ],
      });
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Searched work 9");
    fireEvent.click(screen.getByRole("button", { name: "Load more from OpenAlex" }));
    await expectPaneError("OpenAlex could not read the next page", /rate limit reached/);
    expect(screen.getByText("Searched work 0")).toBeTruthy();
    // The button is still there to try again.
    expect(screen.getByRole("button", { name: "Load more from OpenAlex" })).toBeTruthy();
  });

  /// The picker is one line saying what is searched; opened, it groups the
  /// sources by where their answers come from, and one or a whole group is a
  /// click away.
  it("says what is searched, and asks one source, a group or every one in a click", async () => {
    providers.mockResolvedValue([
      catalogue("libretexts", "LibreTexts", "textbook"),
      catalogue("devdocs", "DevDocs", "reference"),
      provider("openalex", "OpenAlex"),
      { ...provider("custom:blog", "A blog"), builtin: false },
    ]);
    render(<CataloguePane pane={pane()} />);
    const picker = await screen.findByRole("button", { name: "Sources: All sources" });
    fireEvent.click(picker);
    expect(
      screen.getAllByRole("group").map((group) => group.getAttribute("aria-label")),
    ).toEqual(["Search in", "Catalogues", "Research databases", "Your integrations"]);
    // Nothing is left out, so there is nothing to search all of.
    expect(screen.queryByRole("button", { name: "Search all sources" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Search only OpenAlex" }));
    expect(pane().search.getState().providers).toEqual(["openalex"]);
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sources: OpenAlex" }));

    fireEvent.click(screen.getByRole("button", { name: "Search all catalogues" }));
    expect(pane().search.getState().providers).toEqual(["libretexts", "devdocs", "openalex"]);
    expect(screen.getByRole("button", { name: "Sources: 3 of 4 sources" })).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "A blog" }));
    // Every source chosen is said as every source, so one added later joins.
    expect(pane().search.getState().providers).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "OpenAlex" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "DevDocs" }));
    expect(screen.getByRole("button", { name: "Sources: LibreTexts, A blog" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Search all sources" }));
    expect(pane().search.getState().providers).toBeNull();
    expect(screen.getByRole("button", { name: "Sources: All sources" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Sources: All sources" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("names the source picker for what it decides, apart from the Filters button", async () => {
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    expect(screen.getAllByRole("group", { name: "Search in" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy();
  });

  // ── Paper rows ───────────────────────────────────────────────────────────

  /// The line is clamped, so what comes first is what survives: a long author
  /// list must not push the citations and the access out of view.
  it("leads a paper's facts with year, citations and access, before its authors", async () => {
    literature.mockResolvedValue(
      answerOf("openalex", "OpenAlex", [
        { ...WORK, authors: "Ada Lovelace, Alan Turing, Grace Hopper" },
      ]),
    );
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    const facts = await screen.findByText(/^2021 · 12 citations · Open access · Ada Lovelace/);
    expect(facts).toBeTruthy();
  });

  /// A provider that reported no count has not reported zero.
  it("shows no citation count for a work whose provider reported none", async () => {
    literature.mockResolvedValue(
      answerOf("openalex", "OpenAlex", [{ ...WORK, citation_count: null }]),
    );
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Persistent Lists Revisited");
    expect(screen.queryByText(/citation/)).toBeNull();
  });

  // ── Filters ──────────────────────────────────────────────────────────────

  const works = (count: number, from = 0): LiteratureSearchResult[] =>
    Array.from({ length: count }, (_, i) => ({
      ...WORK,
      id: `W${from + i}`,
      title: `Browsed work ${from + i}`,
    }));
  const listing = (results: LiteratureSearchResult[]) => ({
    provider: "openalex",
    name: "OpenAlex",
    results,
    error: null,
  });

  const openFilters = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Filters" }));
    return screen.getByRole("group", { name: "Filters" });
  };
  const searchBox = () => screen.getByLabelText("Search catalogues and literature");

  /// What a provider can be filtered by is its manifest's declaration. A pane
  /// that offered filters for a provider that declares none would be asking a
  /// question the provider cannot answer.
  it("offers filters only when an enabled provider declares something to refine", async () => {
    providers.mockResolvedValue([provider("semantic_scholar", "Semantic Scholar")]);
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    expect(screen.queryByRole("button", { name: /^Filters/ })).toBeNull();
  });

  it("does not offer filters from a provider that is switched off", async () => {
    providers.mockResolvedValue([provider("openalex", "OpenAlex", OPENALEX_BROWSE, false)]);
    render(<CataloguePane pane={pane()} />);
    await waitFor(() => expect(providers).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /^Filters/ })).toBeNull();
  });

  it("puts the filters beside the search box, and says so before anything is asked", async () => {
    render(<CataloguePane pane={pane()} />);
    expect(await screen.findByRole("button", { name: "Filters" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "open Filters" }));
    expect(screen.getByRole("group", { name: "Filters" })).toBeTruthy();
  });

  it("applies each change as it is made, asking for exactly what was set", async () => {
    browse.mockResolvedValue(listing(works(3)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();

    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    expect(await screen.findByText("Browsed work 0")).toBeTruthy();
    expect(browse).toHaveBeenLastCalledWith("openalex", {
      // No keyword was typed.
      query: null,
      filters: { type: ["article"] },
      modes: {},
      sort: null,
      page: 1,
      limit: 10,
    });

    fireEvent.click(within(panel).getByLabelText("Open access only"));
    fireEvent.change(within(panel).getByLabelText("Sort"), {
      target: { value: "publication_date:desc" },
    });
    await waitFor(() =>
      expect(browse).toHaveBeenLastCalledWith("openalex", {
        query: null,
        filters: { type: ["article"], open_access: ["true"] },
        modes: {},
        sort: "publication_date:desc",
        page: 1,
        limit: 10,
      }),
    );
    // The listing sits under the provider's name, and nothing was asked of
    // the keyword search.
    expect(screen.getByLabelText("OpenAlex listing")).toBeTruthy();
    expect(literature).not.toHaveBeenCalled();
  });

  /// A range is typed a digit at a time. Asking the provider about "2", "20"
  /// and "202" on the way to 2024 would be three requests nobody wanted.
  it("applies a range when the field is left, once, and not per keystroke", async () => {
    browse.mockResolvedValue(listing(works(1)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    const min = within(panel).getByLabelText("Year from");
    fireEvent.focus(min);
    fireEvent.change(min, { target: { value: "2" } });
    fireEvent.change(min, { target: { value: "2020" } });
    expect(browse).not.toHaveBeenCalled();
    fireEvent.blur(min);
    await waitFor(() => expect(browse).toHaveBeenCalledTimes(1));
    expect(browse.mock.calls[0][1].filters).toEqual({ year_from: ["2020"] });
    // Leaving it again without a change asks nothing.
    fireEvent.focus(min);
    fireEvent.blur(min);
    expect(browse).toHaveBeenCalledTimes(1);
  });

  it("counts what is set on the button and shows it as removable chips when closed", async () => {
    browse.mockResolvedValue(listing(works(2)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "book" } });
    fireEvent.click(within(panel).getByLabelText("Open access only"));
    await screen.findByText("Browsed work 0");

    fireEvent.click(screen.getByRole("button", { name: "Filters, 2 set" }));
    expect(screen.queryByRole("group", { name: "Filters" })).toBeNull();
    const chips = screen.getByLabelText("Active filters");
    expect(within(chips).getByText("Type: Book")).toBeTruthy();

    // Removing a chip clears that filter and re-asks.
    fireEvent.click(within(chips).getByRole("button", { name: "Remove Type: Book" }));
    await waitFor(() =>
      expect(browse).toHaveBeenLastCalledWith(
        "openalex",
        expect.objectContaining({ filters: { open_access: ["true"] } }),
      ),
    );
  });

  it("goes back to keyword search when the last filter is cleared", async () => {
    browse.mockResolvedValue(listing(works(2)));
    render(<CataloguePane pane={pane()} />);
    fireEvent.change(searchBox(), { target: { value: "python lists" } });
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "book" } });
    await screen.findByText("Browsed work 0");
    expect(literature).not.toHaveBeenCalled();

    fireEvent.click(within(panel).getByRole("button", { name: "Reset OpenAlex filters" }));
    // OpenAlex was left out of the keyword search while it was a listing, so
    // it is asked now, and the listing is gone.
    await waitFor(() => expect(literature).toHaveBeenCalled());
    expect(literature.mock.calls[0][0]).toBe("python lists");
    expect(await screen.findByText("Persistent Lists Revisited")).toBeTruthy();
    expect(screen.queryByText("Browsed work 0")).toBeNull();
  });

  /// The keyword is combined with the filters when the provider's listing
  /// takes one, and the provider is then not searched a second time.
  it("combines the typed keyword with the filters on submit and lists the provider once", async () => {
    browse.mockResolvedValue(listing(works(1)));
    literature.mockResolvedValue({
      query: "persistent lists",
      providers: [
        { provider: "semantic_scholar", name: "Semantic Scholar", results: [], error: null },
      ],
    });
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "book" } });
    await screen.findByText("Browsed work 0");

    fireEvent.change(searchBox(), { target: { value: "persistent lists" } });
    submit("persistent lists");
    await waitFor(() =>
      expect(browse).toHaveBeenLastCalledWith(
        "openalex",
        expect.objectContaining({ query: "persistent lists", filters: { type: ["book"] } }),
      ),
    );
    // The other provider is still searched; the filtered one is left out of it.
    await waitFor(() => expect(literature).toHaveBeenCalled());
    expect(literature).toHaveBeenCalledWith("persistent lists", 10, ["semantic_scholar"]);
    expect(screen.getAllByLabelText("OpenAlex listing")).toHaveLength(1);
  });

  it("reads on: the next page extends the listing and the last short page ends it", async () => {
    browse
      .mockResolvedValueOnce(listing(works(10)))
      .mockResolvedValueOnce(listing(works(3, 10)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    expect(await screen.findByText("Browsed work 9")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Load more filtered OpenAlex" }));
    expect(await screen.findByText("Browsed work 12")).toBeTruthy();
    // The same request, one page on; and what was read stays.
    expect(browse.mock.calls[1][1]).toMatchObject({
      filters: { type: ["article"] },
      page: 2,
      limit: 10,
    });
    expect(screen.getByText("Browsed work 0")).toBeTruthy();
    // A short page is the last one.
    expect(screen.queryByRole("button", { name: "Load more filtered OpenAlex" })).toBeNull();
  });

  it("reads past a listing page that repeats what is shown", async () => {
    browse
      .mockResolvedValueOnce(listing(works(10)))
      .mockResolvedValueOnce(listing(works(10)))
      .mockResolvedValueOnce(listing(works(10, 10)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    await screen.findByText("Browsed work 9");
    fireEvent.click(screen.getByRole("button", { name: "Load more filtered OpenAlex" }));
    expect(await screen.findByText("Browsed work 19")).toBeTruthy();
    expect(browse.mock.calls[1][1]).toMatchObject({ page: 2 });
    expect(browse.mock.calls[2][1]).toMatchObject({ page: 3 });
    expect(screen.queryByText(/already shown/)).toBeNull();
  });

  it("says so when a listing repeats itself twice in a row", async () => {
    browse
      .mockResolvedValueOnce(listing(works(10)))
      .mockResolvedValueOnce(listing(works(10)))
      .mockResolvedValueOnce(listing(works(10)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    await screen.findByText("Browsed work 9");
    fireEvent.click(screen.getByRole("button", { name: "Load more filtered OpenAlex" }));
    expect(
      await screen.findByText(
        "OpenAlex answered pages 2–3 with works already shown, so nothing was added. Load more asks for page 4.",
      ),
    ).toBeTruthy();
    expect(browse).toHaveBeenCalledTimes(3);
  });

  it("reads an unpaged listing whole, offering no next page however many it returned", async () => {
    providers.mockResolvedValue([provider("openalex", "OpenAlex", { ...OPENALEX_BROWSE, paged: false })]);
    browse.mockResolvedValueOnce(listing(works(25)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    expect(await screen.findByText("Browsed work 24")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more filtered OpenAlex" })).toBeNull();
  });

  /// Waiting for something to be published is following a listing with
  /// nothing in it, so following needs no answer, let alone results.
  it("can follow a listing before it has answered", async () => {
    browse.mockReturnValue(new Promise(() => {}));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    expect(await screen.findByRole("button", { name: "Follow OpenAlex" })).toBeTruthy();
  });

  it("says what a provider refused, under its name, and keeps what was already read", async () => {
    browse
      .mockResolvedValueOnce(listing(works(10)))
      .mockResolvedValueOnce({
        provider: "openalex",
        name: "OpenAlex",
        results: null,
        error: "OpenAlex rate limit reached",
      });
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    await screen.findByText("Browsed work 0");
    fireEvent.click(screen.getByRole("button", { name: "Load more filtered OpenAlex" }));
    await expectPaneError("OpenAlex could not list works", /OpenAlex rate limit reached/);
    expect(screen.getByText("Browsed work 9")).toBeTruthy();
  });

  it("says what a request the manifest refused was", async () => {
    browse.mockRejectedValue(new Error("OpenAlex integration is disabled."));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    await expectPaneError("OpenAlex could not list works", /Error: OpenAlex integration is disabled/);
  });

  /// A provider that is off has no filters and no listing. Nothing about it is
  /// said, because nothing about it is shown.
  it("shows no filters for a provider the user has switched off, and asks it nothing", async () => {
    browse.mockResolvedValue(listing(works(2)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "article" } });
    await screen.findByText("Browsed work 0");
    expect(browse).toHaveBeenCalledTimes(1);

    fireEvent.click(await findSource("OpenAlex"));
    expect(screen.queryByRole("group", { name: "OpenAlex filters" })).toBeNull();
    expect(screen.queryByLabelText("OpenAlex listing")).toBeNull();
    expect(within(panel).getByText(/None of the sources selected above can be filtered/)).toBeTruthy();

    // Switching it back on asks for the listing again, with its filters kept.
    fireEvent.click(await findSource("OpenAlex"));
    await waitFor(() => expect(browse).toHaveBeenCalledTimes(2));
    expect(browse.mock.calls[1][1].filters).toEqual({ type: ["article"] });
  });

  /// A listing that is the provider's search cannot be asked without a
  /// keyword, and the panel says so rather than offering "with or without".
  it("says a listing needs a keyword when its provider declares so", async () => {
    providers.mockResolvedValue([
      provider("custom:scholar", "Scholar", {
        keyword: true,
        keyword_required: true,
        sort: {
          default: "relevance",
          keyword_default: null,
          options: [
            { value: "relevance", label: "Most relevant" },
            { value: "date", label: "Newest" },
          ],
        },
        filters: [],
      }),
    ]);
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    const scholar = within(panel).getByRole("group", { name: "Scholar filters" });
    expect(within(scholar).getByText(/to list Scholar works, with a keyword\s*\./)).toBeTruthy();
    expect(within(scholar).queryByText(/with or without a keyword/)).toBeNull();
  });

  /// Filters belong to the provider that declared them. Two providers that
  /// declare some each get a set, and each is filtered on its own.
  it("gives every filterable provider its own filters, applied independently", async () => {
    providers.mockResolvedValue([
      provider("semantic_scholar", "Semantic Scholar"),
      provider("openalex", "OpenAlex", OPENALEX_BROWSE),
      provider("custom:crossref", "Crossref", {
        keyword: false,
        keyword_required: false,
        sort: {
          default: "issued",
          keyword_default: null,
          options: [
            { value: "issued", label: "Issued" },
            { value: "cited", label: "Most cited" },
          ],
        },
        filters: [],
      }),
    ]);
    browse.mockImplementation(async (id: string) => ({
      provider: id,
      name: id === "openalex" ? "OpenAlex" : "Crossref",
      results: works(1).map((w) => ({ ...w, id: `${id}-1`, title: `${id} work` })),
      error: null,
    }));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    const openalex = within(panel).getByRole("group", { name: "OpenAlex filters" });
    const crossref = within(panel).getByRole("group", { name: "Crossref filters" });
    // A provider that declares nothing has no set.
    expect(within(panel).queryByRole("group", { name: "Semantic Scholar filters" })).toBeNull();

    fireEvent.change(within(openalex).getByLabelText("Type"), { target: { value: "book" } });
    await screen.findByText("openalex work");
    expect(browse).toHaveBeenCalledTimes(1);
    expect(browse).toHaveBeenLastCalledWith("openalex", expect.objectContaining({ filters: { type: ["book"] } }));
    // Crossref was not asked: nothing was set on it.
    expect(screen.queryByLabelText("Crossref listing")).toBeNull();

    fireEvent.change(within(crossref).getByLabelText("Sort"), { target: { value: "cited" } });
    await screen.findByText("custom:crossref work");
    expect(browse).toHaveBeenLastCalledWith(
      "custom:crossref",
      expect.objectContaining({ sort: "cited", filters: {} }),
    );
    // Both are listings now, in the registry's order, and each only once.
    expect(screen.getAllByLabelText(/listing$/).map((el) => el.getAttribute("aria-label"))).toEqual([
      "OpenAlex listing",
      "Crossref listing",
    ]);

    // Resetting one leaves the other.
    fireEvent.click(within(openalex).getByRole("button", { name: "Reset OpenAlex filters" }));
    await waitFor(() => expect(screen.queryByLabelText("OpenAlex listing")).toBeNull());
    expect(screen.getByLabelText("Crossref listing")).toBeTruthy();
  });

  it("tells a keyword-less listing that the keyword searches the other sources", async () => {
    providers.mockResolvedValue([
      provider("custom:crossref", "Crossref", {
        keyword: false,
        keyword_required: false,
        sort: {
          default: "issued",
          keyword_default: null,
          options: [{ value: "issued", label: "Issued" }],
        },
        filters: [],
      }),
    ]);
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(searchBox(), { target: { value: "ignored" } });
    expect(within(panel).getByText(/Crossref's listing does not take a keyword/)).toBeTruthy();
  });

  // ── Value sources: several values, suggestions, rows, totals ─────────────

  const suggest = api.literatureFilterSuggest as unknown as ReturnType<typeof vi.fn>;
  const rich = () =>
    providers.mockResolvedValue([provider("openalex", "OpenAlex", RICH_BROWSE)]);

  const longOptions = [
    { value: "action", label: "Action" },
    { value: "science-fiction", label: "Science Fiction" },
    ...Array.from({ length: 10 }, (_, i) => ({ value: `theme-${i}`, label: `Theme ${i}` })),
  ];

  it("searches long checklists locally and keeps selected values visible and removable", async () => {
    providers.mockResolvedValue([provider("openalex", "OpenAlex", {
      ...OPENALEX_BROWSE,
      filters: [control("categories", "Genres and themes", "options", {
        modes: ["all"], options: longOptions,
      })],
    })]);
    browse.mockResolvedValue(listing(works(1)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    const search = within(panel).getByRole("searchbox", { name: "Search Genres and themes" });
    const categories = within(panel).getByRole("group", { name: "Genres and themes" });
    fireEvent.change(search, { target: { value: "  ACTION  " } });
    expect(within(categories).getAllByRole("checkbox")).toHaveLength(1);
    expect(browse).not.toHaveBeenCalled();
    expect(literature).not.toHaveBeenCalled();
    fireEvent.click(within(categories).getByLabelText("Action"));
    await waitFor(() => expect(browse).toHaveBeenCalledTimes(1));
    fireEvent.change(search, { target: { value: "science-fiction" } });
    expect(within(categories).getByLabelText("Action")).toHaveProperty("checked", true);
    expect(within(categories).getByLabelText("Science Fiction")).toBeTruthy();
    expect(within(categories).queryByLabelText("Theme 0")).toBeNull();
    expect(browse).toHaveBeenCalledTimes(1);
    fireEvent.change(search, { target: { value: "no such genre" } });
    expect(within(panel).getByRole("status").textContent).toBe("No matches");
    expect(within(categories).getByLabelText("Action")).toHaveProperty("checked", true);
    fireEvent.click(within(categories).getByLabelText("Action"));
    expect(held().refinements.openalex.filters.categories).toBeUndefined();
    fireEvent.change(search, { target: { value: "" } });
    expect(within(categories).getAllByRole("checkbox")).toHaveLength(longOptions.length);
    expect(within(panel).queryByText("No matches")).toBeNull();
  });

  it("searches long dropdowns without changing the selected option", async () => {
    providers.mockResolvedValue([provider("openalex", "OpenAlex", {
      ...OPENALEX_BROWSE,
      filters: [control("categories", "Genres and themes", "options", { options: longOptions })],
    })]);
    browse.mockResolvedValue(listing(works(1)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    const select = within(panel).getByRole("combobox", { name: "Genres and themes" });
    const search = within(panel).getByRole("searchbox", { name: "Search Genres and themes" });
    fireEvent.change(select, { target: { value: "action" } });
    await waitFor(() => expect(browse).toHaveBeenCalledTimes(1));
    fireEvent.change(search, { target: { value: "fiction" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(select).toHaveProperty("value", "action");
    expect(within(select).getAllByRole("option")).toHaveLength(3);
    expect(within(select).getByRole("option", { name: "Science Fiction" })).toBeTruthy();
    expect(browse).toHaveBeenCalledTimes(1);
    fireEvent.change(search, { target: { value: "" } });
    expect(within(select).getAllByRole("option")).toHaveLength(longOptions.length + 1);
  });

  it("keeps short option lists free of an extra search field", async () => {
    rich();
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    expect(within(panel).queryByRole("searchbox")).toBeNull();
  });

  /// A filter that combines values is a checklist, and how they combine is
  /// the provider's declared modes, sent only when it is not the first.
  it("sets several values of one filter and says how they are combined", async () => {
    rich();
    browse.mockResolvedValue(listing(works(1)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    const language = within(panel).getByRole("group", { name: "Language" });
    fireEvent.click(within(language).getByLabelText("English"));
    fireEvent.click(within(language).getByLabelText("French"));
    await waitFor(() =>
      expect(browse).toHaveBeenLastCalledWith(
        "openalex",
        expect.objectContaining({ filters: { language: ["en", "fr"] }, modes: {} }),
      ),
    );

    fireEvent.change(within(panel).getByLabelText("Language matches"), {
      target: { value: "none" },
    });
    await waitFor(() =>
      expect(browse).toHaveBeenLastCalledWith(
        "openalex",
        expect.objectContaining({
          filters: { language: ["en", "fr"] },
          modes: { language: "none" },
        }),
      ),
    );
    // Closed, the chip says the values as a person would and how they combine.
    fireEvent.click(screen.getByRole("button", { name: "Filters, 1 set" }));
    expect(
      within(screen.getByLabelText("Active filters")).getByText(
        "Language (none of): English, French",
      ),
    ).toBeTruthy();
  });

  /// The provider is asked once typing pauses, not per keystroke, and a chosen
  /// suggestion is remembered by its name because the request carries its id.
  it("offers what the provider suggests and filters by the one chosen", async () => {
    rich();
    browse.mockResolvedValue(listing(works(1)));
    suggest.mockResolvedValue([
      { value: "https://openalex.org/A1", label: "Geoffrey Hinton", hint: "University of Toronto" },
      { value: "https://openalex.org/A2", label: "G. Hinton", hint: null },
    ]);
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    const box = within(panel).getByLabelText("Author");
    fireEvent.change(box, { target: { value: "h" } });
    fireEvent.change(box, { target: { value: "hin" } });
    fireEvent.change(box, { target: { value: "hinton" } });
    const choices = await within(panel).findByRole("list", { name: "Author suggestions" });
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest).toHaveBeenCalledWith("openalex", "author", "hinton");
    expect(within(choices).getByText("University of Toronto")).toBeTruthy();

    fireEvent.click(within(choices).getByText("Geoffrey Hinton"));
    await waitFor(() =>
      expect(browse).toHaveBeenLastCalledWith(
        "openalex",
        expect.objectContaining({ filters: { author: ["https://openalex.org/A1"] } }),
      ),
    );
    // The chosen value reads as its name, in the panel and on the chip.
    expect(
      within(panel).getByRole("button", { name: "Remove Geoffrey Hinton from Author" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Filters, 1 set" }));
    expect(
      within(screen.getByLabelText("Active filters")).getByText("Author: Geoffrey Hinton"),
    ).toBeTruthy();
  });

  it("says why suggestions could not be read", async () => {
    rich();
    suggest.mockRejectedValue(new Error("OpenAlex rate limit reached"));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.change(within(panel).getByLabelText("Author"), { target: { value: "hinton" } });
    expect(await within(panel).findByText(/OpenAlex rate limit reached/)).toBeTruthy();
  });

  /// "Works citing this one": the value is a row, not something typed. The
  /// row offers whatever the provider declared, and knows nothing more.
  it("sets a filter from a result row and lists by it", async () => {
    rich();
    literature.mockResolvedValue(answerOf("openalex", "OpenAlex", [WORK]));
    browse.mockResolvedValue(listing(works(2)));
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    fireEvent.click(
      await screen.findByRole("button", { name: "Works citing Persistent Lists Revisited" }),
    );
    await screen.findByText("Browsed work 0");
    expect(browse).toHaveBeenCalledWith(
      "openalex",
      expect.objectContaining({ query: "python lists", filters: { cites: ["W1"] } }),
    );
    // It has no control of its own; set, it shows as what it was set to.
    fireEvent.click(screen.getByRole("button", { name: "Filters, 1 set" }));
    const panel = screen.getByRole("group", { name: "Filters" });
    expect(
      within(panel).getByRole("button", {
        name: "Remove Persistent Lists Revisited from Works citing",
      }),
    ).toBeTruthy();
  });

  it("offers no row filters from a provider that declares none", async () => {
    literature.mockResolvedValue(answerOf("openalex", "OpenAlex", [WORK]));
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    await screen.findByText("Persistent Lists Revisited");
    expect(screen.queryByRole("button", { name: /^Works citing/ })).toBeNull();
  });

  /// Ten of twelve thousand is a different thing from ten in all.
  it("says how many works match in all when the provider says", async () => {
    browse.mockResolvedValue({ ...listing(works(10)), total: 12430 });
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    fireEvent.click(within(panel).getByLabelText("Open access only"));
    await screen.findByText("Browsed work 9");
    expect(screen.getByLabelText("OpenAlex listing").textContent).toContain("10 of 12,430");
  });

  /// Forty controls is not a panel: past a handful, only the filters in use
  /// are drawn and the rest are one menu away.
  it("shows the filters in use and offers the rest from a menu when there are many", async () => {
    const many: BrowseControls = {
      ...OPENALEX_BROWSE,
      filters: Array.from({ length: 12 }, (_, i) => control(`flag_${i}`, `Flag ${i}`, "toggle")),
    };
    providers.mockResolvedValue([provider("openalex", "OpenAlex", many)]);
    browse.mockResolvedValue(listing(works(1)));
    render(<CataloguePane pane={pane()} />);
    const panel = await openFilters();
    expect(within(panel).queryByLabelText("Flag 3")).toBeNull();

    fireEvent.change(within(panel).getByLabelText("Add a OpenAlex filter"), {
      target: { value: "flag_3" },
    });
    fireEvent.click(within(panel).getByLabelText("Flag 3"));
    await waitFor(() =>
      expect(browse).toHaveBeenLastCalledWith(
        "openalex",
        expect.objectContaining({ filters: { flag_3: ["true"] } }),
      ),
    );
    // Now in use, it is no longer on the menu.
    const menu = within(panel).getByLabelText("Add a OpenAlex filter") as HTMLSelectElement;
    expect(Array.from(menu.options).map((option) => option.value)).not.toContain("flag_3");
  });

  it("adds a paper through uploads and into the library", async () => {
    literatureAcquire.mockResolvedValue({
      folder: null,
      files: [{ path: "/uploads/lists.pdf", bytes: 10, already_present: false }],
    });
    render(<CataloguePane pane={pane()} />);
    submit("python lists");
    fireEvent.click(await screen.findByLabelText("Add Persistent Lists Revisited to library"));
    await waitFor(() => {
      expect(literatureAcquire).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ pdf_url: "https://example.invalid/lists.pdf" }),
      );
      expect(importFiles).toHaveBeenCalledWith(["/uploads/lists.pdf"], "/library", "move", undefined);
    });
    expect(await screen.findByText("Added")).toBeTruthy();
  });

  it("fetches a provider result only after selection, in one backend call", async () => {
    const providerWork: LiteratureSearchResult = {
      ...WORK,
      id: "A1",
      title: "Resolved Book",
      pdf_url: null,
      acquisition: "provider",
      language: "English",
      file_format: "epub",
      file_size: "2 MB",
    };
    literature.mockResolvedValue({
      query: "resolved book",
      providers: [{ provider: "anna", name: "Anna", results: [providerWork], error: null }],
    });
    literatureAcquire.mockResolvedValue({
      folder: null,
      files: [{ path: "/uploads/Resolved Book.epub", bytes: 10, already_present: false }],
    });

    render(<CataloguePane pane={pane()} />);
    submit("resolved book");
    // What a provider reported about the file is named in the row's one line
    // of facts, so the user knows what an Add would fetch before clicking it.
    expect(await screen.findByText(/English · epub · 2 MB/)).toBeTruthy();
    expect(literatureAcquire).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("Add Resolved Book to library"));
    await waitFor(() => {
      expect(literatureAcquire).toHaveBeenCalledWith("anna", providerWork);
      expect(importFiles).toHaveBeenCalledWith(
        ["/uploads/Resolved Book.epub"],
        "/library",
        "move",
        undefined,
      );
    });
    expect(literatureAcquire).toHaveBeenCalledTimes(1);
  });

  /// A provider whose manifest runs a downloader may get several files back,
  /// which arrive with the folder they keep in the library.
  it("imports every file a provider's program wrote into its folder", async () => {
    const providerWork: LiteratureSearchResult = {
      ...WORK,
      id: "M1",
      title: "Long Manga",
      pdf_url: null,
      acquisition: "provider",
    };
    literature.mockResolvedValue({
      query: "long manga",
      providers: [{ provider: "custom:mangadex", name: "MangaDex", results: [providerWork], error: null }],
    });
    literatureAcquire.mockResolvedValue({
      folder: "Long Manga",
      files: [
        { path: "/uploads/Long Manga/Vol. 1.pdf", bytes: 10, already_present: false },
        { path: "/uploads/Long Manga/Vol. 2.pdf", bytes: 10, already_present: false },
      ],
    });

    render(<CataloguePane pane={pane()} />);
    submit("long manga");
    fireEvent.click(await screen.findByLabelText("Add Long Manga to library"));
    await waitFor(() =>
      expect(importFiles).toHaveBeenCalledWith(
        ["/uploads/Long Manga/Vol. 1.pdf", "/uploads/Long Manga/Vol. 2.pdf"],
        "/library",
        "move",
        "Long Manga",
      ),
    );
  });

  /// Resolving and fetching is a request of its own, and a credentialed one
  /// is not fast. It used to run before anything was marked as adding, so the
  /// row sat completely inert — no spinner, no disabled button.
  it("reports the add before the backend has answered", async () => {
    const providerWork: LiteratureSearchResult = {
      ...WORK,
      id: "A1",
      title: "Resolved Book",
      pdf_url: null,
      acquisition: "provider",
    };
    literature.mockResolvedValue({
      query: "resolved book",
      providers: [{ provider: "anna", name: "Anna", results: [providerWork], error: null }],
    });
    let finish = (_: AcquiredFiles) => {};
    literatureAcquire.mockImplementation(() => new Promise((resolve) => (finish = resolve)));

    render(<CataloguePane pane={pane()} />);
    submit("resolved book");
    fireEvent.click(await screen.findByLabelText("Add Resolved Book to library"));
    expect(await screen.findByText("Finding a copy…")).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    expect(importFiles).not.toHaveBeenCalled();

    await act(async () => {
      finish({ folder: null, files: [{ path: "/uploads/r.pdf", bytes: 10, already_present: false }] });
    });
    await waitFor(() => expect(importFiles).toHaveBeenCalled());
    expect(await screen.findByText("Added")).toBeTruthy();
  });

  /// A resolver that refuses is the add failing, and used to reject into
  /// nothing at all: no message, and an unhandled rejection in the console.
  it("reports a resolver that refuses", async () => {
    const providerWork: LiteratureSearchResult = {
      ...WORK,
      id: "A1",
      title: "Resolved Book",
      pdf_url: null,
      acquisition: "provider",
    };
    literature.mockResolvedValue({
      query: "resolved book",
      providers: [{ provider: "anna", name: "Anna", results: [providerWork], error: null }],
    });
    literatureAcquire.mockRejectedValue(new Error("'mangadex-dl' is not allowed to run"));

    render(<CataloguePane pane={pane()} />);
    submit("resolved book");
    fireEvent.click(await screen.findByLabelText("Add Resolved Book to library"));
    expect(await screen.findByText(/is not allowed to run/)).toBeTruthy();
    expect(held().adding).toEqual({});
  });

  // ── Composing filters from a request in words ────────────────────────────

  const REQUEST = "open reviews on CRISPR by Jennifer Doudna since 2020, most cited first";
  const composeToggle = () =>
    screen.findByRole("button", { name: "Compose filters from what you type" });
  /** Composing is a choice held in the box: switched on, Enter composes. */
  const composeSubmit = async () => {
    fireEvent.click(await composeToggle());
    fireEvent.submit(searchBox());
  };
  const typeRequest = (text: string) =>
    fireEvent.change(searchBox(), { target: { value: text } });
  const composition = (
    overrides: Partial<{
      filters: Record<string, string[]>;
      labels: Record<string, Record<string, string>>;
      sort: string | null;
      notes: string[];
      error: string | null;
    }> = {},
    keyword: string | null = "crispr",
  ) => ({
    text: REQUEST,
    keyword,
    providers: [
      {
        provider: "openalex",
        name: "OpenAlex",
        filters: { type: ["article"], open_access: ["true"], year_from: ["2020"] },
        labels: {},
        sort: "publication_date:desc",
        notes: [],
        error: null,
        ...overrides,
      },
    ],
  });

  /// Every model-dependent control is absent, not greyed out, where the model
  /// is not ready — and this one also where no provider has filters to set.
  it("offers composing only where there is a model and something to filter", async () => {
    const { unmount } = render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: "Filters" });
    expect(screen.queryByRole("button", { name: /Compose filters/ })).toBeNull();
    unmount();

    useGenerationStore.setState({ ready: true });
    providers.mockResolvedValue([provider("semantic_scholar", "Semantic Scholar")]);
    render(<CataloguePane pane={pane()} />);
    await screen.findByRole("button", { name: /^Sources:/ });
    expect(screen.queryByRole("button", { name: /Compose filters/ })).toBeNull();
  });

  /// What is composed is set exactly as a hand-set filter is: the same chips,
  /// removable the same way, asked of the provider through the same listing.
  /// The subject of the sentence becomes what every source is searched for.
  it("sets the filters a sentence describes and searches for its subject", async () => {
    useGenerationStore.setState({ ready: true });
    composeCall.mockResolvedValue(composition());
    browse.mockResolvedValue(listing(works(3)));
    literature.mockResolvedValue(answerOf("semantic_scholar", "Semantic Scholar", []));
    render(<CataloguePane pane={pane()} />);
    typeRequest(REQUEST);
    await composeSubmit();

    await screen.findByText(`Filters composed from “${REQUEST}”.`);
    // Composed for the provider that declares filters, and no other.
    expect(composeCall).toHaveBeenCalledWith(expect.any(String), REQUEST, ["openalex"]);
    await waitFor(() =>
      expect(browse).toHaveBeenCalledWith(
        "openalex",
        expect.objectContaining({
          query: "crispr",
          filters: { type: ["article"], open_access: ["true"], year_from: ["2020"] },
          sort: "publication_date:desc",
        }),
      ),
    );
    // The provider with no filters is searched for the subject, not the sentence.
    expect(literature).toHaveBeenCalledWith("crispr", 10, ["semantic_scholar"]);
    // The box still says what was written.
    expect(searchBox()).toHaveProperty("value", REQUEST);
    // And the filters are the ordinary chips, each removable.
    const active = within(screen.getByLabelText("Active filters"));
    expect(active.getByRole("button", { name: "Remove Type: Article" })).toBeTruthy();
    expect(active.getByRole("button", { name: "Remove Open access only" })).toBeTruthy();
    expect(active.getByRole("button", { name: "Remove Year from: 2020" })).toBeTruthy();
    expect(active.getByRole("button", { name: "Remove Sort: Newest first" })).toBeTruthy();
    // A filter changed by hand afterwards rides beside the subject, not the sentence.
    fireEvent.click(active.getByRole("button", { name: "Remove Type: Article" }));
    await waitFor(() =>
      expect(browse).toHaveBeenLastCalledWith(
        "openalex",
        expect.objectContaining({
          query: "crispr",
          filters: { open_access: ["true"], year_from: ["2020"] },
        }),
      ),
    );
  });

  /// The choice is a toggle, not an action: off, Enter searches for the words.
  it("searches for the words while composing is switched off", async () => {
    useGenerationStore.setState({ ready: true });
    render(<CataloguePane pane={pane()} />);
    const toggle = await composeToggle();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    typeRequest(REQUEST);
    fireEvent.submit(searchBox());
    await waitFor(() => expect(literature).toHaveBeenCalled());
    expect(composeCall).not.toHaveBeenCalled();
  });

  /// A request with no subject is a listing by filters alone, which is what
  /// browsing is: nothing is searched by keyword.
  it("lists by filters alone when the sentence names no subject", async () => {
    useGenerationStore.setState({ ready: true });
    composeCall.mockResolvedValue(composition({}, null));
    browse.mockResolvedValue(listing(works(3)));
    render(<CataloguePane pane={pane()} />);
    typeRequest("open reviews since 2020");
    await composeSubmit();
    await waitFor(() =>
      expect(browse).toHaveBeenCalledWith("openalex", expect.objectContaining({ query: null })),
    );
    expect(literature).not.toHaveBeenCalled();
    expect(searchBox()).toHaveProperty("value", "open reviews since 2020");
  });

  /// A name the provider did not know is a filter silently missing unless
  /// something says so; and a value it did know is called what it calls it.
  it("says what was asked for and could not be set, and names what was", async () => {
    useGenerationStore.setState({ ready: true });
    providers.mockResolvedValue([provider("openalex", "OpenAlex", RICH_BROWSE)]);
    composeCall.mockResolvedValue(
      composition({
        filters: { author: ["A5001"] },
        labels: { author: { A5001: "Jennifer A. Doudna" } },
        sort: null,
        notes: ["OpenAlex knows no Author called “Nobody Atall”, so it was left out"],
      }),
    );
    browse.mockResolvedValue(listing(works(1)));
    render(<CataloguePane pane={pane()} />);
    typeRequest(REQUEST);
    await composeSubmit();
    expect(await screen.findByText(/knows no Author called “Nobody Atall”/)).toBeTruthy();
    expect(
      within(screen.getByLabelText("Active filters")).getByRole("button", {
        name: "Remove Author: Jennifer A. Doudna",
      }),
    ).toBeTruthy();
  });

  /// A provider that could not be composed for is reported, and with nothing
  /// composed for anyone there is no search to run: the sentence is not
  /// quietly searched for as words.
  it("reports a provider it could not compose for and searches for nothing", async () => {
    useGenerationStore.setState({ ready: true });
    composeCall.mockResolvedValue(
      composition({ filters: {}, sort: null, notes: ["No option for review"], error: "nothing in the request could be turned into a search" }, null),
    );
    render(<CataloguePane pane={pane()} />);
    typeRequest("hello there");
    await composeSubmit();
    await expectPaneError("OpenAlex could not apply the request", /nothing in the request/);
    expect(browse).not.toHaveBeenCalled();
    expect(literature).not.toHaveBeenCalled();
    // What was typed is still there to be searched for, if that was meant.
    expect(searchBox()).toHaveProperty("value", "hello there");
    expect(screen.getByText("No option for review")).toBeTruthy();
  });

  it("says why nothing could be composed and leaves the filters as they were", async () => {
    useGenerationStore.setState({ ready: true });
    setCatalogue({
      refinements: { openalex: { filters: { type: ["book"] }, modes: {}, labels: {}, sort: null } },
    });
    composeCall.mockRejectedValue(new Error("Generation is not available"));
    render(<CataloguePane pane={pane()} />);
    typeRequest(REQUEST);
    await composeSubmit();
    await expectPaneError("The filters could not be composed", /Error: Generation is not available/);
    expect(held().refinements.openalex.filters).toEqual({ type: ["book"] });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/could not be composed/)).toBeNull();
  });

  /// While it works, the button is what stops it: the backend is told, and an
  /// answer that arrives anyway sets nothing.
  it("stops a composition in flight and ignores its answer", async () => {
    useGenerationStore.setState({ ready: true });
    let answer: (value: unknown) => void = () => {};
    composeCall.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    render(<CataloguePane pane={pane()} />);
    typeRequest(REQUEST);
    await composeSubmit();
    expect(await screen.findByText("Composing filters…")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Stop composing filters" }));
    expect(composeCancel).toHaveBeenCalledWith(composeCall.mock.calls[0][0]);
    expect(screen.queryByText("Composing filters…")).toBeNull();

    await act(async () => {
      answer(composition());
    });
    expect(held().refinements).toEqual({});
    expect(browse).not.toHaveBeenCalled();
    expect(searchBox()).toHaveProperty("value", REQUEST);
  });

  /// Composing follows the chosen sources, as a search does: a provider that is
  /// deselected is not composed for.
  it("composes only for the providers that are selected", async () => {
    useGenerationStore.setState({ ready: true });
    setCatalogue({ providers: ["semantic_scholar"] });
    render(<CataloguePane pane={pane()} />);
    typeRequest(REQUEST);
    await composeSubmit();
    expect(await screen.findByText(/None of the selected sources can be filtered/)).toBeTruthy();
    expect(composeCall).not.toHaveBeenCalled();
  });

  it("says why nothing can be added to a read-only workspace", async () => {
    useWorkspaceStore.setState({
      workspaces: [{ id: "w", name: "W", roots: [], active_root: null, read_only: true }],
      activeWorkspaceId: "w",
    } as never);
    render(<CataloguePane pane={pane()} />);
    expect(screen.getByText(/read-only/i)).toBeTruthy();
  });

  // ── Several panes ────────────────────────────────────────────────────────

  /// Two panes are two questions. One pane asking something new must not make
  /// the other drop the answer it is still waiting for.
  it("keeps each pane's question and answer its own", async () => {
    let finishFirst!: (value: Awaited<ReturnType<typeof api.literatureSearch>>) => void;
    literature.mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }));
    literature.mockResolvedValueOnce({
      query: "graph theory",
      providers: [{ provider: "openalex", name: "OpenAlex", results: [], error: null }],
    });
    const first = pane();
    useCatalogueStore.getState().newPane();
    const second = pane();
    expect(second.id).not.toBe(first.id);

    const asking = first.search.getState().search("python lists");
    await second.search.getState().search("graph theory");
    await act(async () => { finishFirst(answerOf("openalex", "OpenAlex", [WORK])); });
    await asking;

    expect(first.search.getState().query).toBe("python lists");
    expect(first.search.getState().literature?.providers[0].results).toEqual([WORK]);
    expect(second.search.getState().query).toBe("graph theory");
    expect(second.search.getState().literature?.providers[0].results).toEqual([]);
  });

  /// A new pane starts on the sources last chosen, which is also what is
  /// stored; changing them there leaves the pane already open alone.
  it("opens a new pane on the sources last chosen", async () => {
    render(<CataloguePane pane={pane()} />);
    fireEvent.click(await findSource("Semantic Scholar"));
    const first = pane();
    expect(first.search.getState().providers).toEqual(["openalex"]);

    useCatalogueStore.getState().newPane();

    expect(pane().search.getState().providers).toEqual(["openalex"]);
    pane().search.getState().chooseProviders([]);
    expect(first.search.getState().providers).toEqual(["openalex"]);
  });

  /// A search started outside the panes — the offer under a failed library
  /// search — goes to the pane last used, not to every pane.
  it("searches in the pane last used", async () => {
    const first = pane();
    useCatalogueStore.getState().newPane();
    useCatalogueStore.getState().focusPane(first.id);

    await useCatalogueStore.getState().searchInPane("python lists");

    const [a, b] = useCatalogueStore.getState().panes;
    expect(a.search.getState().query).toBe("python lists");
    expect(b.search.getState().query).toBe("");
  });

  /// Closing one of several stops what it had in flight, the composition in
  /// the backend too. The last one is only hidden, with what it holds.
  it("stops a closed pane's work, and only hides the last one", async () => {
    useGenerationStore.setState({ ready: true });
    providers.mockResolvedValue([provider("openalex", "OpenAlex", OPENALEX_BROWSE)]);
    await useCatalogueStore.getState().loadProviders();
    const first = pane();
    useCatalogueStore.getState().newPane();
    const second = pane();
    composeCall.mockReturnValue(new Promise(() => {}));
    void second.search.getState().compose("introductory books about graphs");
    expect(second.search.getState().composing).toBe(true);

    useCatalogueStore.getState().closePane(second.id);

    expect(composeCancel).toHaveBeenCalledTimes(1);
    expect(useCatalogueStore.getState().panes.map((entry) => entry.id)).toEqual([first.id]);
    expect(useCatalogueStore.getState().focusedPane).toBe(first.id);

    first.search.getState().setQuery("kept");
    useCatalogueStore.getState().closePane(first.id);
    expect(useCatalogueStore.getState().panesVisible).toBe(false);
    expect(useCatalogueStore.getState().panes).toHaveLength(1);
    expect(first.search.getState().query).toBe("kept");
  });
});

/** An error as `PaneError` shows it: the headline, and the reason beneath it in the same alert. */
async function expectPaneError(title: string, detail: RegExp) {
  const headline = await screen.findByText(title);
  expect(headline.closest('[role="alert"]')?.textContent).toMatch(detail);
}

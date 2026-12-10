import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import CustomIntegrations, { chatCreateMessage } from "./CustomIntegrations";
import type IntegrationMaker from "./IntegrationMaker";
import type {
  CustomIntegrationConfig,
  ProbeReport,
  ReadManifest,
  Settings,
} from "../lib/types";

// The maker is a browser of its own, tested apart: here it says what it was
// opened on and saves what it is told to.
vi.mock("./IntegrationMaker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./IntegrationMaker")>()),
  default: ({ editing, onSave }: ComponentProps<typeof IntegrationMaker>) => (
    <div role="dialog" aria-label="maker">
      {editing ? `Editing ${editing.id}: ${editing.draft.items}` : "New"}
      <button type="button" onClick={() => void onSave({ id: editing?.id ?? "site", manifest: "remade", draft: editing!.draft })}>
        Maker save
      </button>
    </div>
  ),
}));

/** Opens a row's "⋯" menu: the actions a row does not show. */
function openRowMenu(row: HTMLElement) {
  fireEvent.click(row);
  return screen.getByRole("menu");
}

function settings(custom: CustomIntegrationConfig[] = []): Settings {
  return {
    favorites: [],
    recent_dirs: [],
    last_directory: null,
    respect_gitignore: true,
    max_file_size: 1024,
    theme: "System",
    search_prefer_semantic: false,
    semantic: {
      enabled: false,
      selected: { engine: "Fastembed", model: "AllMiniLML6V2", dimension: 384 },
      engine_devices: {},
      index_path: null,
      custom_models: [],
      chunk_size: 600,
      chunk_overlap: 128,
      worker_timeout_secs: 300,
      embed_batch_size: 16,
    },
    integrations: {
      zotero: {
        enabled: false,
        base_url: "http://127.0.0.1:23119",
        citation_style: "chicago-note-bibliography",
      },
      builtin: {},
      custom,
    },
    supported_extensions: ["pdf"],
    max_results: 50,
    bookmarks_dock: "Right",
  } as Settings;
}

const CLEAN_PROBE: ProbeReport = {
  id: "custom:crossref",
  capability: "search",
  request_url: "https://api.crossref.org/works?rows=3",
  raw_response: '{"message":{"items":[]}}',
  results: [
    {
      id: "10.1/example",
      doi: "10.1/example",
      title: "A paper",
      year: 2021,
      publication_date: null,
      venue: null,
      citation_count: 4,
      is_open_access: false,
      pdf_url: null,
      landing_page_url: null,
      image_url: null,
      open_access_status: null,
      license: null,
    },
  ],
  issues: [],
  ok: true,
  error: null,
};

function apiWith(overrides: Record<string, unknown> = {}) {
  return {
    customIntegrationAuthoringPrompt: vi.fn().mockResolvedValue("AUTHORING PROMPT"),
    customIntegrationSummary: vi.fn().mockResolvedValue({
      id: "crossref",
      name: "Crossref",
      origins: ["https://api.crossref.org"],
      capabilities: ["search", "health"],
      required_secrets: [],
      optional_secrets: [],
      secrets: [],
      problems: [],
    }),
    customIntegrationProbe: vi.fn().mockResolvedValue(CLEAN_PROBE),
    literatureProviderStatus: vi.fn(),
    writeClipboard: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as never;
}

describe("CustomIntegrations", () => {
  it("copies the core-owned manifest generation prompt", async () => {
    const customIntegrationAuthoringPrompt = vi
      .fn()
      .mockResolvedValue("GENERATE A MANIFEST");
    const writeClipboard = vi.fn().mockResolvedValue(undefined);
    const api = apiWith({ customIntegrationAuthoringPrompt, writeClipboard });

    render(
      <CustomIntegrations api={api} settings={settings()} onUpdate={vi.fn()} />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Copy manifest generation prompt",
      }),
    );

    await waitFor(() => {
      expect(customIntegrationAuthoringPrompt).toHaveBeenCalledOnce();
      expect(writeClipboard).toHaveBeenCalledWith("GENERATE A MANIFEST");
    });
    expect(
      screen.getByRole("button", {
        name: "Manifest generation prompt copied",
      }),
    ).toHaveTextContent("Prompt copied");
  });

  it("shows prompt-copy failures", async () => {
    const api = apiWith({
      customIntegrationAuthoringPrompt: vi
        .fn()
        .mockRejectedValue(new Error("prompt unavailable")),
    });

    render(
      <CustomIntegrations api={api} settings={settings()} onUpdate={vi.fn()} />,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Copy manifest generation prompt",
      }),
    );

    expect(
      await screen.findByText(/Could not copy to clipboard: prompt unavailable/),
    ).toBeInTheDocument();
  });

  it("starts with the complete HTML and download-resolution vocabulary", () => {
    render(
      <CustomIntegrations
        api={apiWith()}
        settings={settings()}
        onUpdate={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    const manifest = (screen.getByLabelText("Manifest") as HTMLTextAreaElement).value;
    expect(manifest).toContain('response_format = "html"');
    expect(manifest).toContain('attribute = "href"');
    expect(manifest).toContain("capture =");
    // Version 2: headers and parameters are maps, and what used to be a
    // coercion is a function in the expression.
    expect(manifest).toContain("manifest_version = 2");
    expect(manifest).toContain("[http.headers]");
    expect(manifest).toContain('all = true, then = "join(\', \', @)"');
    expect(manifest).toContain('then = "absolute_url(@)"');
    expect(manifest).toContain("[capabilities.resolve_download]");
    expect(manifest).toContain("steps = [");
    expect(manifest).toContain('base_url = "https://downloads.library.example"');
    // One header per map and one line per entry: no header per list item, and
    // none deeper than `[capabilities.search.fields]`. The starter is what a
    // user copies, so a header per entry here is one in every manifest after.
    const headers = manifest
      .split("\n")
      .map((line) => /^(\[{1,2})([A-Za-z0-9_.-]+)\]/.exec(line))
      .filter((match): match is RegExpExecArray => match !== null);
    expect(headers.filter((match) => match[1] === "[[")).toEqual([]);
    expect(headers.filter((match) => match[2].split(".").length > 3)).toEqual([]);
    expect(manifest).toContain('key = { secret = "member_key" }');
    expect(manifest).toContain('input = "query"');
    expect(manifest).not.toContain("[[http.params]]");
    expect(manifest).not.toContain("coerce");
  });

  it("says what a manifest takes from the provider it extends, and asks for none of that provider's secrets", async () => {
    const api = apiWith({
      customIntegrationSummary: vi.fn().mockResolvedValue({
        id: "openalex-extended",
        name: "OpenAlex (extended)",
        origins: ["https://api.openalex.org", "https://files.example"],
        capabilities: ["search", "browse", "resolve_download"],
        required_secrets: ["files_key"],
        optional_secrets: [],
        secrets: [{ name: "files_key", label: "files_key", kind: "password", optional: false }],
        extends: { provider: "openalex", name: "OpenAlex", capabilities: ["search", "browse"] },
        result_fields: ["doi", "id", "title"],
        problems: [],
      }),
    });
    render(<CustomIntegrations api={api} settings={settings()} onUpdate={vi.fn()} />);

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));

    expect(
      await screen.findByText(/OpenAlex \(openalex\), taking search, browse\./),
    ).toBeInTheDocument();
    expect(screen.getByText("doi, id, title")).toBeInTheDocument();
    expect(screen.getByLabelText("Secret files_key")).toBeInTheDocument();
    expect(screen.queryByLabelText("Secret email")).not.toBeInTheDocument();
  });

  it("extends a provider the user wrote from its row, under an id not already taken", async () => {
    const crossref: CustomIntegrationConfig = {
      id: "crossref",
      enabled: true,
      manifest: "manifest_version = 2",
      secrets: {},
    };
    const taken: CustomIntegrationConfig = { ...crossref, id: "crossref-extended" };
    const listed = (id: string, extendable: string[]) => ({
      provider: `custom:${id}`,
      name: "Crossref",
      enabled: true,
      builtin: false,
      base_url: "https://api.crossref.org",
      default_base_url: null,
      capabilities: {
        paged_search: false,
        browse: null,
        lookup: false,
        references: false,
        resolve_download: true,
        mirrored: false,
      },
      secrets: [],
      mirror: null,
      extendable,
    });
    render(
      <CustomIntegrations
        api={apiWith()}
        settings={settings([crossref, taken])}
        onUpdate={vi.fn()}
        providers={[
          listed("crossref", ["search", "resolve_download"]),
          // One that itself extends has nothing to take, and offers nothing.
          listed("crossref-extended", []),
        ]}
      />,
    );

    await waitFor(() => expect(screen.getAllByRole("button", { name: /^More for/ })).toHaveLength(2));
    const [first, second] = screen.getAllByRole("button", { name: /^More for/ });
    // One that itself extends has nothing to take, and offers nothing.
    expect(within(openRowMenu(second)).queryByRole("menuitem", { name: "Extend" })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(within(openRowMenu(first)).getByRole("menuitem", { name: "Extend" }));

    const manifest = (screen.getByLabelText("Manifest") as HTMLTextAreaElement).value;
    expect(manifest).toContain('id = "crossref-extended-2"');
    expect(manifest).toContain(
      'extends = { provider = "custom:crossref", capabilities = ["search", "resolve_download"] }',
    );
    // It already resolves downloads, so no download step is suggested.
    expect(manifest).not.toContain("capabilities.resolve_download");
  });

  it("names every origin a manifest will contact before anything is saved", async () => {
    const onUpdate = vi.fn();
    const api = apiWith({
      customIntegrationSummary: vi.fn().mockResolvedValue({
        id: "crossref",
        name: "Crossref",
        origins: [
          "https://libgen.li",
          "https://annas-archive.example",
        ],
        capabilities: ["search", "resolve_download"],
        required_secrets: [],
        optional_secrets: [],
        secrets: [],
        problems: [],
      }),
    });
    render(
      <CustomIntegrations
        api={api}
        settings={settings()}
        onUpdate={onUpdate}
      />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));

    await waitFor(() => {
      expect(
        screen.getByText(
          "https://libgen.li, https://annas-archive.example",
        ),
      ).toBeInTheDocument();
    });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("names a program a manifest runs, and allows it only when the user says so", async () => {
    const summary = (allowed: boolean) => ({
      id: "mangadex",
      name: "MangaDex",
      origins: ["https://api.mangadex.org"],
      programs: [{ program: "mangadex-dl", allowed }],
      programs_editable: true,
      capabilities: ["search", "resolve_download"],
      required_secrets: [],
      optional_secrets: [],
      secrets: [],
      problems: [],
    });
    const customIntegrationSummary = vi
      .fn()
      .mockResolvedValueOnce(summary(false))
      .mockResolvedValueOnce(summary(true));
    const onUpdate = vi.fn();
    render(
      <CustomIntegrations
        api={apiWith({ customIntegrationSummary })}
        settings={settings()}
        onUpdate={onUpdate}
      />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    const allow = (await screen.findByLabelText("Allow running mangadex-dl")) as HTMLInputElement;
    expect(screen.getByText("mangadex-dl")).toBeInTheDocument();
    // Reading the manifest allowed nothing.
    expect(allow.checked).toBe(false);
    expect(onUpdate).not.toHaveBeenCalled();

    fireEvent.click(allow);
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith({
        integrations: expect.objectContaining({ allowed_programs: ["mangadex-dl"] }),
      }),
    );
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Allow running mangadex-dl") as HTMLInputElement).checked,
      ).toBe(true),
    );
  });

  it("says a server's programs are its operator's to allow", async () => {
    render(
      <CustomIntegrations
        api={apiWith({
          customIntegrationSummary: vi.fn().mockResolvedValue({
            id: "mangadex",
            name: "MangaDex",
            origins: ["https://api.mangadex.org"],
            programs: [{ program: "mangadex-dl", allowed: false }],
            programs_editable: false,
            capabilities: ["search", "resolve_download"],
            required_secrets: [],
            optional_secrets: [],
            secrets: [],
            problems: [],
          }),
        })}
        settings={settings()}
        onUpdate={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    expect(await screen.findByText(/Its operator allows programs with WILKES_ALLOWED_PROGRAMS/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Allow running mangadex-dl")).toBeNull();
  });

  it("probes with the editable example query and invalidates an old verdict", async () => {
    const customIntegrationProbe = vi.fn().mockResolvedValue(CLEAN_PROBE);
    const api = apiWith({ customIntegrationProbe });
    render(
      <CustomIntegrations api={api} settings={settings()} onUpdate={vi.fn()} />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    const query = await screen.findByLabelText("Example query");
    expect(query).toHaveValue("graph neural networks");

    fireEvent.change(query, { target: { value: "protein folding" } });
    fireEvent.click(screen.getByText("Probe"));

    await waitFor(() => {
      expect(customIntegrationProbe).toHaveBeenCalledWith(
        expect.stringContaining('id = "example-library"'),
        {},
        "protein folding",
      );
      expect(screen.getByText(/Mapped 1 record with nothing left over/)).toBeInTheDocument();
    });

    // Editing the query drops the verdict it belonged to: the report on
    // screen must never describe a question other than the one in the box.
    fireEvent.change(query, { target: { value: "different terms" } });
    expect(
      screen.queryByText(/Mapped 1 record with nothing left over/),
    ).not.toBeInTheDocument();
  });

  /// The probe is evidence, not a gate. A service that is down, rate-limiting
  /// or holding nothing for the example query says nothing about whether the
  /// manifest is worth keeping — and refusing to save until it answered made
  /// the user's work hostage to someone else's uptime.
  it("saves a manifest that has not probed clean, and says what is known", async () => {
    const api = apiWith({
      customIntegrationProbe: vi.fn().mockResolvedValue({
        ...CLEAN_PROBE,
        ok: false,
        issues: [
          {
            record: 0,
            field: "citation_count",
            selector: "is-referenced-by-count",
            problem: "expected an integer, found a string",
          },
        ],
      }),
    });
    const onUpdate = vi.fn();
    render(
      <CustomIntegrations api={api} settings={settings()} onUpdate={onUpdate} />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    await waitFor(() =>
      expect(screen.getByText("Probe")).toBeInTheDocument(),
    );

    // Before any probe: available, and the row says a probe is worth running.
    expect(screen.getByText("Save and enable")).not.toBeDisabled();
    expect(screen.getByText(/Not tested/)).toBeInTheDocument();

    fireEvent.click(screen.getByText("Probe"));
    await waitFor(() => {
      expect(
        screen.getByText(/citation_count.*expected an integer/),
      ).toBeInTheDocument();
    });
    // After a probe that found unmapped values: still available, and what the
    // probe found is said rather than enforced.
    expect(screen.getByText("Save and enable")).not.toBeDisabled();
    expect(screen.getByText(/Test found issues/)).toBeInTheDocument();

    fireEvent.click(screen.getByText("Save and enable"));
    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith({
        integrations: expect.objectContaining({
          custom: [
            expect.objectContaining({ id: "crossref", enabled: true }),
          ],
        }),
      });
    });
  });

  describe("renaming", () => {
    const CONFIGURED: CustomIntegrationConfig[] = [
      { id: "crossref", enabled: true, manifest: 'id = "crossref"', secrets: {} },
    ];

    /// The id is what a stored provider filter and every log line name, so it
    /// stays on screen whatever the row is called.
    it("shows the manifest's name, and the id beside it", async () => {
      render(
        <CustomIntegrations
          api={apiWith()}
          settings={settings(CONFIGURED)}
          onUpdate={vi.fn()}
        />,
      );
      expect(await screen.findByText("Crossref")).toBeInTheDocument();
      expect(screen.getByText("custom:crossref")).toBeInTheDocument();
    });

    /// A name is a label on this installation's copy. Renaming must not mean
    /// editing the manifest, and so must not mean reading or probing it again.
    it("saves a new name without reading or probing the manifest", async () => {
      const onUpdate = vi.fn();
      const api = apiWith();
      render(
        <CustomIntegrations
          api={api}
          settings={settings(CONFIGURED)}
          onUpdate={onUpdate}
        />,
      );
      await screen.findByText("Crossref");

      fireEvent.click(
        within(openRowMenu(screen.getByRole("button", { name: /^More for/ }))).getByRole("menuitem", {
          name: "Rename",
        }),
      );
      fireEvent.change(screen.getByLabelText("Name for crossref"), {
        target: { value: "  Work DOIs  " },
      });
      fireEvent.click(screen.getByText("Save name"));

      await waitFor(() => {
        expect(onUpdate).toHaveBeenCalledWith({
          integrations: expect.objectContaining({
            custom: [
              expect.objectContaining({
                id: "crossref",
                name: "Work DOIs",
                manifest: 'id = "crossref"',
              }),
            ],
          }),
        });
      });
      expect(api.customIntegrationProbe).not.toHaveBeenCalled();
    });

    /// Clearing the box is no override, not a nameless provider.
    it("clears the override back to the manifest's own name", async () => {
      const onUpdate = vi.fn();
      render(
        <CustomIntegrations
          api={apiWith()}
          settings={settings([{ ...CONFIGURED[0], name: "Work DOIs" }])}
          onUpdate={onUpdate}
        />,
      );
      expect(await screen.findByText("Work DOIs")).toBeInTheDocument();

      fireEvent.click(
        within(openRowMenu(screen.getByRole("button", { name: /^More for/ }))).getByRole("menuitem", {
          name: "Rename",
        }),
      );
      fireEvent.change(screen.getByLabelText("Name for crossref"), {
        target: { value: "   " },
      });
      fireEvent.click(screen.getByText("Save name"));

      await waitFor(() => {
        expect(onUpdate).toHaveBeenCalledWith({
          integrations: expect.objectContaining({
            custom: [expect.objectContaining({ name: undefined })],
          }),
        });
      });
    });

    /// Editing a manifest is a different act from naming one, and must not
    /// quietly undo the other.
    it("keeps a name across a manifest edit", async () => {
      const onUpdate = vi.fn();
      render(
        <CustomIntegrations
          api={apiWith()}
          settings={settings([{ ...CONFIGURED[0], name: "Work DOIs" }])}
          onUpdate={onUpdate}
        />,
      );
      await screen.findByText("Work DOIs");

      fireEvent.click(screen.getByText("Edit"));
      fireEvent.click(screen.getByText("Read manifest"));
      await screen.findByLabelText("Example query");
      fireEvent.click(screen.getByText("Save and enable"));

      await waitFor(() => {
        expect(onUpdate).toHaveBeenCalledWith({
          integrations: expect.objectContaining({
            custom: [expect.objectContaining({ name: "Work DOIs" })],
          }),
        });
      });
    });
  });

  it("labels the full request error and the redacted request URL separately", async () => {
    const api = apiWith({
      customIntegrationProbe: vi.fn().mockResolvedValue({
        ...CLEAN_PROBE,
        request_url:
          "https://annas-archive.gl/search?q=graph%20neural%20networks&key=***",
        raw_response: "",
        results: [],
        ok: false,
        error:
          "External request failed: error sending request for url (<request URL>)\nCaused by: dns error\nCaused by: host not found",
      }),
    });
    render(
      <CustomIntegrations api={api} settings={settings()} onUpdate={vi.fn()} />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    await waitFor(() => expect(screen.getByText("Probe")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Probe"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Error");
    expect(alert).toHaveTextContent("dns error");
    expect(alert).toHaveTextContent("host not found");
    expect(screen.getByText("Request URL")).toBeInTheDocument();
    expect(
      screen.getByText(
        "https://annas-archive.gl/search?q=graph%20neural%20networks&key=***",
      ),
    ).toBeInTheDocument();
  });

  it("saves and enables once the probe is clean", async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    render(
      <CustomIntegrations
        api={apiWith()}
        settings={settings()}
        onUpdate={onUpdate}
      />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    await waitFor(() => expect(screen.getByText("Probe")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Probe"));
    await waitFor(() =>
      expect(screen.getByText("Save and enable")).not.toBeDisabled(),
    );

    fireEvent.click(screen.getByText("Save and enable"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    const patch = onUpdate.mock.calls[0][0];
    expect(patch.integrations.custom).toHaveLength(1);
    expect(patch.integrations.custom[0]).toMatchObject({
      id: "crossref",
      enabled: true,
    });
  });

  it("shows a refused save rather than swallowing it", async () => {
    const onUpdate = vi
      .fn()
      .mockRejectedValue(new Error("custom integration 'crossref' cannot be saved"));
    render(
      <CustomIntegrations
        api={apiWith()}
        settings={settings()}
        onUpdate={onUpdate}
      />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    await waitFor(() =>
      expect(screen.getByText("Save disabled")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("Save disabled"));

    await waitFor(() => {
      expect(screen.getByText(/cannot be saved/)).toBeInTheDocument();
    });
  });

  it("reports a manifest's problems instead of an empty summary", async () => {
    const api = apiWith({
      customIntegrationSummary: vi.fn().mockResolvedValue({
        id: "",
        name: "",
        origins: [],
        capabilities: [],
        required_secrets: [],
        optional_secrets: [],
        secrets: [],
        problems: ["search.fields.titel is not a result field"],
      }),
    });
    render(
      <CustomIntegrations api={api} settings={settings()} onUpdate={vi.fn()} />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));

    await waitFor(() => {
      expect(
        screen.getByText("search.fields.titel is not a result field"),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Probe")).not.toBeInTheDocument();
  });

  it("asks for the secrets a manifest names, and never puts them in it", async () => {
    const api = apiWith({
      customIntegrationSummary: vi.fn().mockResolvedValue({
        id: "crossref",
        name: "Crossref",
        origins: ["https://api.crossref.org"],
        capabilities: ["search"],
        required_secrets: ["crossref_token"],
        optional_secrets: [],
        secrets: [
          { name: "crossref_token", label: "crossref_token", kind: "password", optional: false },
        ],
        problems: [],
      }),
    });
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    render(
      <CustomIntegrations api={api} settings={settings()} onUpdate={onUpdate} />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    await waitFor(() =>
      expect(screen.getByLabelText("Secret crossref_token")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText("Secret crossref_token"), {
      target: { value: "hunter2" },
    });
    fireEvent.click(screen.getByText("Save disabled"));

    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    const saved = onUpdate.mock.calls[0][0].integrations.custom[0];
    expect(saved.secrets).toEqual({ crossref_token: "hunter2" });
    expect(saved.manifest).not.toContain("hunter2");
  });

  /// A secret a manifest marks optional is still offered — the integration
  /// works without it and better with it — but is not presented as required.
  it("offers an optional secret as optional, with the type the manifest gives it", async () => {
    const api = apiWith({
      customIntegrationSummary: vi.fn().mockResolvedValue({
        id: "crossref",
        name: "Crossref",
        origins: ["https://api.crossref.org"],
        capabilities: ["search"],
        required_secrets: [],
        optional_secrets: ["email"],
        secrets: [{ name: "email", label: "Contact email", kind: "email", optional: true }],
        problems: [],
      }),
    });
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    render(
      <CustomIntegrations api={api} settings={settings()} onUpdate={onUpdate} />,
    );

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    const field = await screen.findByLabelText("Secret email");
    expect(field).toHaveAttribute("type", "email");
    expect(screen.getByText(/Secret: email \(optional\)/)).toBeInTheDocument();

    // Saved without a value for it: nothing requires one.
    fireEvent.click(screen.getByText("Save disabled"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(onUpdate.mock.calls[0][0].integrations.custom[0].secrets).toEqual({});
  });

  it("tests a saved provider by asking the registry for it under its namespaced id", async () => {
    const literatureProviderStatus = vi.fn().mockResolvedValue({
      id: "custom:crossref",
      enabled: true,
      state: "ready",
      message: "Crossref is reachable.",
      version: null,
    });
    render(
      <CustomIntegrations
        api={apiWith({ literatureProviderStatus })}
        settings={settings([
          { id: "crossref", enabled: true, manifest: "manifest_version = 2", secrets: {} },
        ])}
        onUpdate={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Test"));
    expect(await screen.findByText("Crossref is reachable.")).toBeInTheDocument();
    expect(literatureProviderStatus).toHaveBeenCalledWith("custom:crossref");
  });

  /// A manifest from before version 2 is refused, but the refusal comes with
  /// an answer the user can act on: replacing the text is theirs to do, and
  /// nothing is saved by it.
  it("offers to convert a version 1 manifest, replacing the text and saving nothing", async () => {
    const upgraded = 'manifest_version = 2\nid = "crossref"\n';
    const api = apiWith({
      customIntegrationSummary: vi.fn().mockResolvedValue({
        id: "",
        name: "",
        origins: [],
        capabilities: [],
        required_secrets: [],
        optional_secrets: [],
        secrets: [],
        problems: ["manifest_version 1 is not supported (this build reads version 2)"],
        upgraded,
      }),
    });
    const onUpdate = vi.fn();
    render(<CustomIntegrations api={api} settings={settings()} onUpdate={onUpdate} />);

    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    fireEvent.click(await screen.findByText("Convert to version 2"));

    expect((screen.getByLabelText("Manifest") as HTMLTextAreaElement).value).toBe(upgraded);
    // The old verdict described the old text.
    expect(screen.queryByText(/not supported/)).toBeNull();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("offers no conversion for a manifest that is wrong in some other way", async () => {
    const api = apiWith({
      customIntegrationSummary: vi.fn().mockResolvedValue({
        id: "",
        name: "",
        origins: [],
        capabilities: [],
        required_secrets: [],
        optional_secrets: [],
        secrets: [],
        problems: ["search.fields.titel is not a result field"],
        upgraded: null,
      }),
    });
    render(<CustomIntegrations api={api} settings={settings()} onUpdate={vi.fn()} />);
    fireEvent.click(screen.getByText("Add integration"));
    fireEvent.click(screen.getByText("Read manifest"));
    await screen.findByText(/not a result field/);
    expect(screen.queryByText("Convert to version 2")).toBeNull();
  });

  it("lists a configured integration and toggles it without reopening the editor", async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const configured: CustomIntegrationConfig = {
      id: "crossref",
      enabled: false,
      manifest: "manifest_version = 1",
      secrets: {},
    };
    render(
      <CustomIntegrations
        api={apiWith()}
        settings={settings([configured])}
        onUpdate={onUpdate}
      />,
    );

    expect(screen.getByText("custom:crossref")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox"));

    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(onUpdate.mock.calls[0][0].integrations.custom[0].enabled).toBe(true);
  });

  it("hands a row's manifest to the chat only when the user asks for a change", async () => {
    const onSendToChat = vi.fn();
    const configured: CustomIntegrationConfig = {
      id: "crossref",
      enabled: true,
      manifest: 'id = "crossref"\n# ``` inside the manifest',
      secrets: { token: "t0ken" },
    };
    render(
      <CustomIntegrations
        api={apiWith()}
        settings={settings([configured])}
        onUpdate={vi.fn()}
        onSendToChat={onSendToChat}
      />,
    );

    fireEvent.click(
      within(openRowMenu(screen.getByRole("button", { name: /^More for/ }))).getByRole("menuitem", {
        name: "Edit with chat",
      }),
    );
    const send = screen.getByRole("button", { name: "Send to chat" });
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText("What should change?"), {
      target: { value: "add a year filter" },
    });
    fireEvent.click(send);

    expect(onSendToChat).toHaveBeenCalledTimes(1);
    const message: string = onSendToChat.mock.calls[0][0];
    expect(message).toContain("add a year filter");
    expect(message).toContain("`crossref`");
    // The fence outlasts the backticks in the manifest, so the text arrives whole.
    expect(message).toContain('````\nid = "crossref"\n# ``` inside the manifest\n````');
    expect(message).not.toContain("t0ken");
    expect(screen.queryByRole("button", { name: "Send to chat" })).not.toBeInTheDocument();
  });

  it("starts a chat session to create an integration from a URL and an optional note", () => {
    const onSendToChat = vi.fn();
    render(
      <CustomIntegrations
        api={apiWith()}
        settings={settings()}
        onUpdate={vi.fn()}
        onSendToChat={onSendToChat}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add integration" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Describe it to the chat" }));
    const start = screen.getByRole("button", { name: "Start chat" });
    expect(start).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Service URL"), {
      target: { value: "  https://library.example  " },
    });
    fireEvent.change(screen.getByLabelText("Note (optional)"), {
      target: { value: "only the open-access collection" },
    });
    fireEvent.click(start);

    expect(onSendToChat).toHaveBeenCalledTimes(1);
    const [message, opts] = onSendToChat.mock.calls[0];
    expect(message).toContain("Add a custom integration for the service at https://library.example.");
    expect(message).toContain("Note: only the open-access collection");
    expect(message).toContain("save_custom_integration");
    expect(opts).toEqual({ newSession: true });
    expect(screen.queryByRole("button", { name: "Start chat" })).not.toBeInTheDocument();
  });

  it("leaves the note out of the creation message when none is given", () => {
    const message = chatCreateMessage("https://library.example", "");
    expect(message).not.toContain("Note:");
  });

  it("offers no chat edit when there is no chat", () => {
    render(
      <CustomIntegrations
        api={apiWith()}
        settings={settings([{ id: "crossref", enabled: true, manifest: "", secrets: {} }])}
        onUpdate={vi.fn()}
      />,
    );
    const menu = openRowMenu(screen.getByRole("button", { name: /^More for/ }));
    expect(within(menu).queryByRole("menuitem", { name: "Edit with chat" })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });

    // With one way to add an integration, the button is that way: no menu.
    fireEvent.click(screen.getByRole("button", { name: "Add integration" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Manifest")).toBeInTheDocument();
  });

  it("offers every way to add an integration this app has, in one menu", () => {
    render(
      <CustomIntegrations
        api={apiWith({ integrationMakerPick: vi.fn() })}
        settings={settings()}
        onUpdate={vi.fn()}
        onSendToChat={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add integration" }));
    expect(
      within(screen.getByRole("menu")).getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Pick parts of a website", "Describe it to the chat", "Write a manifest"]);

    fireEvent.click(screen.getByRole("menuitem", { name: "Pick parts of a website" }));
    expect(screen.getByRole("dialog", { name: "maker" })).toHaveTextContent("New");
  });

  describe("made by picking a website's elements", () => {
    const made: ReadManifest = {
      id: "site",
      name: "Site",
      http: { base_url: "https://site.test", transport: "browser" },
      capabilities: { search: { path: "/list", items: "li", fields: { id: "a", title: "a" } } },
      maker: { listing_url: "https://site.test/list" },
    };
    const config: CustomIntegrationConfig = {
      id: "site",
      name: "My site",
      enabled: false,
      manifest: "written",
      secrets: {},
    };
    const summary = (manifest: ReadManifest | null) => ({
      id: "site",
      name: "Site",
      origins: [],
      capabilities: ["search"],
      required_secrets: [],
      optional_secrets: [],
      secrets: [],
      problems: [],
      manifest,
    });

    it("opens a made row in the maker again, and saves it in place", async () => {
      const onUpdate = vi.fn().mockResolvedValue(undefined);
      render(
        <CustomIntegrations
          api={apiWith({
            integrationMakerPick: vi.fn(),
            customIntegrationSummary: vi.fn().mockResolvedValue(summary(made)),
          })}
          settings={settings([config])}
          onUpdate={onUpdate}
        />,
      );
      // Its manifest is still there to edit, a menu item away.
      const menu = openRowMenu(await screen.findByRole("button", { name: "More for My site" }));
      expect(within(menu).getByRole("menuitem", { name: "Edit manifest" })).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });

      fireEvent.click(await screen.findByRole("button", { name: "Edit My site in the maker" }));
      expect(await screen.findByText("Editing site: li")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Maker save" }));
      await waitFor(() => expect(onUpdate).toHaveBeenCalled());
      expect(onUpdate.mock.calls[0][0].integrations.custom).toEqual([{ ...config, manifest: "remade" }]);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "maker" })).not.toBeInTheDocument());
    });

    it("offers no maker for a manifest written by hand, nor where there is no browser", async () => {
      const summarize = vi.fn().mockResolvedValue(summary({ ...made, maker: null }));
      const { unmount } = render(
        <CustomIntegrations
          api={apiWith({ integrationMakerPick: vi.fn(), customIntegrationSummary: summarize })}
          settings={settings([config])}
          onUpdate={vi.fn()}
        />,
      );
      await waitFor(() => expect(summarize).toHaveBeenCalled());
      expect(await screen.findByRole("button", { name: "Edit My site's manifest" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Edit My site in the maker" })).not.toBeInTheDocument();
      unmount();

      const withMaker = vi.fn().mockResolvedValue(summary(made));
      render(
        <CustomIntegrations
          api={apiWith({ customIntegrationSummary: withMaker })}
          settings={settings([config])}
          onUpdate={vi.fn()}
        />,
      );
      await waitFor(() => expect(withMaker).toHaveBeenCalled());
      expect(await screen.findByRole("button", { name: "Edit My site's manifest" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Edit My site in the maker" })).not.toBeInTheDocument();
    });
  });
});

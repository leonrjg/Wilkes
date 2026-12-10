import { useEffect, useMemo, useRef, useState } from "react";
import { CornerDownRight, FileText, MessageSquare, MoreHorizontal, MousePointer, Plus, Trash2, Type } from "react-feather";
import type {
  CustomIntegrationConfig,
  IntegrationStatus,
  LiteratureProviderInfo,
  ManifestSummary,
  ProbeReport,
  Settings,
} from "../lib/types";
import {
  BUTTON_CLASS,
  CHECKBOX_CLASS,
  ERROR_TEXT_CLASS,
  FIELD_LABEL_CLASS,
  GHOST_BUTTON_CLASS,
  INPUT_CLASS,
  ROW_BUTTON_CLASS,
} from "../lib/integrations/styles";
import { isUsableProviderStatus } from "../lib/integrations/providers";
import { extendingManifest } from "../lib/integrations/extend";
import { withMadeIntegration } from "../lib/integrations/maker";
import type { SearchApi } from "../services/api";
import { ContextMenu, type ContextMenuItem, useContextMenu } from "./ContextMenu";
import { CopyButton } from "./CopyButton";
import IntegrationMaker, { madeForEditing, type MakerEditing } from "./IntegrationMaker";
import ProbeReportView from "./ProbeReportView";

interface CustomIntegrationsProps {
  api: SearchApi;
  settings: Settings;
  onUpdate: (patch: Partial<Settings>) => Promise<void> | void;
  /** Every provider the backend lists, which is where a row learns whether it
   *  can be extended and what there is to take from it. */
  providers?: LiteratureProviderInfo[];
  /** A provider the user asked to extend from its own tab: the editor opens
   *  on a manifest that takes that provider's capabilities. */
  extending?: LiteratureProviderInfo | null;
  /** Sends a message to the chat, from a session of its own with
   *  `newSession`. Absent when there is no chat to send to, and then there is
   *  no "Edit with chat" or "Create with chat". */
  onSendToChat?: (message: string, opts?: { newSession?: boolean }) => void;
}

/** The longest run of backticks in `text`, plus one, so a fence around it
 *  cannot be closed early by the text itself. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * The message that hands one integration's manifest to the chat.
 *
 * This is the only way an agent sees a stored manifest's text: the MCP tools
 * list integrations without it. The user decides that a manifest is to be
 * changed, and the text reaches the conversation because they sent it.
 */
export function chatEditMessage(
  config: CustomIntegrationConfig,
  name: string,
  change: string,
): string {
  const fence = fenceFor(config.manifest);
  return [
    `Change the custom integration "${name}" (id \`${config.id}\`): ${change}`,
    "",
    "Its current manifest:",
    "",
    fence,
    config.manifest,
    fence,
    "",
    "Read the manifest format with read_custom_integrations (authoring_guide=true), check the change with probe_custom_integration, and save it with save_custom_integration under the same id.",
  ].join("\n");
}

/**
 * The message that asks the chat to write a new integration for the service
 * at `url`. The note, when the user gives one, says what they want from it.
 */
export function chatCreateMessage(url: string, note: string): string {
  return [
    `Add a custom integration for the service at ${url}.`,
    ...(note ? ["", `Note: ${note}`] : []),
    "",
    "Read the manifest format with read_custom_integrations (authoring_guide=true), work out from the service how it is searched and how its documents are fetched, check the manifest with probe_custom_integration, and save it with save_custom_integration.",
  ].join("\n");
}

const INITIAL_PROBE_QUERY = "graph neural networks";

const STARTER_MANIFEST = `manifest_version = 2
id = "example-library"
name = "Example library search"

[http]
## Replace this example host with the service you search.
base_url = "https://library.example"

[http.headers]
User-Agent = "Mozilla/5.0"

[capabilities.search]
path = "/search?q={query}"
response_format = "html"
items = "article.result"

[capabilities.search.fields]
id = { path = "a.details", attribute = "href", capture = '''^/items/([0-9a-z]+)$''' }
title = "h2"
authors = { path = "a.author", all = true, then = "join(', ', @)" }
publisher = ".publisher"
language = { path = ".metadata", capture = '''^\\s*([^\\[]+?)\\s*\\[''' }
file_format = { path = ".metadata", capture = '''(?i)\\b(EPUB|PDF|DJVU)\\b''' }
file_size = { path = ".metadata", capture = '''(?i)(\\d+(?:\\.\\d+)?\\s*(?:MB|KB|GB))''' }
landing_page_url = { path = "a.details", attribute = "href", then = "absolute_url(@)" }

[capabilities.resolve_download]
url = "{download_url}"
filename = "{title}.{file_format}"

## One inline table per step. To resolve on a different origin, add
## base_url = "https://downloads.library.example" to the step. Primary-origin
## headers and query parameters are not forwarded across that boundary.
steps = [
  { path = "/api/download?id={id}", response_format = "json", query = { key = { secret = "member_key" } }, fields = { download_url = "download_url" } },
]

## For a DOI-specific provider, a field may carry the search input:
## doi = { input = "query", then = "normalize_doi(@)" }
`;

/**
 * Providers the user describes instead of ones Wilkes compiles.
 *
 * The order of the editor is the order of the decisions: read the manifest and
 * see every origin it will contact, supply whatever secrets it names, run it
 * once against the real service, and switch it on.
 *
 * The probe is evidence, not a gate. A manifest cannot be checked by reading
 * it — a selector is only right about a response that has arrived — so running
 * one is worth doing and its report is shown in full. But a service that is
 * down, rate-limiting, or simply holding nothing for the example query says
 * nothing about whether the manifest is worth keeping, and refusing to save
 * until it answers cleanly made the user's work hostage to someone else's
 * uptime. What is saved is what the user wrote; what the probe found is shown
 * beside it.
 *
 * Renaming is deliberately not part of any of that. A name is a label on this
 * installation's copy of a provider, so it is edited in place on the row and
 * saved on its own, without the manifest being re-read or re-probed.
 */
export default function CustomIntegrations({
  api,
  settings,
  onUpdate,
  providers = [],
  extending = null,
  onSendToChat,
}: CustomIntegrationsProps) {
  const configured = useMemo(
    () => settings.integrations?.custom ?? [],
    [settings.integrations],
  );

  const [draft, setDraft] = useState<string | null>(() =>
    extending
      ? extendingManifest(
          extending,
          configured.map((config) => config.id),
        )
      : null,
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [probeQuery, setProbeQuery] = useState(INITIAL_PROBE_QUERY);
  const [summary, setSummary] = useState<ManifestSummary | null>(null);
  const [report, setReport] = useState<ProbeReport | null>(null);
  const [statuses, setStatuses] = useState<Record<string, IntegrationStatus>>({});
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  /** The name each manifest declares, by id. Read from the manifest text,
   *  which is a local parse and no request, so that a row can show what it is
   *  called rather than its id — and so a rename box starts from the name
   *  being replaced. */
  const [declaredNames, setDeclaredNames] = useState<Record<string, string>>({});
  /** Which row is being renamed, and to what. */
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  /** Which row's manifest is being handed to the chat, and the change asked
   *  for. */
  const [asking, setAsking] = useState<{ id: string; value: string } | null>(null);
  /** The service a new integration is asked of the chat for, and the user's
   *  note on it. */
  const [creating, setCreating] = useState<{ url: string; note: string } | null>(null);
  /** The integration maker is open: a browser to pick a site's elements in,
   *  which only the desktop app has. On a made integration when it is one
   *  opened again. */
  const [making, setMaking] = useState<{ editing: MakerEditing | null } | null>(null);
  const canMake = typeof api.integrationMakerPick === "function";
  /** The rows the maker made, which it can open again. */
  const [made, setMade] = useState<Set<string>>(new Set());
  /** The row whose Test is being answered. */
  const [testing, setTesting] = useState<string | null>(null);
  const { menu, openMenuAt, closeMenu } = useContextMenu<null>();
  const addButton = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const named: Record<string, string> = {};
      const makers = new Set<string>();
      for (const config of configured) {
        try {
          const summary = await api.customIntegrationSummary(config.manifest);
          if (summary.name) named[config.id] = summary.name;
          if (summary.manifest?.maker) makers.add(config.id);
        } catch (error) {
          // A manifest that cannot be read still has an id to show, and the
          // row's other controls still work. It must not blank the list.
          console.error(`custom integration ${config.id} could not be read:`, error);
        }
      }
      if (!cancelled) {
        setDeclaredNames(named);
        setMade(makers);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, configured]);

  /** What to call a provider: the user's name for it, else the manifest's,
   *  else the id — which is always there and is what every stored selection
   *  and log line names it by. */
  const displayName = (config: CustomIntegrationConfig): string =>
    config.name?.trim() || declaredNames[config.id] || config.id;

  const reportCopyError = (error: unknown) => {
    setCopyError(
      `Could not copy to clipboard: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  };

  const copyAuthoringPrompt = async () => {
    setCopyError(null);
    const prompt = await api.customIntegrationAuthoringPrompt();
    await api.writeClipboard(prompt);
  };

  const openEditor = (config?: CustomIntegrationConfig) => {
    setDraft(config?.manifest ?? STARTER_MANIFEST);
    setEditingId(config?.id ?? null);
    setSecrets(config?.secrets ?? {});
    setProbeQuery(INITIAL_PROBE_QUERY);
    setSummary(null);
    setReport(null);
    setSaveError(null);
  };

  /** Opens the editor on a new manifest that takes `base`'s capabilities. The
   *  capabilities themselves stay where they are written: in `base`. */
  const extend = (base: LiteratureProviderInfo) => {
    openEditor();
    setDraft(
      extendingManifest(
        base,
        configured.map((config) => config.id),
      ),
    );
  };

  const extendable = (config: CustomIntegrationConfig) =>
    providers.find(
      (provider) =>
        provider.provider === `custom:${config.id}` &&
        (provider.extendable?.length ?? 0) > 0,
    );

  const closeEditor = () => {
    setDraft(null);
    setEditingId(null);
    setSecrets({});
    setProbeQuery(INITIAL_PROBE_QUERY);
    setSummary(null);
    setReport(null);
    setSaveError(null);
  };

  // Reading a manifest touches nothing: no request, no save. It exists so the
  // origins and the required secrets are known before either.
  const readManifest = async () => {
    if (draft === null) return;
    setBusy(true);
    try {
      const next = await api.customIntegrationSummary(draft);
      setSummary(next);
      // A manifest edited after a probe invalidates that probe's verdict.
      setReport(null);
    } finally {
      setBusy(false);
    }
  };

  const probe = async () => {
    if (draft === null) return;
    setBusy(true);
    try {
      setReport(await api.customIntegrationProbe(draft, secrets, probeQuery));
    } catch (error) {
      setReport({
        id: summary?.id ?? "",
        capability: "search",
        request_url: "",
        raw_response: "",
        results: [],
        issues: [],
        unfound: [],
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  // Allowing a program is the user's act, apart from importing the manifest
  // that names it: saving a manifest never allows anything. The summary is
  // read again so what it says is allowed is the backend's answer.
  const setProgramAllowed = async (program: string, allowed: boolean) => {
    const current = settings.integrations.allowed_programs ?? [];
    const next = allowed
      ? [...current.filter((name) => name !== program), program]
      : current.filter((name) => name !== program);
    setSaveError(null);
    setBusy(true);
    try {
      await onUpdate({ integrations: { ...settings.integrations, allowed_programs: next } });
      if (draft !== null) setSummary(await api.customIntegrationSummary(draft));
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const writeCustom = async (next: CustomIntegrationConfig[]) => {
    setSaveError(null);
    try {
      await onUpdate({
        integrations: { ...settings.integrations, custom: next },
      });
      return true;
    } catch (error) {
      // The backend refuses a manifest it could not load back. Surfacing that
      // here is the difference between a rejected save and a silent one.
      setSaveError(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const save = async (enabled: boolean) => {
    if (draft === null || !summary || summary.problems.length > 0) return;
    // A rename is a separate act, so editing the manifest must not silently
    // undo one. The name the user gave this provider survives the edit.
    const previous = configured.find(
      (existing) => existing.id === (editingId ?? summary.id),
    );
    const config: CustomIntegrationConfig = {
      id: summary.id,
      name: previous?.name,
      enabled,
      manifest: draft,
      secrets,
    };
    const next = configured.filter(
      (existing) => existing.id !== config.id && existing.id !== editingId,
    );
    if (await writeCustom([...next, config])) closeEditor();
  };

  /** Writes a row's name and nothing else. Blank clears the override, which
   *  restores whatever the manifest calls itself. */
  const commitRename = async () => {
    if (renaming === null) return;
    const name = renaming.value.trim();
    const ok = await writeCustom(
      configured.map((existing) =>
        existing.id === renaming.id
          ? { ...existing, name: name.length > 0 ? name : undefined }
          : existing,
      ),
    );
    if (ok) setRenaming(null);
  };

  const sendToChat = (config: CustomIntegrationConfig) => {
    if (asking === null || !onSendToChat) return;
    const change = asking.value.trim();
    if (!change) return;
    onSendToChat(chatEditMessage(config, displayName(config), change));
    setAsking(null);
  };

  const createWithChat = () => {
    if (creating === null || !onSendToChat) return;
    const url = creating.url.trim();
    if (!url) return;
    // A new integration is a task of its own, so it starts its own session
    // rather than joining whatever the chat is in the middle of.
    onSendToChat(chatCreateMessage(url, creating.note.trim()), { newSession: true });
    setCreating(null);
  };

  const setEnabled = async (config: CustomIntegrationConfig, enabled: boolean) => {
    await writeCustom(
      configured.map((existing) =>
        existing.id === config.id ? { ...existing, enabled } : existing,
      ),
    );
  };

  /** Opens the maker on a row it made, once the user has agreed to lose what
   *  was written into its manifest by hand since, which the maker cannot
   *  show and would write over. */
  const editInMaker = async (config: CustomIntegrationConfig) => {
    setSaveError(null);
    try {
      const editing = await madeForEditing(config, displayName(config), (manifest) =>
        api.customIntegrationSummary(manifest),
      );
      if (typeof editing === "string") setSaveError(editing);
      else if (editing) setMaking({ editing });
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  };

  /** What the maker saves: its manifest under its id, the rest of the row as
   *  it was. A refusal is the maker's to show, so it is thrown to it. */
  const saveMade = async ({ id, manifest }: { id: string; manifest: string }) => {
    await onUpdate({
      integrations: { ...settings.integrations, custom: withMadeIntegration(configured, id, manifest) },
    });
    setMaking(null);
  };

  const remove = async (config: CustomIntegrationConfig) => {
    await writeCustom(configured.filter((existing) => existing.id !== config.id));
  };

  const checkStatus = async (config: CustomIntegrationConfig) => {
    setBusy(true);
    setTesting(config.id);
    try {
      const status = await api.literatureProviderStatus(`custom:${config.id}`);
      setStatuses((current) => ({ ...current, [config.id]: status }));
    } catch (error) {
      setStatuses((current) => ({
        ...current,
        [config.id]: {
          id: config.id,
          enabled: config.enabled,
          state: "remote_api_down",
          message: error instanceof Error ? error.message : String(error),
          version: null,
        },
      }));
    } finally {
      setBusy(false);
      setTesting(null);
    }
  };

  const probeIsClean = report?.ok === true;

  /** The ways to add an integration this app has. With one, the button is
   *  that way; with more, it opens a menu of them. */
  const addWays: ContextMenuItem[] = [
    ...(canMake
      ? [{ id: "maker", label: "Pick parts of a website", icon: MousePointer, run: () => setMaking({ editing: null }) }]
      : []),
    ...(onSendToChat
      ? [{ id: "chat", label: "Describe it to the chat", icon: MessageSquare, run: () => {
          closeEditor();
          setCreating({ url: "", note: "" });
        } }]
      : []),
    { id: "manifest", label: "Write a manifest", icon: FileText, run: () => {
      setCreating(null);
      openEditor();
    } },
  ];

  const openAddMenu = () => {
    if (addWays.length === 1) {
      void addWays[0].run?.();
      return;
    }
    const anchor = addButton.current?.getBoundingClientRect();
    openMenuAt({
      position: { x: anchor?.right ?? 0, y: (anchor?.bottom ?? 0) + 4 },
      target: null,
      items: addWays,
      align: "end",
    });
  };

  const openRowMenu = (config: CustomIntegrationConfig, button: HTMLElement) => {
    const base = extendable(config);
    const items: ContextMenuItem[] = [
      ...(canMake && made.has(config.id)
        ? [{ id: "manifest", label: "Edit manifest", icon: FileText, run: () => openEditor(config) }]
        : []),
      ...(onSendToChat
        ? [{ id: "chat", label: "Edit with chat", icon: MessageSquare, run: () => {
            setRenaming(null);
            setAsking({ id: config.id, value: "" });
          } }]
        : []),
      { id: "rename", label: "Rename", icon: Type, run: () => {
        setAsking(null);
        setRenaming({ id: config.id, value: config.name ?? "" });
      } },
      ...(base
        ? [{ id: "extend", label: "Extend", icon: CornerDownRight, run: () => extend(base) }]
        : []),
      { id: "remove", label: "Remove", icon: Trash2, dividerBefore: true, run: () => remove(config) },
    ];
    const anchor = button.getBoundingClientRect();
    openMenuAt({ position: { x: anchor.right, y: anchor.bottom + 4 }, target: null, items, align: "end" });
  };

  const editor = draft === null ? null : (
    <div className="space-y-3">
      <div className="space-y-1">
        <label className={FIELD_LABEL_CLASS} htmlFor="manifest">
          Manifest
        </label>
        <textarea
          id="manifest"
          value={draft}
          spellCheck={false}
          onChange={(e) => {
            setDraft(e.target.value);
            setSummary(null);
            setReport(null);
          }}
          rows={16}
          className={`${INPUT_CLASS} font-mono leading-relaxed`}
        />
      </div>

      <div className="flex items-center gap-2">
        {/* Reading is the step to take until it is taken; then saving is. */}
        <button
          type="button"
          onClick={readManifest}
          disabled={busy}
          className={summary ? GHOST_BUTTON_CLASS : BUTTON_CLASS}
        >
          {busy ? "Working" : "Read manifest"}
        </button>
        <CopyButton
          copy={() => api.writeClipboard(draft)}
          onCopyError={reportCopyError}
          aria-label="Copy manifest"
          copiedAriaLabel="Manifest copied"
          copiedChildren="Copied"
          className={GHOST_BUTTON_CLASS}
        >
          Copy manifest
        </CopyButton>
        <button type="button" onClick={closeEditor} className={GHOST_BUTTON_CLASS}>
          Cancel
        </button>
      </div>

      {summary && summary.problems.length > 0 && (
        <ul className="space-y-1">
          {summary.problems.map((problem) => (
            <li
              key={problem}
              className={ERROR_TEXT_CLASS}
            >
              {problem}
            </li>
          ))}
        </ul>
      )}

      {/* A manifest written before version 2 is refused, and what it would
          be as version 2 is on offer — replacing the text is the user's
          act, and nothing is saved by it. */}
      {summary?.upgraded && (
        <button
          type="button"
          onClick={() => {
            setDraft(summary.upgraded ?? null);
            setSummary(null);
            setReport(null);
          }}
          className={BUTTON_CLASS}
        >
          Convert to version 2
        </button>
      )}

      {summary && summary.problems.length === 0 && (
        <div className="space-y-3">
          <dl className="text-xs text-[var(--text-muted)] space-y-1">
            <div className="flex gap-2">
              <dt className="text-[var(--text-dim)]">Origins</dt>
              <dd className="text-[var(--text-main)]">
                {/* A manifest whose every request is a program reaches none. */}
                {summary.origins.join(", ") || "none"}
              </dd>
            </div>
            {/* A program is code this machine runs, so it is named as
                plainly as an origin, and runs only once allowed by name. */}
            {(summary.programs ?? []).map(({ program, allowed }) => (
              <div key={program} className="flex gap-2">
                <dt className="text-[var(--text-dim)]">Runs</dt>
                <dd className="space-y-1">
                  <div className="font-mono text-[var(--text-main)]">{program}</div>
                  {summary.programs_editable ? (
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allowed}
                        disabled={busy}
                        aria-label={`Allow running ${program}`}
                        onChange={(e) => setProgramAllowed(program, e.target.checked)}
                        className={CHECKBOX_CLASS}
                      />
                      <span>
                        Allow this program to run on this computer when a result
                        is added. Any integration naming it may then run it.
                      </span>
                    </label>
                  ) : (
                    <div>
                      {allowed
                        ? "Allowed by this server's WILKES_ALLOWED_PROGRAMS."
                        : "Not allowed on this server. Its operator allows programs with WILKES_ALLOWED_PROGRAMS."}
                    </div>
                  )}
                </dd>
              </div>
            ))}
            <div className="flex gap-2">
              <dt className="text-[var(--text-dim)]">Capabilities</dt>
              <dd>{summary.capabilities.join(", ") || "none"}</dd>
            </div>
            {/* What is another provider's is said apart from what is this
                manifest's own, and its secrets are not asked for here. */}
            {summary.extends && (
              <>
                <div className="flex gap-2">
                  <dt className="text-[var(--text-dim)]">Extends</dt>
                  <dd>
                    {summary.extends.name} ({summary.extends.provider}), taking{" "}
                    {summary.extends.capabilities.join(", ")}. Its origin and
                    secrets are set on {summary.extends.name}.
                  </dd>
                </div>
                {(summary.result_fields?.length ?? 0) > 0 && (
                  <div className="flex gap-2">
                    <dt className="text-[var(--text-dim)]">Result fields</dt>
                    <dd className="font-mono">
                      {summary.result_fields?.join(", ")}
                    </dd>
                  </div>
                )}
              </>
            )}
          </dl>

          {summary.secrets.map((slot) => (
            <div key={slot.name} className="space-y-1">
              <label className={FIELD_LABEL_CLASS}>
                Secret: {slot.name}
                {slot.optional ? " (optional)" : ""}
              </label>
              <input
                type={slot.kind}
                aria-label={`Secret ${slot.name}`}
                value={secrets[slot.name] ?? ""}
                onChange={(e) =>
                  setSecrets((current) => ({
                    ...current,
                    [slot.name]: e.target.value,
                  }))
                }
                className={INPUT_CLASS}
              />
            </div>
          ))}

          <div className="space-y-1">
            <label className={FIELD_LABEL_CLASS} htmlFor="custom-probe-query">
              Example query
            </label>
            <input
              id="custom-probe-query"
              type="text"
              value={probeQuery}
              onChange={(event) => {
                setProbeQuery(event.target.value);
                setReport(null);
              }}
              className={INPUT_CLASS}
            />
            <p className="text-[10px] text-[var(--text-dim)]">
              Choose terms that should return at least one representative result.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={probe}
              disabled={busy || probeQuery.trim().length === 0}
              className={GHOST_BUTTON_CLASS}
            >
              {busy ? "Probing" : "Probe"}
            </button>
            <button
              type="button"
              onClick={() => save(false)}
              disabled={busy}
              className={GHOST_BUTTON_CLASS}
            >
              Save disabled
            </button>
            <button
              type="button"
              onClick={() => save(true)}
              disabled={busy}
              className={BUTTON_CLASS}
            >
              Save and enable
            </button>
          </div>
          {/* Said, not enforced. A provider that is down or rate-limiting
              says nothing about whether the manifest is worth keeping, so
              this is a note about what is known — not a locked button. */}
          {!probeIsClean && (
            <p className="text-[10px] text-[var(--text-dim)]">
              {report === null
                ? "Not tested. You can save without testing."
                : "Test found issues. You can still save."}
            </p>
          )}
        </div>
      )}


      {report && <ProbeReportView report={report} />}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-0.5 text-xs">
          <p className="text-[var(--text-muted)]">Search services Wilkes doesn't include.</p>
          <CopyButton
            copy={copyAuthoringPrompt}
            onCopyError={reportCopyError}
            aria-label="Copy manifest generation prompt"
            copiedAriaLabel="Manifest generation prompt copied"
            copiedChildren="Prompt copied"
            className="text-left text-[var(--accent-blue)] hover:underline"
          >
            Copy a prompt that writes a manifest from a service's documentation
          </CopyButton>
        </div>
        <button
          ref={addButton}
          type="button"
          aria-haspopup={addWays.length > 1 ? "menu" : undefined}
          onClick={openAddMenu}
          className={`${BUTTON_CLASS} shrink-0 inline-flex items-center gap-1`}
        >
          <Plus size={12} aria-hidden="true" />
          Add integration
        </button>
      </div>

      {copyError && <p className={ERROR_TEXT_CLASS}>{copyError}</p>}

      {making && (
        <IntegrationMaker
          takenIds={configured.map((config) => config.id)}
          editing={making.editing}
          onClose={() => setMaking(null)}
          onSave={saveMade}
        />
      )}

      {creating !== null && (
        <form
          aria-label="Describe an integration to the chat"
          className="space-y-3 rounded-lg border border-[var(--border-main)] bg-[var(--bg-card)] p-3"
          onSubmit={(e) => {
            e.preventDefault();
            createWithChat();
          }}
          onKeyDown={(e) => e.key === "Escape" && setCreating(null)}
        >
          <h3 className="text-xs font-medium text-[var(--text-main)]">New integration, written by the chat</h3>
          <div className="space-y-1">
            <label className={FIELD_LABEL_CLASS} htmlFor="create-with-chat-url">
              Service URL
            </label>
            <input
              id="create-with-chat-url"
              type="text"
              inputMode="url"
              autoFocus
              placeholder="https://library.example"
              value={creating.url}
              onChange={(e) => setCreating({ ...creating, url: e.target.value })}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className={FIELD_LABEL_CLASS} htmlFor="create-with-chat-note">
              Note (optional)
            </label>
            <textarea
              id="create-with-chat-note"
              rows={3}
              placeholder="Anything the chat should know, such as which part of the service to search."
              value={creating.note}
              onChange={(e) => setCreating({ ...creating, note: e.target.value })}
              className={INPUT_CLASS}
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={!creating.url.trim()}
              className={BUTTON_CLASS}
            >
              Start chat
            </button>
            <button
              type="button"
              onClick={() => setCreating(null)}
              className={GHOST_BUTTON_CLASS}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* A new manifest is written above the list; an existing one is edited
          in its own row, where the user asked for it. */}
      {editor && editingId === null && (
        <section
          aria-label="New integration"
          className="space-y-3 rounded-lg border border-[var(--border-main)] bg-[var(--bg-card)] p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-[var(--text-main)]">New integration</h3>
          </div>
          {editor}
        </section>
      )}

      {saveError && <p className={ERROR_TEXT_CLASS}>{saveError}</p>}

      {configured.length === 0 ? (
        draft === null &&
        creating === null && (
          <div className="rounded-lg border border-dashed border-[var(--border-main)] px-4 py-8 text-center">
            <p className="text-xs text-[var(--text-main)]">No custom integrations yet.</p>
            <p className="mt-1 text-xs text-[var(--text-dim)]">
              Add one to search a library, archive or site from Wilkes.
            </p>
          </div>
        )
      ) : (
        <ul className="divide-y divide-[var(--border-main)] rounded-lg border border-[var(--border-main)]">
          {configured.map((config) => {
            const name = displayName(config);
            const isMade = canMake && made.has(config.id);
            const status = statuses[config.id];
            return (
              <li key={config.id} className="space-y-2 px-3 py-2.5">
                <div className="flex items-center gap-3">
                  {renaming?.id === config.id ? (
                    <form
                      className="flex min-w-0 flex-1 items-center gap-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void commitRename();
                      }}
                    >
                      <input
                        type="text"
                        autoFocus
                        aria-label={`Name for ${config.id}`}
                        placeholder={declaredNames[config.id] ?? config.id}
                        value={renaming.value}
                        onChange={(e) => setRenaming({ id: config.id, value: e.target.value })}
                        onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
                        className={INPUT_CLASS}
                      />
                      <button type="submit" disabled={busy} className={ROW_BUTTON_CLASS}>
                        Save name
                      </button>
                      <button
                        type="button"
                        onClick={() => setRenaming(null)}
                        className={ROW_BUTTON_CLASS}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <>
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                        <input
                          type="checkbox"
                          checked={config.enabled}
                          disabled={busy}
                          onChange={(e) => setEnabled(config, e.target.checked)}
                          className={`${CHECKBOX_CLASS} shrink-0`}
                        />
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-medium text-[var(--text-main)]">
                            {name}
                          </span>
                          {/* The id stays visible whatever the row is called:
                              it is what a stored provider filter and every
                              log line name. */}
                          <span className="block truncate font-mono text-[10px] text-[var(--text-dim)]">
                            custom:{config.id}
                            {isMade && <span className="font-sans"> · made by picking a website</span>}
                          </span>
                        </span>
                      </label>
                      <div className="flex shrink-0 items-center">
                        <button
                          type="button"
                          onClick={() => checkStatus(config)}
                          disabled={busy}
                          className={ROW_BUTTON_CLASS}
                        >
                          {testing === config.id ? "Testing…" : "Test"}
                        </button>
                        {/* A made integration is edited where it was made; its
                            manifest is still a menu item away. */}
                        <button
                          type="button"
                          aria-label={isMade ? `Edit ${name} in the maker` : `Edit ${name}'s manifest`}
                          onClick={() => (isMade ? void editInMaker(config) : openEditor(config))}
                          className={ROW_BUTTON_CLASS}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          aria-label={`More for ${name}`}
                          aria-haspopup="menu"
                          onClick={(e) => openRowMenu(config, e.currentTarget)}
                          className={ROW_BUTTON_CLASS}
                        >
                          <MoreHorizontal size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
                {status && (
                  <p
                    className={`pl-6.5 ${
                      isUsableProviderStatus(status) ? "text-xs text-[var(--text-muted)]" : ERROR_TEXT_CLASS
                    }`}
                  >
                    {status.message}
                  </p>
                )}
                {asking?.id === config.id && (
                  <form
                    className="flex items-center gap-1.5 pl-6.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      sendToChat(config);
                    }}
                  >
                    <input
                      type="text"
                      autoFocus
                      aria-label={`Change to ask for in ${config.id}`}
                      placeholder="What should change?"
                      value={asking.value}
                      onChange={(e) => setAsking({ id: config.id, value: e.target.value })}
                      onKeyDown={(e) => e.key === "Escape" && setAsking(null)}
                      className={INPUT_CLASS}
                    />
                    <button
                      type="submit"
                      disabled={!asking.value.trim()}
                      className={`${ROW_BUTTON_CLASS} shrink-0`}
                    >
                      Send to chat
                    </button>
                    <button
                      type="button"
                      onClick={() => setAsking(null)}
                      className={`${ROW_BUTTON_CLASS} shrink-0`}
                    >
                      Cancel
                    </button>
                  </form>
                )}
                {editor && editingId === config.id && (
                  <div className="border-t border-[var(--border-main)] pt-3">{editor}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <ContextMenu menu={menu} onClose={closeMenu} />
    </div>
  );
}

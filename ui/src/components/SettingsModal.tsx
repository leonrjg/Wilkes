import { useState, useEffect, useRef } from "react";
import type { SearchApi } from "../services/api";
import type {
  ExternalMcpStatus,
  HttpApiStatus,
  LanSharingStatus,
  RemoteEmbeddingStatus,
  LiteratureProviderInfo,
  Settings,
} from "../lib/types";
import SemanticPanel from "./SemanticPanel";
import GenerationPanel from "./GenerationPanel";
import ImageAnalysisPanel from "./ImageAnalysisPanel";
import LovmSettingsPanel from "./LovmSettingsPanel";
import { useGenerationStore } from "../stores/useGenerationStore";
import { useReaderStore } from "../stores/useReaderStore";
import ChunkingPanel from "./ChunkingPanel";
import DataPanel from "./DataPanel";
import ExtensionsPanel from "./ExtensionsPanel";
import IntegrationsPanel from "./IntegrationsPanel";
import LogsPanel from "./LogsPanel";
import HttpRequestsPanel from "./HttpRequestsPanel";
import IndexActivityPanel from "./IndexActivityPanel";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { json } from "@codemirror/lang-json";
import { oneDark } from "@codemirror/theme-one-dark";
import { indentWithTab } from "@codemirror/commands";
import {Tool} from "react-feather";
import { isTauri } from "../services";
import type { AgentBackend, MetadataSourcePreference } from "../lib/types";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useChatStore } from "../stores/useChatStore";
import { useBrowserHold } from "../stores/useBrowserStore";

const CHAT_BACKENDS: { value: AgentBackend; label: string }[] = [
  { value: "ClaudeCode", label: "Claude Code" },
  { value: "Codex", label: "Codex" },
  { value: "Nanocoder", label: "Nanocoder" },
];

/** The sources a document's metadata can prefer: the two that are not literature
 *  providers, then every provider that can look a work up. A provider is
 *  listed because its manifest declares `lookup`, so one added tomorrow is on
 *  offer with no change here. The stored choice is always kept on the list,
 *  including one whose provider has since been removed, so the select never
 *  shows a value it does not hold. */
function metadataSources(
  providers: readonly LiteratureProviderInfo[],
  stored: MetadataSourcePreference,
): { value: MetadataSourcePreference; label: string }[] {
  const sources = [
    { value: "file", label: "File" },
    { value: "zotero", label: "Zotero" },
    ...providers
      .filter((provider) => provider.capabilities.lookup)
      .map((provider) => ({ value: provider.provider, label: provider.name })),
  ];
  return sources.some((source) => source.value === stored)
    ? sources
    : [...sources, { value: stored, label: stored }];
}

export type SettingsTab =
  | "interface"
  | "search"
  | "library"
  | "extensions"
  | "integrations"
  | "semantic-models"
  | "semantic-chunking"
  | "generation-chat"
  | "generation-models"
  | "lovm"
  | "servers"
  | "extraction-ocr"
  | "data"
  | "workers"
  | "http-requests"
  | "logs"
  | "technical";

interface SettingsTabDef {
  id: SettingsTab;
  label: string;
  accessibleLabel?: string;
  /** Words a search should find this tab by beyond its label and the
   *  headings and control labels on its page, which are searched as shown. */
  keywords?: string;
  desktopOnly?: boolean;
}

/** The sidebar, top to bottom: ungrouped tabs, then one titled group each. */
const SETTINGS_TAB_GROUPS: { title: string | null; tabs: SettingsTabDef[] }[] = [
  {
    title: null,
    tabs: [
      { id: "interface", label: "Interface", keywords: "appearance theme dark light" },
      { id: "search", label: "Search", keywords: "retrieval query" },
      { id: "library", label: "Library", keywords: "metadata download" },
      { id: "extensions", label: "Files", accessibleLabel: "Files and extensions", keywords: "extensions scanning" },
      { id: "integrations", label: "Integrations", keywords: "providers zotero" },
      { id: "servers", label: "Servers", accessibleLabel: "MCP and HTTP API servers", keywords: "mcp http api lan sharing remote", desktopOnly: true },
    ],
  },
  {
    title: "Semantic",
    tabs: [
      { id: "semantic-models", label: "Models", keywords: "embedding models semantic search embeddings vectors" },
      { id: "semantic-chunking", label: "Chunking", keywords: "chunks" },
    ],
  },
  {
    title: "Generation",
    tabs: [
      { id: "generation-chat", label: "Chat", keywords: "agent assistant instructions", desktopOnly: true },
      { id: "generation-models", label: "LLMs", keywords: "llm models generation language model summary" },
      { id: "lovm", label: "LOVM", accessibleLabel: "LOVM, the draft reader", keywords: "look over my shoulder reader draft editor writing assistant signals validation tiers brief voice" },
    ],
  },
  {
    title: "Extraction",
    tabs: [
      { id: "extraction-ocr", label: "OCR", accessibleLabel: "Optical character recognition", keywords: "images scanned text recognition" },
    ],
  },
  {
    title: "Advanced",
    tabs: [
      { id: "data", label: "Data", keywords: "storage index database" },
      { id: "workers", label: "Workers", keywords: "indexing activity" },
      { id: "logs", label: "Logs" },
      { id: "http-requests", label: "HTTP Requests", keywords: "network" },
      { id: "technical", label: "Raw config", accessibleLabel: "Raw settings JSON", keywords: "json editor" },
    ],
  },
];

/** Tabs whose label, group, keywords or page headings and control labels
 *  hold every word of `query`, in sidebar order. A page is read from the
 *  modal's own markup, so a setting added to a page is found with no change
 *  here; its rendered values (log lines, the JSON editor) are not searched. */
function settingsTabsMatching(query: string, panels: HTMLElement | null): Set<SettingsTab> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = new Set<SettingsTab>();
  for (const group of SETTINGS_TAB_GROUPS) {
    for (const tab of group.tabs) {
      const page = panels?.querySelector(`[data-settings-panel="${tab.id}"]`);
      const pageText = page
        ? Array.from(page.querySelectorAll("h3, h4, label, legend"), (node) => node.textContent ?? "").join(" ")
        : "";
      const haystack = [tab.label, tab.accessibleLabel, group.title, tab.keywords, pageText]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (words.every((word) => haystack.includes(word))) matches.add(tab.id);
    }
  }
  return matches;
}

interface SettingsModalProps {
  api: SearchApi;
  isOpen: boolean;
  onClose: () => void;
  directory: string;
  refreshSemanticReady: () => Promise<boolean>;
  onSettingsUpdate?: (patch: Partial<Settings>) => void;
  initialTab?: SettingsTab;
}

function TechnicalSettings({ api, onUpdate }: { api: SearchApi; onUpdate: (s: Settings) => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDark = useSettingsStore((state) => state.colorScheme) === "dark";

  useEffect(() => {
    let mounted = true;
    
    const init = async () => {
      try {
        const s = await api.getSettings();
        if (!mounted) return;
        
        // Clean up previous view
        if (viewRef.current) {
          viewRef.current.destroy();
          viewRef.current = null;
        }

        if (!containerRef.current) return;

        const content = JSON.stringify(s, null, 2);
        const extensions = [
          basicSetup,
          json(),
          keymap.of([indentWithTab]),
          EditorView.lineWrapping,
          EditorView.theme({
            "&": { height: "100%", fontSize: "12px" },
            ".cm-scroller": { overflow: "auto" }
          })
        ];
        if (isDark) extensions.push(oneDark);

        const state = EditorState.create({
          doc: content,
          extensions
        });

        const view = new EditorView({
          state,
          parent: containerRef.current
        });
        viewRef.current = view;
        setLoading(false);
      } catch (e: any) {
        if (mounted) {
          setError(`Failed to load settings: ${e.toString()}`);
          setLoading(false);
        }
      }
    };

    init();

    return () => {
      mounted = false;
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
    };
  }, [api, isDark]);

  useEffect(() => () => {
    if (savedTimer.current) clearTimeout(savedTimer.current);
  }, []);

  const handleSave = async () => {
    if (!viewRef.current) return;
    const content = viewRef.current.state.doc.toString();
    if (savedTimer.current) clearTimeout(savedTimer.current);
    setSaveState("saving");
    try {
      const parsed = JSON.parse(content);
      const updated = await api.updateSettings(parsed);
      onUpdate(updated);
      setError(null);
      setSaveState("saved");
      savedTimer.current = setTimeout(() => {
        savedTimer.current = null;
        setSaveState("idle");
      }, 2500);
    } catch (e: any) {
      console.error("Saving the raw settings failed:", e);
      setError(e.toString());
      setSaveState("idle");
    }
  };

  return (
    <div className="flex flex-col h-full gap-3">
      <div className="flex items-center justify-between">
        <h3 className="text-[10px] font-medium text-[var(--text-dim)] uppercase tracking-wider">Direct JSON Editor</h3>
        <span role="status" className="ml-auto mr-2 text-[10px] text-[var(--text-dim)]">
          {saveState === "saving" ? "Saving…" : saveState === "saved" ? "Settings saved" : ""}
        </span>
        <button
          onClick={handleSave}
          disabled={loading || saveState === "saving"}
          className="px-3 py-1 bg-[var(--accent-blue)] hover:bg-[var(--accent-blue-hover)] text-white text-[10px] font-bold uppercase tracking-wider rounded transition-colors disabled:opacity-50"
        >
          Apply Changes
        </button>
      </div>
      <div className="flex-1 border border-[var(--border-main)] rounded-lg overflow-hidden bg-[var(--bg-active)]/20 relative min-h-[300px]">
        {loading && (
          <div className="absolute inset-0 flex items-center justify-center bg-[var(--bg-app)]/50 z-10">
            <div className="w-5 h-5 border-2 border-[var(--accent-blue)] border-t-transparent rounded-full animate-spin" />
          </div>
        )}
        <div ref={containerRef} className="absolute inset-0" />
      </div>
      {error && (
        <div role="alert" className="p-2 bg-red-900/20 border border-red-900/50 rounded text-[10px] text-red-400 font-mono break-all whitespace-pre-wrap">
          {error}
        </div>
      )}
    </div>
  );
}

export default function SettingsModal({
  api,
  isOpen,
  onClose,
  directory,
  refreshSemanticReady,
  onSettingsUpdate,
  initialTab,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab ?? "interface");
  const [tabFilter, setTabFilter] = useState("");
  const panelsRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useBrowserHold(isOpen);

  useEffect(() => {
    if (isOpen && initialTab) {
      setActiveTab(initialTab);
      setTabFilter("");
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const otherDialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(
        (element) => element !== dialogRef.current && !element.closest(".hidden"),
      );
      if (otherDialogs.length > 0) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  const visibleTabGroups = SETTINGS_TAB_GROUPS.map((group) => ({
    ...group,
    tabs: group.tabs.filter((tab) => isTauri || !tab.desktopOnly),
  }));
  const matchingTabs = tabFilter.trim() ? settingsTabsMatching(tabFilter, panelsRef.current) : null;
  const shownTabGroups = visibleTabGroups
    .map((group) => ({
      ...group,
      tabs: matchingTabs ? group.tabs.filter((tab) => matchingTabs.has(tab.id)) : group.tabs,
    }))
    .filter((group) => group.tabs.length > 0);
  const firstShownTab = shownTabGroups[0]?.tabs[0]?.id ?? null;
  const changeTabFilter = (value: string) => {
    setTabFilter(value);
    if (!value.trim()) return;
    // The page in view follows the filter, so a search for a setting shows
    // it without a further click.
    const matches = settingsTabsMatching(value, panelsRef.current);
    if (matches.has(activeTab)) return;
    const first = visibleTabGroups.flatMap((group) => group.tabs).find((tab) => matches.has(tab.id));
    if (first) setActiveTab(first.id);
  };
  const chatBackendsLoaded = useChatStore((s) => s.backendsLoaded);
  const hasAvailableChatBackend = useChatStore((s) => s.hasAvailableBackend);
  const openChatPaneAndSend = useChatStore((s) => s.openPaneAndSend);
  const chatAvailable = isTauri && chatBackendsLoaded && hasAvailableChatBackend;
  /** Settings covers the window, so it closes for the chat to be seen. */
  const sendToChat = (message: string, opts?: { newSession?: boolean }) => {
    onClose();
    openChatPaneAndSend(message, { newPane: opts?.newSession }).catch((e) =>
      console.error("Sending an integration to the chat failed:", e),
    );
  };
  const [settings, setSettings] = useState<Settings | null>(null);
  const [literatureProviders, setLiteratureProviders] = useState<LiteratureProviderInfo[]>([]);
  const [maxDownloadMbDraft, setMaxDownloadMbDraft] = useState("");
  const [maxDownloadMbDirty, setMaxDownloadMbDirty] = useState(false);
  const [downloadSizeError, setDownloadSizeError] = useState<string | null>(null);
  const downloadSizeRevision = useRef(0);
  const [maxFileSizeMbDraft, setMaxFileSizeMbDraft] = useState("");
  const [maxFileSizeMbDirty, setMaxFileSizeMbDirty] = useState(false);
  const [fileSizeError, setFileSizeError] = useState<string | null>(null);
  const fileSizeRevision = useRef(0);
  const [customInstructionsDraft, setCustomInstructionsDraft] = useState("");
  const [externalMcpStatus, setExternalMcpStatus] = useState<ExternalMcpStatus | null>(null);
  const [externalMcpRequireToken, setExternalMcpRequireToken] = useState(false);
  const [externalMcpBindAddress, setExternalMcpBindAddress] = useState("127.0.0.1");
  const [externalMcpPort, setExternalMcpPort] = useState(39217);
  const [externalMcpBusy, setExternalMcpBusy] = useState(false);
  const [externalMcpError, setExternalMcpError] = useState<string | null>(null);
  const [httpApiStatus, setHttpApiStatus] = useState<HttpApiStatus | null>(null);
  const [httpApiBindAddress, setHttpApiBindAddress] = useState("127.0.0.1");
  const [httpApiPort, setHttpApiPort] = useState(2020);
  const [httpApiBusy, setHttpApiBusy] = useState(false);
  const [httpApiError, setHttpApiError] = useState<string | null>(null);
  const [lanSharingStatus, setLanSharingStatus] = useState<LanSharingStatus | null>(null);
  const [lanSharingBusy, setLanSharingBusy] = useState(false);
  const [lanSharingError, setLanSharingError] = useState<string | null>(null);
  const [remoteEmbeddingStatus, setRemoteEmbeddingStatus] = useState<RemoteEmbeddingStatus | null>(null);
  const [remoteEmbeddingAddress, setRemoteEmbeddingAddress] = useState("");
  const [remoteEmbeddingToken, setRemoteEmbeddingToken] = useState("");
  const [remoteEmbeddingBusy, setRemoteEmbeddingBusy] = useState(false);
  const [remoteEmbeddingError, setRemoteEmbeddingError] = useState<string | null>(null);
  // Bumped whenever the place embeddings run changes, so the model list below
  // is read again from there.
  const [remoteEmbeddingRevision, setRemoteEmbeddingRevision] = useState(0);
  // The modal stays mounted while hidden, so the semantic panel would keep
  // whatever model list it read first; opening Settings asks again.
  const [capabilitiesRevision, setCapabilitiesRevision] = useState(0);
  const customInstructionsSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settingsSaveQueue = useRef<Promise<void> | null>(null);
  const darkPagesRevision = useRef(0);
  const [darkPagesSaveError, setDarkPagesSaveError] = useState<string | null>(null);
  const generationReady = useGenerationStore((state) => state.ready);

  useEffect(() => {
    if (isOpen) {
      setCapabilitiesRevision((revision) => revision + 1);
      api.getSettings().then((nextSettings) => {
        setSettings(nextSettings);
        setMaxDownloadMbDraft(String(nextSettings.max_download_bytes / 1_000_000));
        setMaxDownloadMbDirty(false);
        setDownloadSizeError(null);
        setMaxFileSizeMbDraft(String(Math.round(nextSettings.max_file_size / (1024 * 1024))));
        setMaxFileSizeMbDirty(false);
        setFileSizeError(null);
        setCustomInstructionsDraft(nextSettings.chat_custom_instructions ?? "");
        setExternalMcpRequireToken(nextSettings.external_mcp?.require_token ?? false);
        setExternalMcpBindAddress(nextSettings.external_mcp?.bind_address ?? "127.0.0.1");
        setExternalMcpPort(nextSettings.external_mcp?.port ?? 39217);
        setHttpApiBindAddress(nextSettings.http_api?.bind_address ?? "127.0.0.1");
        setHttpApiPort(nextSettings.http_api?.port ?? 2020);
      }).catch(console.error);
      api.literatureProviders().then(setLiteratureProviders).catch(console.error);
      if (api.getExternalMcpStatus) {
        api.getExternalMcpStatus()
          .then((status) => {
            setExternalMcpStatus(status);
            setExternalMcpRequireToken(status.require_token);
            setExternalMcpBindAddress(status.bind_address);
            setExternalMcpPort(status.port);
            setExternalMcpError(status.error);
          })
          .catch((error) => setExternalMcpError(error.toString()));
      }
      if (api.getHttpApiStatus) {
        api.getHttpApiStatus()
          .then((status) => {
            setHttpApiStatus(status);
            setHttpApiBindAddress(status.bind_address);
            setHttpApiPort(status.port);
            setHttpApiError(status.error);
          })
          .catch((error) => setHttpApiError(error.toString()));
      }
      if (api.getLanSharingStatus) {
        api.getLanSharingStatus()
          .then((status) => {
            setLanSharingStatus(status);
            setLanSharingError(status.error);
          })
          .catch((error) => setLanSharingError(error.toString()));
      }
      if (api.getRemoteEmbeddingStatus) {
        api.getRemoteEmbeddingStatus()
          .then((status) => {
            setRemoteEmbeddingStatus(status);
            setRemoteEmbeddingAddress(status.address);
            setRemoteEmbeddingError(status.error);
          })
          .catch((error) => setRemoteEmbeddingError(error.toString()));
      }
    }
  }, [isOpen, api]);

  // An agent may save a manifest while this is open. The integrations held
  // here are what the next integrations write is made from, so they are read
  // again; every other setting and draft is left as it is.
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    api.onIntegrationsUpdated(() => {
      api.getSettings()
        .then((nextSettings) => {
          if (!active) return;
          setSettings((current) => current ? { ...current, integrations: nextSettings.integrations } : current);
        })
        .catch(console.error);
      api.literatureProviders().then(setLiteratureProviders).catch(console.error);
    }).then((u) => { if (active) unlisten = u; else u(); });
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [isOpen, api]);

  useEffect(() => () => {
    if (customInstructionsSaveTimer.current) {
      clearTimeout(customInstructionsSaveTimer.current);
    }
  }, []);

  useEffect(() => {
    if (settings && !maxFileSizeMbDirty) {
      setMaxFileSizeMbDraft(String(Math.round(settings.max_file_size / (1024 * 1024))));
    }
  }, [settings, maxFileSizeMbDirty]);

  useEffect(() => {
    if (settings && !maxDownloadMbDirty) {
      setMaxDownloadMbDraft(String(settings.max_download_bytes / 1_000_000));
    }
  }, [settings, maxDownloadMbDirty]);

  const handleUpdateSettings = (patch: Partial<Settings>): Promise<void> => {
    // How pages are darkened is previewed as it is dragged or switched, before
    // the save lands, so the reader behind the modal follows the control.
    const previewsDarkPages =
      patch.dark_mode_reading !== undefined ||
      patch.dark_mode_inversion !== undefined ||
      patch.dark_mode_dimming !== undefined;
    if (previewsDarkPages) {
      darkPagesRevision.current += 1;
      setDarkPagesSaveError(null);
      setSettings((current) => current ? { ...current, ...patch } : current);
      onSettingsUpdate?.(patch);
    }
    const revision = darkPagesRevision.current;

    const save = async () => {
      try {
        const newSettings = await api.updateSettings(patch);
        // A completed save must not move a slider that has since been dragged.
        setSettings((current) => revision === darkPagesRevision.current
          ? newSettings
          : {
              ...newSettings,
              dark_mode_reading: current?.dark_mode_reading,
              dark_mode_inversion: current?.dark_mode_inversion,
              dark_mode_dimming: current?.dark_mode_dimming,
            });
        if (!previewsDarkPages) onSettingsUpdate?.(patch);
        if (patch.generation) {
          void useGenerationStore.getState().refreshReady();
        }
        if (patch.reader) {
          void useReaderStore.getState().refreshReady();
        }
      } catch (e) {
        if (previewsDarkPages && revision === darkPagesRevision.current) {
          setDarkPagesSaveError("Could not save dark-mode reading. Adjust it to try again.");
        }
        console.error("Failed to update settings:", e);
        throw e;
      }
    };

    // Settings are persisted by read/merge/write: overlapping saves can lose
    // patches. Keep every modal edit in the same queue, including slider edits.
    const pending = settingsSaveQueue.current;
    const result = pending ? pending.then(save) : save();
    const settled = result.catch(() => {});
    settingsSaveQueue.current = settled;
    void settled.then(() => {
      if (settingsSaveQueue.current === settled) settingsSaveQueue.current = null;
    });
    return result;
  };

  const persistCustomInstructions = (value: string) => {
    if (customInstructionsSaveTimer.current) {
      clearTimeout(customInstructionsSaveTimer.current);
    }
    customInstructionsSaveTimer.current = null;
    void handleUpdateSettings({ chat_custom_instructions: value });
  };

  const persistMaxDownloadSize = async () => {
    if (!settings || !maxDownloadMbDirty) return;
    const revision = downloadSizeRevision.current;
    const megabytes = Number(maxDownloadMbDraft);
    const bytes = megabytes * 1_000_000;
    if (maxDownloadMbDraft.trim() === "" || !Number.isFinite(megabytes) ||
        megabytes <= 0 || !Number.isSafeInteger(bytes)) {
      setDownloadSizeError("Enter a download size greater than zero.");
      return;
    }
    try {
      if (bytes !== settings.max_download_bytes) {
        await handleUpdateSettings({ max_download_bytes: bytes });
      }
      if (revision === downloadSizeRevision.current) {
        setMaxDownloadMbDirty(false);
        setDownloadSizeError(null);
      }
    } catch {
      if (revision === downloadSizeRevision.current) {
        setDownloadSizeError("Could not save download size. Try again.");
      }
    }
  };

  const persistMaxFileSize = async () => {
    if (!settings || !maxFileSizeMbDirty) return;
    const revision = fileSizeRevision.current;
    const megabytes = Number(maxFileSizeMbDraft);
    const bytes = megabytes * 1024 * 1024;
    if (
      maxFileSizeMbDraft.trim() === "" ||
      !Number.isInteger(megabytes) ||
      megabytes < 0 ||
      !Number.isSafeInteger(bytes)
    ) {
      setFileSizeError("Enter a whole number of megabytes, or 0 for no limit.");
      return;
    }
    try {
      if (bytes !== settings.max_file_size) {
        await handleUpdateSettings({ max_file_size: bytes });
      }
      if (revision === fileSizeRevision.current) {
        setMaxFileSizeMbDraft(String(megabytes));
        setMaxFileSizeMbDirty(false);
        setFileSizeError(null);
      }
    } catch {
      if (revision === fileSizeRevision.current) {
        setFileSizeError("Could not save max file size. Try again.");
      }
    }
  };

  const handleCustomInstructionsChange = (value: string) => {
    setCustomInstructionsDraft(value);
    if (customInstructionsSaveTimer.current) {
      clearTimeout(customInstructionsSaveTimer.current);
    }
    customInstructionsSaveTimer.current = setTimeout(() => {
      customInstructionsSaveTimer.current = null;
      void handleUpdateSettings({ chat_custom_instructions: value });
    }, 300);
  };

  const configureExternalMcp = async (
    enabled: boolean,
    bindAddress = externalMcpBindAddress,
    port = externalMcpPort,
    requireToken = externalMcpRequireToken,
  ) => {
    if (!api.configureExternalMcp) return;
    setExternalMcpBusy(true);
    setExternalMcpError(null);
    try {
      const status = await api.configureExternalMcp(
        enabled,
        requireToken,
        bindAddress.trim(),
        port,
      );
      setExternalMcpStatus(status);
      setExternalMcpRequireToken(status.require_token);
      setExternalMcpBindAddress(status.bind_address);
      setExternalMcpPort(status.port);
      setSettings((current) => current ? {
        ...current,
        external_mcp: {
          enabled: status.enabled,
          require_token: status.require_token,
          bind_address: status.bind_address,
          port: status.port,
        },
      } : current);
      onSettingsUpdate?.({
        external_mcp: {
          enabled: status.enabled,
          require_token: status.require_token,
          bind_address: status.bind_address,
          port: status.port,
        },
      });
      setExternalMcpError(status.error);
    } catch (error: any) {
      setExternalMcpError(error.toString());
    } finally {
      setExternalMcpBusy(false);
    }
  };

  const configureHttpApi = async (
    enabled: boolean,
    bindAddress = httpApiBindAddress,
    port = httpApiPort,
    requireToken = httpApiStatus?.require_token ?? settings?.http_api?.require_token ?? false,
  ) => {
    if (!api.configureHttpApi) return;
    setHttpApiBusy(true);
    setHttpApiError(null);
    try {
      const status = await api.configureHttpApi(enabled, requireToken, bindAddress.trim(), port);
      setHttpApiStatus(status);
      setHttpApiBindAddress(status.bind_address);
      setHttpApiPort(status.port);
      const http_api = {
        enabled: status.enabled,
        require_token: status.require_token,
        bind_address: status.bind_address,
        port: status.port,
      };
      setSettings((current) => current ? { ...current, http_api } : current);
      onSettingsUpdate?.({ http_api });
      setHttpApiError(status.error);
    } catch (error: any) {
      setHttpApiError(error.toString());
    } finally {
      setHttpApiBusy(false);
    }
  };

  const rotateHttpApiToken = async () => {
    if (!api.rotateHttpApiToken) return;
    setHttpApiBusy(true);
    setHttpApiError(null);
    try {
      const status = await api.rotateHttpApiToken();
      setHttpApiStatus(status);
      setHttpApiError(status.error);
    } catch (error: any) {
      setHttpApiError(error.toString());
    } finally {
      setHttpApiBusy(false);
    }
  };

  /** `token`: what to store — the typed one by default, `""` to forget the
   *  stored one, `null` to keep it. */
  const configureRemoteEmbedding = async (
    enabled: boolean,
    token: string | null = remoteEmbeddingToken.trim() === "" ? null : remoteEmbeddingToken.trim(),
  ) => {
    if (!api.configureRemoteEmbedding) return;
    setRemoteEmbeddingBusy(true);
    setRemoteEmbeddingError(null);
    try {
      const status = await api.configureRemoteEmbedding(enabled, remoteEmbeddingAddress.trim(), token);
      setRemoteEmbeddingStatus(status);
      setRemoteEmbeddingAddress(status.address);
      setRemoteEmbeddingToken("");
      const remote_embedding = { enabled: status.enabled, address: status.address };
      setSettings((current) => current ? { ...current, remote_embedding } : current);
      onSettingsUpdate?.({ remote_embedding });
      setRemoteEmbeddingError(status.error);
      setRemoteEmbeddingRevision((revision) => revision + 1);
    } catch (error: any) {
      setRemoteEmbeddingError(error.toString());
    } finally {
      setRemoteEmbeddingBusy(false);
    }
  };

  const configureLanSharing = async (enabled: boolean) => {
    if (!api.configureLanSharing) return;
    setLanSharingBusy(true);
    setLanSharingError(null);
    try {
      const status = await api.configureLanSharing(enabled);
      setLanSharingStatus(status);
      const lan_sharing = { enabled: status.enabled };
      setSettings((current) => current ? { ...current, lan_sharing } : current);
      onSettingsUpdate?.({ lan_sharing });
      setLanSharingError(status.error);
    } catch (error: any) {
      setLanSharingError(error.toString());
    } finally {
      setLanSharingBusy(false);
    }
  };

  const rotateExternalMcpToken = async () => {
    if (!api.rotateExternalMcpToken) return;
    setExternalMcpBusy(true);
    setExternalMcpError(null);
    try {
      const status = await api.rotateExternalMcpToken();
      setExternalMcpStatus(status);
      setExternalMcpError(status.error);
    } catch (error: any) {
      setExternalMcpError(error.toString());
    } finally {
      setExternalMcpBusy(false);
    }
  };

  const copyExternalMcpText = async (text: string) => {
    try {
      await api.writeClipboard(text);
    } catch (error: any) {
      setExternalMcpError(`Could not copy to clipboard: ${error.toString()}`);
    }
  };

  const TabButton = ({
    id,
    label,
    accessibleLabel,
    indent = false,
  }: {
    id: SettingsTab;
    label: string;
    accessibleLabel?: string;
    indent?: boolean;
  }) => (
    <button
      aria-label={accessibleLabel}
      onClick={() => setActiveTab(id)}
      className={`px-3 py-1.5 rounded-lg text-sm text-left transition-colors ${
        indent ? "ml-2" : ""
      } ${
        activeTab === id
          ? "bg-[var(--bg-active)] text-[var(--text-main)] font-medium shadow-sm"
          : "text-[var(--text-muted)] hover:bg-[var(--bg-active)]/50 hover:text-[var(--text-main)]"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div
      className={`fixed inset-0 z-[100] flex items-center justify-center bg-black/60 pt-[max(1rem,var(--window-controls-height))] backdrop-blur-sm p-4${isOpen ? "" : " hidden"}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="bg-[var(--bg-app)] border border-[var(--border-main)] rounded-xl shadow-2xl w-full max-w-3xl h-[800px] max-h-[min(90vh,100%)] flex flex-col overflow-hidden animate-in fade-in zoom-in duration-200"
      >
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-[var(--border-main)]">
          <h2 className="text-base font-semibold text-[var(--text-main)] flex items-center gap-2">
            <span className="text-[var(--text-dim)] text-lg" aria-hidden="true"><Tool /></span> Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="text-[var(--text-dim)] hover:text-[var(--text-main)] transition-colors p-1"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        <div className="flex flex-1 overflow-hidden">
          {/* Sidebar */}
          <div className="w-44 shrink-0 border-r border-[var(--border-main)] bg-[var(--bg-sidebar)] p-2 flex flex-col gap-3 overflow-y-auto">
            <input
              type="search"
              aria-label="Search settings"
              placeholder="Search settings"
              value={tabFilter}
              onChange={(event) => changeTabFilter(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && firstShownTab) {
                  event.preventDefault();
                  setActiveTab(firstShownTab);
                } else if (event.key === "Escape" && tabFilter) {
                  event.preventDefault();
                  event.stopPropagation();
                  setTabFilter("");
                }
              }}
              className="shrink-0 w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded-md px-2 py-1 text-xs text-[var(--text-main)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
            />
            {shownTabGroups.map((group) => (
              <div key={group.title ?? ""} className="flex flex-col gap-0.5 shrink-0">
                {group.title && (
                  <span className="px-3 py-1 text-[10px] font-bold text-[var(--text-dim)] uppercase tracking-wider">{group.title}</span>
                )}
                {group.tabs.map((tab) => (
                  <TabButton
                    key={tab.id}
                    id={tab.id}
                    label={tab.label}
                    accessibleLabel={tab.accessibleLabel}
                    indent={group.title !== null}
                  />
                ))}
              </div>
            ))}
            {shownTabGroups.length === 0 && (
              <p role="status" className="px-3 text-xs text-[var(--text-dim)]">No settings match “{tabFilter.trim()}”.</p>
            )}
          </div>

          {/* Flowing tabs grow with their content so the scroll container's
              bottom padding follows the last control. Logs and the editor
              fill the viewport and manage their own internal scrolling. */}
          <div ref={panelsRef} className="flex-1 overflow-y-auto p-4 pb-12 bg-[var(--bg-app)] relative">
            <div data-settings-panel="interface" className={activeTab === "interface" ? "block min-h-full" : "hidden"}>
              {settings && (
                <div className="space-y-4">
                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Appearance</h3>
                    <div className="space-y-3">
                      <div className="flex p-0.5 bg-[var(--bg-active)] rounded-lg w-fit">
                        {(["System", "Light", "Dark"] as const).map((t) => (
                          <button
                            key={t}
                            type="button"
                            onClick={() => handleUpdateSettings({ theme: t })}
                            className={`px-3 py-1 rounded-md text-xs transition-all ${
                              settings.theme === t
                                ? "bg-[var(--bg-app)] text-[var(--text-main)] shadow-sm"
                                : "text-[var(--text-dim)] hover:text-[var(--text-muted)]"
                            }`}
                          >
                            {t}
                          </button>
                        ))}
                      </div>
                      <div className="space-y-2">
                        <div className="flex justify-between items-baseline">
                          <span id="dark-mode-reading-label" className="text-xs text-[var(--text-muted)]">
                            Dark-mode reading
                          </span>
                          <p className="text-[10px] text-[var(--text-dim)] italic">How light pages are darkened</p>
                        </div>
                        <div
                          role="radiogroup"
                          aria-labelledby="dark-mode-reading-label"
                          className="flex p-0.5 bg-[var(--bg-active)] rounded-lg w-fit"
                        >
                          {([["Invert", "Invert colors"], ["Dim", "Dim"]] as const).map(([mode, label]) => {
                            const checked = (settings.dark_mode_reading ?? "Invert") === mode;
                            return (
                              <button
                                key={mode}
                                type="button"
                                role="radio"
                                aria-checked={checked}
                                onClick={() => {
                                  void handleUpdateSettings({ dark_mode_reading: mode }).catch(() => {});
                                }}
                                className={`px-3 py-1 rounded-md text-xs transition-all ${
                                  checked
                                    ? "bg-[var(--bg-app)] text-[var(--text-main)] shadow-sm"
                                    : "text-[var(--text-dim)] hover:text-[var(--text-muted)]"
                                }`}
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                        {(settings.dark_mode_reading ?? "Invert") === "Invert" ? (
                          <div className="space-y-1">
                            <div className="flex justify-between items-baseline">
                              <label htmlFor="dark-mode-inversion" className="text-xs text-[var(--text-muted)]">
                                Dark-mode color inversion
                              </label>
                              <output htmlFor="dark-mode-inversion" className="text-xs text-[var(--text-dim)]">
                                {settings.dark_mode_inversion ?? 90}%
                              </output>
                            </div>
                            <input
                              id="dark-mode-inversion"
                              type="range"
                              min="0"
                              max="100"
                              step="1"
                              value={settings.dark_mode_inversion ?? 90}
                              onChange={(e) => {
                                void handleUpdateSettings({ dark_mode_inversion: Number(e.target.value) }).catch(() => {});
                              }}
                              className="w-full accent-[var(--accent-blue)]"
                            />
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <div className="flex justify-between items-baseline">
                              <label htmlFor="dark-mode-dimming" className="text-xs text-[var(--text-muted)]">
                                Dark-mode dimming
                              </label>
                              <output htmlFor="dark-mode-dimming" className="text-xs text-[var(--text-dim)]">
                                {settings.dark_mode_dimming ?? 50}%
                              </output>
                            </div>
                            <input
                              id="dark-mode-dimming"
                              type="range"
                              min="0"
                              max="100"
                              step="1"
                              value={settings.dark_mode_dimming ?? 50}
                              onChange={(e) => {
                                void handleUpdateSettings({ dark_mode_dimming: Number(e.target.value) }).catch(() => {});
                              }}
                              className="w-full accent-[var(--accent-blue)]"
                            />
                          </div>
                        )}
                        {darkPagesSaveError && (
                          <p role="alert" className="text-xs text-[var(--accent-red)]">{darkPagesSaveError}</p>
                        )}
                      </div>
                    </div>
                  </section>

                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">File list</h3>
                    <div className="space-y-3">
                      <label className="flex items-start gap-2.5 cursor-pointer group">
                        <input
                          type="checkbox"
                          aria-label="Show folders in file list"
                          checked={settings.file_tree_enabled ?? false}
                          onChange={(e) => handleUpdateSettings({ file_tree_enabled: e.target.checked })}
                          className="mt-0.5 w-3.5 h-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-[var(--bg-app)]"
                        />
                        <span className="flex flex-col">
                          <span className="text-xs text-[var(--text-main)] group-hover:text-[var(--text-main)] transition-colors">Show folders in file list</span>
                          <span className="text-[10px] text-[var(--text-dim)] italic">Groups files by folder and enables drag-and-drop moves between them</span>
                        </span>
                      </label>
                    </div>
                  </section>

                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Editor</h3>
                    <label className="flex items-start gap-2.5 cursor-pointer group">
                      <input
                        type="checkbox"
                        aria-label="Show line numbers in the editor"
                        checked={settings.editor_line_numbers}
                        onChange={(e) => handleUpdateSettings({ editor_line_numbers: e.target.checked })}
                        className="mt-0.5 w-3.5 h-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-[var(--bg-app)]"
                      />
                      <span className="flex flex-col">
                        <span className="text-xs text-[var(--text-main)] group-hover:text-[var(--text-main)] transition-colors">Show line numbers in the editor</span>
                        <span className="text-[10px] text-[var(--text-dim)] italic">The gutter beside documents opened for editing</span>
                      </span>
                    </label>
                  </section>

                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Reader</h3>
                    <div className="space-y-3">
                      <div className="space-y-1">
                        <div className="flex justify-between items-baseline">
                          <label htmlFor="pdf-auto-zoom-target" className="text-xs text-[var(--text-muted)]">
                            PDF auto-zoom target (px)
                          </label>
                          <p className="text-[10px] text-[var(--text-dim)] italic">Body-text height</p>
                        </div>
                        <input
                          id="pdf-auto-zoom-target"
                          type="number"
                          min={1}
                          step={0.5}
                          value={settings.pdf_auto_zoom_target_px}
                          onChange={(e) => {
                            const value = Number(e.target.value);
                            if (value > 0) {
                              handleUpdateSettings({ pdf_auto_zoom_target_px: value });
                            }
                          }}
                          className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
                        />
                      </div>
                    </div>
                  </section>

                  {isTauri && (
                    <section>
                      <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Links</h3>
                      <label className="flex items-start gap-2.5 cursor-pointer group">
                        <input
                          type="checkbox"
                          aria-label="Open web links in Wilkes"
                          checked={settings.open_links_in_app}
                          onChange={(e) => handleUpdateSettings({ open_links_in_app: e.target.checked })}
                          className="mt-0.5 w-3.5 h-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-[var(--bg-app)]"
                        />
                        <span className="flex flex-col">
                          <span className="text-xs text-[var(--text-main)] group-hover:text-[var(--text-main)] transition-colors">Open web links in Wilkes</span>
                          <span className="text-[10px] text-[var(--text-dim)] italic">Shows them in a browser pane beside the document instead of your system browser</span>
                        </span>
                      </label>
                    </section>
                  )}
                </div>
              )}
            </div>

            <div data-settings-panel="search" className={activeTab === "search" ? "block min-h-full" : "hidden"}>
              {settings && (
                <div className="space-y-4">
                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Results</h3>
                    <div className="space-y-3">
                      <div className="space-y-1">
                        <div className="flex justify-between items-baseline">
                          <label htmlFor="max-results" className="text-xs text-[var(--text-muted)]">Max results</label>
                          <p className="text-[10px] text-[var(--text-dim)] italic">0 = unlimited</p>
                        </div>
                        <input
                          id="max-results"
                          type="number"
                          min={0}
                          value={settings.max_results}
                          onChange={(e) => handleUpdateSettings({ max_results: parseInt(e.target.value) || 0 })}
                          className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
                        />
                      </div>
                    </div>
                  </section>

                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Exact search</h3>
                    <div className="space-y-3">
                      <label className="flex items-start gap-2.5 cursor-pointer group">
                        <input
                          type="checkbox"
                          checked={settings.grep_use_index}
                          onChange={(e) => handleUpdateSettings({ grep_use_index: e.target.checked })}
                          className="mt-0.5 w-3.5 h-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-[var(--bg-app)]"
                        />
                        <span className="flex flex-col">
                          <span className="text-xs text-[var(--text-main)] group-hover:text-[var(--text-main)] transition-colors">Use index for exact search</span>
                          <span className="text-[10px] text-[var(--text-dim)] italic">Keep every document's text in the background, embedded or not, so exact search does not re-read PDFs.</span>
                        </span>
                      </label>
                    </div>
                  </section>

                  {(() => {
                    const retrieval = settings.retrieval ?? {
                      hyde: { enabled: false, hypotheticals: 1, include_query: true },
                      pseudo_relevance_feedback: { enabled: false, feedback_docs: 5, alpha: 1, beta: 0.5 },
                    };
                    const hyde = retrieval.hyde;
                    const prf = retrieval.pseudo_relevance_feedback;
                    const canToggleHyde = generationReady || hyde.enabled;
                    const updateRetrieval = (patch: Partial<typeof retrieval>) =>
                      handleUpdateSettings({ retrieval: { ...retrieval, ...patch } });
                    const numberBox =
                      "w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors";

                    return (
                      <section>
                        <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-1 uppercase tracking-wider">Query enhancement</h3>
                        <p className="text-[10px] text-[var(--text-dim)] italic mb-2.5">
                          Reshapes the query vector before semantic search. No effect on exact (grep) search.
                        </p>
                        <div className="space-y-4">
                          {/* HyDE */}
                          <div className="space-y-2">
                            <label
                              className={`flex items-center gap-2.5 group ${canToggleHyde ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}
                            >
                              <input
                                type="checkbox"
                                checked={hyde.enabled}
                                disabled={!canToggleHyde}
                                onChange={(e) => updateRetrieval({ hyde: { ...hyde, enabled: e.target.checked } })}
                                className="w-3.5 h-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-[var(--bg-app)]"
                              />
                              <span className="text-xs text-[var(--text-main)]">
                                HyDE (hypothetical document embeddings)
                              </span>
                            </label>
                            <p className="text-[10px] text-[var(--text-dim)] italic pl-6">
                              {generationReady
                                ? "Searches with the embedding of an LLM-generated answer, adding generation latency to each search."
                                : "Requires a generation model — enable and download one under Generation → LLMs."}
                            </p>
                            {hyde.enabled && generationReady && (
                              <div className="pl-6 space-y-2">
                                <div className="space-y-1">
                                  <div className="flex justify-between items-baseline">
                                    <label className="text-xs text-[var(--text-muted)]">Hypothetical passages</label>
                                    <p className="text-[10px] text-[var(--text-dim)] italic">More = broader, slower</p>
                                  </div>
                                  <input
                                    type="number"
                                    min={1}
                                    max={5}
                                    value={hyde.hypotheticals}
                                    onChange={(e) =>
                                      updateRetrieval({
                                        hyde: { ...hyde, hypotheticals: Math.max(1, parseInt(e.target.value) || 1) },
                                      })
                                    }
                                    className={numberBox}
                                  />
                                </div>
                                <label className="flex items-center gap-2.5 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={hyde.include_query}
                                    onChange={(e) => updateRetrieval({ hyde: { ...hyde, include_query: e.target.checked } })}
                                    className="w-3.5 h-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-[var(--bg-app)]"
                                  />
                                  <span className="text-xs text-[var(--text-muted)]">Blend with the original query vector</span>
                                </label>
                              </div>
                            )}
                          </div>

                          {/* Pseudo-relevance feedback */}
                          <div className="space-y-2">
                            <label className="flex items-center gap-2.5 cursor-pointer group">
                              <input
                                type="checkbox"
                                checked={prf.enabled}
                                onChange={(e) =>
                                  updateRetrieval({ pseudo_relevance_feedback: { ...prf, enabled: e.target.checked } })
                                }
                                className="w-3.5 h-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-[var(--bg-app)]"
                              />
                              <span className="text-xs text-[var(--text-main)]">Pseudo-relevance feedback (Rocchio)</span>
                            </label>
                            <p className="text-[10px] text-[var(--text-dim)] italic pl-6">
                              Folds the top initial hits back into the query and searches again. No generation model needed.
                            </p>
                            {prf.enabled && (
                              <div className="pl-6 grid grid-cols-3 gap-2">
                                <div className="space-y-1">
                                  <label className="text-[10px] text-[var(--text-muted)]">Feedback docs</label>
                                  <input
                                    type="number"
                                    min={1}
                                    value={prf.feedback_docs}
                                    onChange={(e) =>
                                      updateRetrieval({
                                        pseudo_relevance_feedback: {
                                          ...prf,
                                          feedback_docs: Math.max(1, parseInt(e.target.value) || 1),
                                        },
                                      })
                                    }
                                    className={numberBox}
                                  />
                                </div>
                                <div className="space-y-1">
                                  <label className="text-[10px] text-[var(--text-muted)]">α (query)</label>
                                  <input
                                    type="number"
                                    min={0}
                                    step={0.1}
                                    value={prf.alpha}
                                    onChange={(e) =>
                                      updateRetrieval({
                                        pseudo_relevance_feedback: { ...prf, alpha: Math.max(0, Number(e.target.value)) },
                                      })
                                    }
                                    className={numberBox}
                                  />
                                </div>
                                <div className="space-y-1">
                                  <label className="text-[10px] text-[var(--text-muted)]">β (feedback)</label>
                                  <input
                                    type="number"
                                    min={0}
                                    step={0.1}
                                    value={prf.beta}
                                    onChange={(e) =>
                                      updateRetrieval({
                                        pseudo_relevance_feedback: { ...prf, beta: Math.max(0, Number(e.target.value)) },
                                      })
                                    }
                                    className={numberBox}
                                  />
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      </section>
                    );
                  })()}
                </div>
              )}
            </div>

            <div data-settings-panel="library" className={activeTab === "library" ? "block min-h-full" : "hidden"}>
              {settings && (
                <div className="space-y-4">
                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Metadata</h3>
                    <div className="space-y-3">
                      <div className="space-y-1">
                        <div className="flex justify-between items-baseline">
                          <label htmlFor="primary-metadata-source" className="text-xs text-[var(--text-muted)]">Primary metadata source</label>
                          <p className="text-[10px] text-[var(--text-dim)] italic">Displayed first</p>
                        </div>
                        <select
                          id="primary-metadata-source"
                          value={settings.primary_metadata_source ?? "zotero"}
                          onChange={(e) =>
                            handleUpdateSettings({
                              primary_metadata_source: e.target.value as MetadataSourcePreference,
                            })
                          }
                          className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
                        >
                          {metadataSources(
                            literatureProviders,
                            settings.primary_metadata_source ?? "zotero",
                          ).map((source) => (
                            <option key={source.value} value={source.value}>
                              {source.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </section>

                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Downloads</h3>
                    <div className="space-y-3">
                      <div className="space-y-1">
                        <div className="flex justify-between items-baseline">
                          <label htmlFor="max-download-size-mb" className="text-xs text-[var(--text-muted)]">Maximum download size (MB)</label>
                          <p className="text-[10px] text-[var(--text-dim)] italic">Larger files are refused</p>
                        </div>
                        <input
                          id="max-download-size-mb"
                          type="number"
                          min={0.000001}
                          step="any"
                          value={maxDownloadMbDraft}
                          onChange={(e) => {
                            downloadSizeRevision.current += 1;
                            setMaxDownloadMbDraft(e.target.value);
                            setMaxDownloadMbDirty(true);
                            setDownloadSizeError(null);
                          }}
                          onBlur={() => void persistMaxDownloadSize()}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                          aria-invalid={!!downloadSizeError}
                          aria-describedby={downloadSizeError ? "download-size-error" : undefined}
                          className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
                        />
                        {downloadSizeError && <p id="download-size-error" role="alert" className="text-xs text-red-400">{downloadSizeError}</p>}
                      </div>
                    </div>
                  </section>
                </div>
              )}
            </div>

            <div data-settings-panel="extensions" className={activeTab === "extensions" ? "block min-h-full" : "hidden"}>
              {settings && (
                <div className="space-y-4">
                  <section className="px-1">
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Scanning</h3>
                    <div className="space-y-3">
                      <label className="flex items-center gap-2.5 cursor-pointer group">
                        <input
                          type="checkbox"
                          checked={settings.respect_gitignore}
                          onChange={(e) => handleUpdateSettings({ respect_gitignore: e.target.checked })}
                          className="w-3.5 h-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-[var(--bg-app)]"
                        />
                        <span className="text-xs text-[var(--text-main)] group-hover:text-[var(--text-main)] transition-colors">Respect .gitignore files</span>
                      </label>
                      <div className="space-y-1">
                        <div className="flex justify-between items-baseline">
                          <label htmlFor="max-file-size-mb" className="text-xs text-[var(--text-muted)]">Max file size (MB)</label>
                          <p className="text-[10px] text-[var(--text-dim)] italic">Skip larger files · 0 for no limit</p>
                        </div>
                        <input
                          id="max-file-size-mb"
                          type="number"
                          min={0}
                          step={1}
                          value={maxFileSizeMbDraft}
                          onChange={(e) => {
                            fileSizeRevision.current += 1;
                            setMaxFileSizeMbDraft(e.target.value);
                            setMaxFileSizeMbDirty(true);
                            setFileSizeError(null);
                          }}
                          onBlur={() => void persistMaxFileSize()}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                          aria-invalid={!!fileSizeError}
                          aria-describedby={fileSizeError ? "max-file-size-error" : undefined}
                          className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
                        />
                        {fileSizeError && <p id="max-file-size-error" role="alert" className="text-xs text-red-400">{fileSizeError}</p>}
                      </div>
                    </div>
                  </section>
                  <ExtensionsPanel settings={settings} onUpdate={handleUpdateSettings} />
                </div>
              )}
            </div>

            <div data-settings-panel="generation-chat" className={activeTab === "generation-chat" ? "block min-h-full" : "hidden"}>
              {settings && isTauri && (
                <div className="space-y-4">
                  <section>
                    <h3 className="text-[10px] font-medium text-[var(--text-dim)] mb-2 uppercase tracking-wider">Chat</h3>
                    <div className="space-y-3">
                      <div className="space-y-1">
                        <div className="flex justify-between items-baseline">
                          <label className="text-xs text-[var(--text-muted)]">Default chat agent</label>
                          <p className="text-[10px] text-[var(--text-dim)] italic">Ask the documents pane</p>
                        </div>
                        <select
                          value={settings.chat_backend ?? "ClaudeCode"}
                          onChange={(e) =>
                            handleUpdateSettings({ chat_backend: e.target.value as AgentBackend })
                          }
                          className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
                        >
                          {CHAT_BACKENDS.map((b) => (
                            <option key={b.value} value={b.value}>
                              {b.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <div className="flex justify-between items-baseline">
                          <label htmlFor="chat-custom-instructions" className="text-xs text-[var(--text-muted)]">
                            Custom instructions
                          </label>
                          <p className="text-[10px] text-[var(--text-dim)] italic">Applied to every chat turn</p>
                        </div>
                        <textarea
                          id="chat-custom-instructions"
                          value={customInstructionsDraft}
                          onChange={(e) => handleCustomInstructionsChange(e.target.value)}
                          onBlur={(e) => persistCustomInstructions(e.target.value)}
                          placeholder="e.g. Keep answers concise and include page references."
                          rows={5}
                          className="w-full resize-y bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
                        />
                      </div>
                    </div>
                  </section>
                </div>
              )}
            </div>


            <div data-settings-panel="integrations" className={activeTab === "integrations" ? "block min-h-full" : "hidden"}>
              {settings && (
                <IntegrationsPanel
                  api={api}
                  settings={settings}
                  onUpdate={handleUpdateSettings}
                  onSendToChat={chatAvailable ? sendToChat : undefined}
                />
              )}
            </div>

            <div data-settings-panel="semantic-models" className={activeTab === "semantic-models" ? "block min-h-full" : "hidden"}>
              {isTauri && api.configureRemoteEmbedding && (
                <section className="mb-4 pb-4 border-b border-[var(--border-main)]">
                  <div className="flex items-center justify-between mb-2">
                    <div>
                      <h3 className="text-[10px] font-medium text-[var(--text-dim)] uppercase tracking-wider">
                        Where embeddings run
                      </h3>
                      <p className="text-[10px] text-[var(--text-dim)] mt-1">
                        Use another Wilkes&apos;s computer to embed. The library and its index stay here.
                      </p>
                    </div>
                    <span className="text-[10px] font-medium text-[var(--text-dim)]">
                      {remoteEmbeddingStatus?.enabled ? "On another Wilkes" : "On this computer"}
                    </span>
                  </div>

                  <div className="space-y-3">
                    <label className="flex items-center gap-2.5 cursor-pointer">
                      <input
                        type="checkbox"
                        aria-label="Embed on another Wilkes"
                        checked={remoteEmbeddingStatus?.enabled ?? settings?.remote_embedding?.enabled ?? false}
                        disabled={
                          remoteEmbeddingBusy
                          || (!(remoteEmbeddingStatus?.enabled ?? false) && remoteEmbeddingAddress.trim().length === 0)
                        }
                        onChange={(event) => void configureRemoteEmbedding(event.target.checked)}
                        className="w-3.5 h-3.5 accent-[var(--accent-blue)]"
                      />
                      <span className="text-xs text-[var(--text-muted)]">Embed on another Wilkes</span>
                    </label>

                    <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)_auto] items-end gap-2">
                      <label className="space-y-1">
                        <span className="text-xs text-[var(--text-muted)]">Its HTTP API</span>
                        <input
                          aria-label="Embedding host address"
                          type="text"
                          value={remoteEmbeddingAddress}
                          disabled={remoteEmbeddingBusy}
                          spellCheck={false}
                          onChange={(event) => setRemoteEmbeddingAddress(event.target.value)}
                          placeholder="http://192.168.1.20:2020"
                          className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs font-mono text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)]"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-xs text-[var(--text-muted)]">Token</span>
                        <input
                          aria-label="Embedding host token"
                          type="password"
                          value={remoteEmbeddingToken}
                          disabled={remoteEmbeddingBusy}
                          autoComplete="off"
                          onChange={(event) => setRemoteEmbeddingToken(event.target.value)}
                          placeholder={remoteEmbeddingStatus?.has_token ? "Stored" : "If it requires one"}
                          className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs font-mono text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)]"
                        />
                      </label>
                      <button
                        type="button"
                        aria-label="Apply embedding host settings"
                        disabled={remoteEmbeddingBusy || remoteEmbeddingAddress.trim().length === 0}
                        onClick={() => void configureRemoteEmbedding(
                          remoteEmbeddingStatus?.enabled ?? settings?.remote_embedding?.enabled ?? false,
                        )}
                        className="px-3 py-1.5 text-xs rounded border border-[var(--border-main)] bg-[var(--bg-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      >
                        Apply
                      </button>
                    </div>

                    {remoteEmbeddingStatus?.has_token && (
                      <button
                        type="button"
                        disabled={remoteEmbeddingBusy}
                        onClick={() => void configureRemoteEmbedding(remoteEmbeddingStatus.enabled, "")}
                        className="px-2.5 py-1 text-[10px] rounded border border-red-900/50 text-red-400 hover:bg-red-900/20 disabled:opacity-50"
                      >
                        Forget token
                      </button>
                    )}

                    <p className="text-[10px] text-[var(--text-dim)]">
                      The other Wilkes serves its HTTP API on an address this computer can reach.
                      Models download there, not here. While it cannot be reached, semantic search
                      and indexing stop; nothing moves back to this computer on its own.
                    </p>

                    {remoteEmbeddingError && (
                      <div role="alert" className="p-2 bg-red-900/20 border border-red-900/50 rounded text-[10px] text-red-400 break-all">
                        {remoteEmbeddingError}
                      </div>
                    )}
                  </div>
                </section>
              )}
              <SemanticPanel
                key={remoteEmbeddingRevision}
                api={api}
                directory={directory}
                refreshSemanticReady={refreshSemanticReady}
                capabilitiesRevision={capabilitiesRevision}
              />
            </div>

            <div data-settings-panel="generation-models" className={activeTab === "generation-models" ? "block min-h-full" : "hidden"}>
              {settings && (
                <GenerationPanel
                  api={api}
                  settings={settings}
                  onUpdateSettings={handleUpdateSettings}
                />
              )}
            </div>

            <div data-settings-panel="lovm" className={activeTab === "lovm" ? "block min-h-full" : "hidden"}>
              {settings && (
                <LovmSettingsPanel
                  api={api}
                  settings={settings}
                  onUpdateSettings={handleUpdateSettings}
                  visible={isOpen && activeTab === "lovm"}
                />
              )}
            </div>

            {/* Both listeners serve Wilkes to other programs; neither is a
                property of the chat agent they used to be filed under. */}
            <div data-settings-panel="servers" className={activeTab === "servers" ? "block min-h-full" : "hidden"}>
              {settings && isTauri && (
                <div className="space-y-4">
                  <section>
                    <div className="flex items-center justify-between mb-2">
                      <div>
                        <h3 className="text-[10px] font-medium text-[var(--text-dim)] uppercase tracking-wider">
                          External MCP
                        </h3>
                        <p className="text-[10px] text-[var(--text-dim)] mt-1">
                          Available to Claude Code and Codex sessions while Wilkes is running.
                        </p>
                      </div>
                      <span className={`text-[10px] font-medium ${
                        externalMcpStatus?.running ? "text-emerald-500" : "text-[var(--text-dim)]"
                      }`}>
                        {externalMcpStatus?.running ? "Listening" : "Stopped"}
                      </span>
                    </div>

                    <div className="space-y-3">
                      <label className="flex items-center gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label="Serve MCP for external clients"
                          checked={externalMcpStatus?.enabled ?? settings.external_mcp?.enabled ?? false}
                          disabled={externalMcpBusy}
                          onChange={(event) => void configureExternalMcp(event.target.checked)}
                          className="w-3.5 h-3.5 accent-[var(--accent-blue)]"
                        />
                        <span className="text-xs text-[var(--text-muted)]">
                          Serve MCP for external clients
                        </span>
                      </label>

                      <label className="flex items-center gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label="Require bearer token"
                          checked={externalMcpRequireToken}
                          disabled={externalMcpBusy}
                          onChange={(event) => void configureExternalMcp(
                            externalMcpStatus?.enabled ?? settings.external_mcp?.enabled ?? false,
                            externalMcpBindAddress,
                            externalMcpPort,
                            event.target.checked,
                          )}
                          className="w-3.5 h-3.5 accent-[var(--accent-blue)]"
                        />
                        <span className="text-xs text-[var(--text-muted)]">
                          Require bearer token
                        </span>
                      </label>

                      <div className="grid grid-cols-[minmax(0,2fr)_minmax(6rem,1fr)_auto] items-end gap-2">
                        <label className="space-y-1">
                          <span className="text-xs text-[var(--text-muted)]">Bind address</span>
                          <input
                            aria-label="External MCP bind address"
                            type="text"
                            value={externalMcpBindAddress}
                            disabled={externalMcpBusy}
                            spellCheck={false}
                            onChange={(event) => setExternalMcpBindAddress(event.target.value)}
                            placeholder="127.0.0.1"
                            className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs font-mono text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)]"
                          />
                        </label>
                        <label className="flex-1 space-y-1">
                          <span className="text-xs text-[var(--text-muted)]">Port</span>
                          <input
                            aria-label="External MCP port"
                            type="number"
                            min={1}
                            max={65535}
                            value={externalMcpPort}
                            disabled={externalMcpBusy}
                            onChange={(event) => setExternalMcpPort(Number(event.target.value))}
                            className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)]"
                          />
                        </label>
                        <button
                          type="button"
                          disabled={
                            externalMcpBusy
                            || externalMcpBindAddress.trim().length === 0
                            || externalMcpPort < 1
                            || externalMcpPort > 65535
                          }
                          onClick={() => void configureExternalMcp(
                            externalMcpStatus?.enabled ?? settings.external_mcp?.enabled ?? false,
                            externalMcpBindAddress,
                            externalMcpPort,
                            externalMcpRequireToken,
                          )}
                          className="px-3 py-1.5 text-xs rounded border border-[var(--border-main)] bg-[var(--bg-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        >
                          Apply
                        </button>
                      </div>

                      {externalMcpBindAddress.trim() !== "::1" && !externalMcpBindAddress.trim().startsWith("127.") && (
                        <div role="status" className="p-2 bg-[var(--accent-amber-muted)] border border-[var(--accent-amber-border)] rounded text-[10px] text-[var(--accent-amber)]">
                          {externalMcpRequireToken
                            ? "A non-loopback address exposes Wilkes MCP to the network. Keep the bearer token private and use host firewall rules where appropriate."
                            : "A non-loopback address exposes Wilkes MCP without authentication. Anyone who can reach this address can use its tools; use host firewall rules to restrict access."}
                          {(externalMcpBindAddress.trim() === "0.0.0.0" || externalMcpBindAddress.trim() === "::") && (
                            <> Wildcard addresses listen on all interfaces; remote clients must replace the wildcard in the copied endpoint with this machine&apos;s reachable address.</>
                          )}
                        </div>
                      )}

                      {externalMcpStatus?.running && externalMcpStatus.url && (
                        <div className="space-y-2 rounded border border-[var(--border-main)] bg-[var(--bg-active)]/30 p-2.5">
                          <div>
                            <p className="text-[10px] text-[var(--text-dim)] mb-1">Endpoint</p>
                            <button
                              type="button"
                              onClick={() => void copyExternalMcpText(externalMcpStatus.url!)}
                              className="w-full text-left text-[10px] font-mono break-all text-[var(--text-main)] hover:text-[var(--accent-blue)]"
                              title="Copy endpoint"
                            >
                              {externalMcpStatus.url}
                            </button>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {externalMcpStatus.require_token && externalMcpStatus.token && (
                              <button
                                type="button"
                                onClick={() => void copyExternalMcpText(externalMcpStatus.token!)}
                                className="px-2.5 py-1 text-[10px] rounded border border-[var(--border-main)] hover:bg-[var(--bg-hover)]"
                              >
                                Copy token
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void copyExternalMcpText(
                                externalMcpStatus.require_token && externalMcpStatus.token
                                  ? `claude mcp add --transport http --scope user --header "Authorization: Bearer ${externalMcpStatus.token}" wilkes ${externalMcpStatus.url}`
                                  : `claude mcp add --transport http --scope user wilkes ${externalMcpStatus.url}`,
                              )}
                              className="px-2.5 py-1 text-[10px] rounded border border-[var(--border-main)] hover:bg-[var(--bg-hover)]"
                            >
                              Copy Claude setup
                            </button>
                            <button
                              type="button"
                              onClick={() => void copyExternalMcpText(
                                externalMcpStatus.require_token && externalMcpStatus.token
                                  ? `export WILKES_MCP_TOKEN='${externalMcpStatus.token}'\ncodex mcp add --url ${externalMcpStatus.url} --bearer-token-env-var WILKES_MCP_TOKEN wilkes`
                                  : `codex mcp add --url ${externalMcpStatus.url} wilkes`,
                              )}
                              className="px-2.5 py-1 text-[10px] rounded border border-[var(--border-main)] hover:bg-[var(--bg-hover)]"
                            >
                              Copy Codex setup
                            </button>
                            {externalMcpStatus.require_token && externalMcpStatus.token && (
                              <button
                                type="button"
                                disabled={externalMcpBusy}
                                onClick={() => void rotateExternalMcpToken()}
                                className="px-2.5 py-1 text-[10px] rounded border border-red-900/50 text-red-400 hover:bg-red-900/20 disabled:opacity-50"
                              >
                                Rotate token
                              </button>
                            )}
                          </div>
                          <p className="text-[10px] text-[var(--text-dim)]">
                            {externalMcpStatus.require_token
                              ? "Codex needs WILKES_MCP_TOKEN in the environment of every session. Rotating the token disconnects existing clients."
                              : "No bearer token is required. Enable token authentication before exposing this endpoint to an untrusted network."}
                          </p>
                        </div>
                      )}

                      {externalMcpError && (
                        <div role="alert" className="p-2 bg-red-900/20 border border-red-900/50 rounded text-[10px] text-red-400 break-all">
                          {externalMcpError}
                        </div>
                      )}
                    </div>
                  </section>

                  <section className="border-t border-[var(--border-main)] pt-4">
                    <div className="flex items-center justify-between mb-2">
                      <div>
                        <h3 className="text-[10px] font-medium text-[var(--text-dim)] uppercase tracking-wider">
                          HTTP API
                        </h3>
                        <p className="text-[10px] text-[var(--text-dim)] mt-1">
                          Let other applications access the current library.
                        </p>
                      </div>
                      <span className={`text-[10px] font-medium ${
                        httpApiStatus?.running ? "text-emerald-500" : "text-[var(--text-dim)]"
                      }`}>
                        {httpApiStatus?.running ? "Listening" : "Stopped"}
                      </span>
                    </div>

                    <div className="space-y-3">
                      <label className="flex items-center gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label="Serve the HTTP API"
                          checked={httpApiStatus?.enabled ?? settings.http_api?.enabled ?? false}
                          disabled={httpApiBusy}
                          onChange={(event) => void configureHttpApi(event.target.checked)}
                          className="w-3.5 h-3.5 accent-[var(--accent-blue)]"
                        />
                        <span className="text-xs text-[var(--text-muted)]">
                          Serve the HTTP API
                        </span>
                      </label>

                      <label className="flex items-center gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label="Require bearer token for the HTTP API"
                          checked={httpApiStatus?.require_token ?? settings.http_api?.require_token ?? false}
                          disabled={httpApiBusy}
                          onChange={(event) => void configureHttpApi(
                            httpApiStatus?.enabled ?? settings.http_api?.enabled ?? false,
                            httpApiBindAddress,
                            httpApiPort,
                            event.target.checked,
                          )}
                          className="w-3.5 h-3.5 accent-[var(--accent-blue)]"
                        />
                        <span className="text-xs text-[var(--text-muted)]">
                          Require bearer token
                        </span>
                      </label>

                      <div className="grid grid-cols-[minmax(0,2fr)_minmax(6rem,1fr)_auto] items-end gap-2">
                        <label className="space-y-1">
                          <span className="text-xs text-[var(--text-muted)]">Bind address</span>
                          <input
                            aria-label="HTTP API bind address"
                            type="text"
                            value={httpApiBindAddress}
                            disabled={httpApiBusy}
                            spellCheck={false}
                            onChange={(event) => setHttpApiBindAddress(event.target.value)}
                            placeholder="127.0.0.1"
                            className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs font-mono text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)]"
                          />
                        </label>
                        <label className="flex-1 space-y-1">
                          <span className="text-xs text-[var(--text-muted)]">Port</span>
                          <input
                            aria-label="HTTP API port"
                            type="number"
                            min={1}
                            max={65535}
                            value={httpApiPort}
                            disabled={httpApiBusy}
                            onChange={(event) => setHttpApiPort(Number(event.target.value))}
                            className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)]"
                          />
                        </label>
                        <button
                          type="button"
                          // Named, unlike the MCP section's: two buttons
                          // reading "Apply" in one dialog say nothing about
                          // which listener they move.
                          aria-label="Apply HTTP API settings"
                          disabled={
                            httpApiBusy
                            || httpApiBindAddress.trim().length === 0
                            || httpApiPort < 1
                            || httpApiPort > 65535
                          }
                          onClick={() => void configureHttpApi(
                            httpApiStatus?.enabled ?? settings.http_api?.enabled ?? false,
                            httpApiBindAddress,
                            httpApiPort,
                          )}
                          className="px-3 py-1.5 text-xs rounded border border-[var(--border-main)] bg-[var(--bg-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        >
                          Apply
                        </button>
                      </div>

                      {httpApiStatus?.running && httpApiStatus.url && (
                        <div className="space-y-2 rounded border border-[var(--border-main)] bg-[var(--bg-active)]/30 p-2.5">
                          <p className="text-[10px] text-[var(--text-dim)] mb-1">Endpoint</p>
                          <button
                            type="button"
                            onClick={() => void copyExternalMcpText(httpApiStatus.url!)}
                            className="w-full text-left text-[10px] font-mono break-all text-[var(--text-main)] hover:text-[var(--accent-blue)]"
                            title="Copy endpoint"
                          >
                            {httpApiStatus.url}
                          </button>
                          {httpApiStatus.require_token && httpApiStatus.token && (
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => void copyExternalMcpText(httpApiStatus.token!)}
                                className="px-2.5 py-1 text-[10px] rounded border border-[var(--border-main)] hover:bg-[var(--bg-hover)]"
                              >
                                Copy token
                              </button>
                              <button
                                type="button"
                                disabled={httpApiBusy}
                                onClick={() => void rotateHttpApiToken()}
                                className="px-2.5 py-1 text-[10px] rounded border border-red-900/50 text-red-400 hover:bg-red-900/20 disabled:opacity-50"
                              >
                                Rotate token
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {httpApiBindAddress.trim() !== "::1" && !httpApiBindAddress.trim().startsWith("127.") && (
                        <div role="status" className="p-2 bg-[var(--accent-amber-muted)] border border-[var(--accent-amber-border)] rounded text-[10px] text-[var(--accent-amber)]">
                          {(httpApiStatus?.require_token ?? settings.http_api?.require_token ?? false)
                            ? "A non-loopback address exposes this API to the network, and it can write as well as read. Keep the bearer token private, and use host firewall rules where appropriate; rotating the token cuts off every client that has it."
                            : "A non-loopback address exposes this API without authentication, and it can write as well as read — anyone who can reach the address can change settings and rebuild the index. Use host firewall rules to restrict access, or require a bearer token."}
                          {(httpApiBindAddress.trim() === "0.0.0.0" || httpApiBindAddress.trim() === "::") && (
                            <> Other machines reach it at this computer&apos;s own address, not the wildcard.</>
                          )}
                        </div>
                      )}

                      {httpApiError && (
                        <div role="alert" className="p-2 bg-red-900/20 border border-red-900/50 rounded text-[10px] text-red-400 break-all">
                          {httpApiError}
                        </div>
                      )}
                    </div>
                  </section>

                  <section className="border-t border-[var(--border-main)] pt-4">
                    <div className="flex items-center justify-between mb-2">
                      <div>
                        <h3 className="text-[10px] font-medium text-[var(--text-dim)] uppercase tracking-wider">
                          Local network
                        </h3>
                        <p className="text-[10px] text-[var(--text-dim)] mt-1">
                          Send files to other Wilkes on this network, and receive theirs into the
                          current folder.
                        </p>
                      </div>
                      <span className={`text-[10px] font-medium ${
                        lanSharingStatus?.running ? "text-emerald-500" : "text-[var(--text-dim)]"
                      }`}>
                        {lanSharingStatus?.running ? "Visible" : "Off"}
                      </span>
                    </div>

                    <div className="space-y-3">
                      <label className="flex items-center gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label="Share with Wilkes on the local network"
                          checked={lanSharingStatus?.enabled ?? settings.lan_sharing?.enabled ?? false}
                          disabled={lanSharingBusy}
                          onChange={(event) => void configureLanSharing(event.target.checked)}
                          className="w-3.5 h-3.5 accent-[var(--accent-blue)]"
                        />
                        <span className="text-xs text-[var(--text-muted)]">
                          Share with Wilkes on the local network
                        </span>
                      </label>

                      {lanSharingStatus?.running && (
                        <p className="text-[10px] text-[var(--text-dim)]">
                          Others see this computer as{" "}
                          <span className="font-mono text-[var(--text-main)]">{lanSharingStatus.device_name}</span>.
                          Files they send land in the current folder without asking.
                        </p>
                      )}

                      {(lanSharingStatus?.enabled ?? settings.lan_sharing?.enabled ?? false) && (
                        <div role="status" className="p-2 bg-[var(--accent-amber-muted)] border border-[var(--accent-amber-border)] rounded text-[10px] text-[var(--accent-amber)]">
                          Anyone on this network running Wilkes can put files into your current
                          folder while this is on. Turn it off on networks you do not trust.
                        </div>
                      )}

                      {lanSharingError && (
                        <div role="alert" className="p-2 bg-red-900/20 border border-red-900/50 rounded text-[10px] text-red-400 break-all">
                          {lanSharingError}
                        </div>
                      )}
                    </div>
                  </section>
                </div>
              )}
            </div>

            <div data-settings-panel="extraction-ocr" className={activeTab === "extraction-ocr" ? "block min-h-full" : "hidden"}>
              {settings && (
                <ImageAnalysisPanel
                  api={api}
                  settings={settings}
                  onUpdateSettings={handleUpdateSettings}
                />
              )}
            </div>

            <div data-settings-panel="semantic-chunking" className={activeTab === "semantic-chunking" ? "block min-h-full" : "hidden"}>
              {settings && (
                <ChunkingPanel api={api} settings={settings} onUpdate={setSettings} />
              )}
            </div>

            <div data-settings-panel="data" className={activeTab === "data" ? "block min-h-full" : "hidden"}>
              <DataPanel api={api} isActive={activeTab === "data"} />
            </div>

            <div data-settings-panel="workers" className={activeTab === "workers" ? "block min-h-full" : "hidden"}>
              {settings && (
                <IndexActivityPanel
                  api={api}
                  settings={settings}
                  onUpdateSettings={handleUpdateSettings}
                  isActive={activeTab === "workers"}
                />
              )}
            </div>

            <div data-settings-panel="http-requests" className={activeTab === "http-requests" ? "block h-full" : "hidden"}>
              <HttpRequestsPanel api={api} isActive={activeTab === "http-requests"} />
            </div>

            <div data-settings-panel="logs" className={activeTab === "logs" ? "block h-full" : "hidden"}>
              <LogsPanel api={api} />
            </div>

            <div data-settings-panel="technical" className={activeTab === "technical" ? "block h-full" : "hidden"}>
              <TechnicalSettings api={api} onUpdate={setSettings} />
            </div>
          </div>
        </div>

        <div className="px-4 py-3 border-t border-[var(--border-main)] bg-[var(--bg-header)] flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-1.5 bg-[var(--bg-active)] hover:bg-[var(--bg-hover)] text-[var(--text-main)] text-sm font-medium rounded-lg transition-colors border border-[var(--border-main)]"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

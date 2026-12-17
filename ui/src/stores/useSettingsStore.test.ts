import { describe, it, expect, vi, beforeEach } from "vitest";
import { useSettingsStore } from "./useSettingsStore";
import { api } from "../services";
import { useResearchStore } from "./useResearchStore";

vi.mock("../services", () => ({
  api: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    listFiles: vi.fn(),
    setWindowAppearance: vi.fn(() => Promise.resolve()),
  },
}));

describe("useSettingsStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useResearchStore.setState({ selectedCollectionId: null, selectedTagId: null, draftCollectionExpression: null });
    useSettingsStore.setState({
      favorites: [],
      settings: null,
      semantic: null,
      recentDirs: [],
      directory: "",
      respectGitignore: true,
      maxFileSize: 10 * 1024 * 1024,
      contextLines: 2,
      supportedExtensions: [],
      fileList: [],
      omittedFileList: [],
      directoryList: [],
      preferSemantic: false,
      indexing: false,
      theme: "System",
      fileSortKey: "filename",
      fileSortDirection: "asc",
      fileTreeEnabled: false,
    });
  });

  it("should have initial state", () => {
    const state = useSettingsStore.getState();
    expect(state.directory).toBe("");
    expect(state.favorites).toEqual([]);
  });

  it("does not impose a fixed maximum on the topic input cap", () => {
    vi.mocked(api.updateSettings).mockResolvedValue(undefined);
    useSettingsStore.setState({
      settings: {
        semantic: { topic_cloud_input_cap: 1500 },
      } as any,
    });

    useSettingsStore.getState().setTopicCloudInputCap(12_345);

    expect(
      useSettingsStore.getState().settings?.semantic.topic_cloud_input_cap,
    ).toBe(12_345);
    expect(api.updateSettings).toHaveBeenCalledWith({
      semantic: expect.objectContaining({ topic_cloud_input_cap: 12_345 }),
    });
  });

  it("should load settings", async () => {
    const mockSettings = {
      favorites: ["/path/1"],
      recent_dirs: ["/path/recent"],
      last_directory: "/path/1",
      respect_gitignore: true,
      max_file_size: 100,
      theme: "Dark",
      dark_mode_inversion: 65,
      search_prefer_semantic: true,
      semantic: { enabled: true, index_path: "/some/path" },
      supported_extensions: ["ts", "js"],
      file_sort_key: "modified",
      file_sort_direction: "desc",
      file_tree_enabled: true,
    };

    (api.getSettings as any).mockResolvedValue(mockSettings);
    (api.listFiles as any).mockResolvedValue({
      files: [{ path: "/path/1/file.txt", size_bytes: 10, file_type: "PlainText", extension: "txt" }],
      omitted: [],
      directories: ["/path/1/empty"],
    });
    await useSettingsStore.getState().load();
    // Allow the directory-change subscription to resolve its async listFiles call
    await Promise.resolve();

    const state = useSettingsStore.getState();
    expect(state.favorites).toEqual(["/path/1"]);
    expect(state.directory).toBe("/path/1");
    expect(state.theme).toBe("Dark");
    expect(document.documentElement.style.getPropertyValue("--pdf-dark-filter")).toBe(
      "invert(0.65) hue-rotate(180deg) brightness(1.1)",
    );
    expect(state.preferSemantic).toBe(true);
    expect(state.fileSortKey).toBe("modified");
    expect(state.fileSortDirection).toBe("desc");
    expect(state.fileTreeEnabled).toBe(true);
    expect(state.fileList.length).toBe(1);
    expect(state.directoryList).toEqual(["/path/1/empty"]);
  });

  it("should handle load with no directory", async () => {
    (api.getSettings as any).mockResolvedValue({
      favorites: [],
      recent_dirs: [],
      last_directory: null,
      respect_gitignore: true,
      max_file_size: 100,
      theme: "Light",
      search_prefer_semantic: false,
      semantic: { enabled: false, index_path: null },
      supported_extensions: [],
    });
    await useSettingsStore.getState().load();
    expect(useSettingsStore.getState().directory).toBe("");
    expect(useSettingsStore.getState().recentDirs).toEqual([]);
  });

  it("projects inversion patches, including zero, and restores the default for older settings", async () => {
    const filter = () => document.documentElement.style.getPropertyValue("--pdf-dark-filter");
    vi.mocked(api.getSettings).mockResolvedValue({
      favorites: [], recent_dirs: [], last_directory: null,
      theme: "Dark", semantic: {},
    } as any);
    await useSettingsStore.getState().load();
    expect(filter()).toBe("invert(0.9) hue-rotate(180deg) brightness(1.1)");

    useSettingsStore.getState().applySettingsPatch({ dark_mode_inversion: 0 });
    expect(useSettingsStore.getState().settings?.dark_mode_inversion).toBe(0);
    expect(filter()).toBe("invert(0) hue-rotate(180deg) brightness(1.1)");

    const settings = useSettingsStore.getState().settings!;
    useSettingsStore.getState().replaceSettings({ ...settings, dark_mode_inversion: 100 });
    expect(filter()).toBe("invert(1) hue-rotate(180deg) brightness(1.1)");
    useSettingsStore.getState().replaceSettings({ ...settings, dark_mode_inversion: undefined });
    expect(filter()).toBe("invert(0.9) hue-rotate(180deg) brightness(1.1)");
  });

  it("dims pages instead of inverting them, keeping each strength for its own mode", async () => {
    const filter = () => document.documentElement.style.getPropertyValue("--pdf-dark-filter");
    vi.mocked(api.getSettings).mockResolvedValue({
      favorites: [], recent_dirs: [], last_directory: null,
      theme: "Dark", semantic: {}, dark_mode_inversion: 70,
    } as any);
    await useSettingsStore.getState().load();

    useSettingsStore.getState().applySettingsPatch({ dark_mode_reading: "Dim" });
    expect(filter()).toBe("brightness(0.5)");
    useSettingsStore.getState().applySettingsPatch({ dark_mode_dimming: 30 });
    expect(filter()).toBe("brightness(0.7)");
    useSettingsStore.getState().applySettingsPatch({ dark_mode_reading: "Invert" });
    expect(filter()).toBe("invert(0.7) hue-rotate(180deg) brightness(1.1)");
  });

  it("should update directory", async () => {
    (api.updateSettings as any).mockResolvedValue({});
    (api.listFiles as any).mockResolvedValue({ files: [], omitted: [] });

    useSettingsStore.getState().setDirectory("/new/path");

    const state = useSettingsStore.getState();
    expect(state.directory).toBe("/new/path");
    expect(state.recentDirs).toContain("/new/path");
    expect(api.updateSettings).toHaveBeenCalled();
  });

  it("should not reorder an existing recent directory when selecting it", async () => {
    (api.updateSettings as any).mockResolvedValue({});
    (api.listFiles as any).mockResolvedValue({ files: [], omitted: [] });
    useSettingsStore.setState({
      recentDirs: ["/older/path", "/current/path", "/newer/path"],
      directory: "/older/path",
    });

    useSettingsStore.getState().setDirectory("/current/path");

    const state = useSettingsStore.getState();
    expect(state.directory).toBe("/current/path");
    expect(state.recentDirs).toEqual(["/older/path", "/current/path", "/newer/path"]);
    expect(api.updateSettings).toHaveBeenCalledWith({
      last_directory: "/current/path",
      recent_dirs: ["/older/path", "/current/path", "/newer/path"],
    });
  });

  it("registers several dropped roots in one write and activates the last", async () => {
    (api.updateSettings as any).mockResolvedValue({});
    (api.listFiles as any).mockResolvedValue({ files: [], omitted: [] });
    useSettingsStore.setState({ recentDirs: ["/existing"], directory: "/existing" });

    useSettingsStore.getState().addRoots(["/dropped/one", "/existing", "/dropped/two"]);

    const state = useSettingsStore.getState();
    expect(state.directory).toBe("/dropped/two");
    expect(state.recentDirs).toEqual(["/existing", "/dropped/one", "/dropped/two"]);
    expect(api.updateSettings).toHaveBeenCalledTimes(1);
    expect(api.updateSettings).toHaveBeenCalledWith({
      last_directory: "/dropped/two",
      recent_dirs: ["/existing", "/dropped/one", "/dropped/two"],
    });
  });

  it("writes a new root order into each list the strip draws from", () => {
    (api.updateSettings as any).mockResolvedValue({});
    useSettingsStore.setState({
      favorites: ["/fav/a", "/fav/b"],
      recentDirs: ["/fav/a", "/r/one", "/r/two"],
      directory: "/active/only",
    });

    useSettingsStore.getState().reorderRoots(["/fav/b", "/fav/a", "/active/only", "/r/two", "/r/one"]);

    const state = useSettingsStore.getState();
    expect(state.favorites).toEqual(["/fav/b", "/fav/a"]);
    // The active-only root gets its place in the recent roots, and a favorite
    // that is also recent keeps its entry there.
    expect(state.recentDirs).toEqual(["/fav/a", "/active/only", "/r/two", "/r/one"]);
    expect(api.updateSettings).toHaveBeenCalledExactlyOnceWith({
      favorites: ["/fav/b", "/fav/a"],
      recent_dirs: ["/fav/a", "/active/only", "/r/two", "/r/one"],
    });
  });

  it.each([
    ["a root missing", ["/a"]],
    ["a root it does not have", ["/a", "/c"]],
    ["a root twice", ["/a", "/a", "/b"]],
  ])("refuses a root order with %s", (_case, order) => {
    useSettingsStore.setState({ favorites: [], recentDirs: ["/a", "/b"], directory: "/a" });
    expect(() => useSettingsStore.getState().reorderRoots(order)).toThrow(/does not match/);
    expect(useSettingsStore.getState().recentDirs).toEqual(["/a", "/b"]);
    expect(api.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps every root however many are added", () => {
    (api.updateSettings as any).mockResolvedValue({});
    (api.listFiles as any).mockResolvedValue({ files: [], omitted: [] });
    const roots = Array.from({ length: 12 }, (_, i) => `/root/${i}`);
    useSettingsStore.setState({ recentDirs: roots.slice(0, 10) });

    useSettingsStore.getState().setDirectory(roots[10]);
    useSettingsStore.getState().addRoots([roots[11]]);

    expect(useSettingsStore.getState().recentDirs).toEqual(roots);
    expect(api.updateSettings).toHaveBeenLastCalledWith({ last_directory: roots[11], recent_dirs: roots });
  });

  it("refreshes the file list when a dropped root is already the active one", async () => {
    (api.updateSettings as any).mockResolvedValue({});
    (api.listFiles as any).mockResolvedValue({ files: [], omitted: [] });
    useSettingsStore.setState({ recentDirs: ["/existing"], directory: "/existing" });

    useSettingsStore.getState().addRoots(["/existing"]);
    await Promise.resolve();

    expect(useSettingsStore.getState().recentDirs).toEqual(["/existing"]);
    expect(api.listFiles).toHaveBeenCalled();
  });

  it("should load file list reactively when directory changes", async () => {
    const mockFile = { path: "/dir/file.ts", size_bytes: 10, file_type: "PlainText", extension: "ts" };
    (api.updateSettings as any).mockResolvedValue({});
    (api.listFiles as any).mockResolvedValue({ files: [mockFile], omitted: [] });

    useSettingsStore.getState().setDirectory("/dir");
    await Promise.resolve();

    expect(api.listFiles).toHaveBeenCalledWith("/dir");
    expect(useSettingsStore.getState().fileList).toEqual([mockFile]);
  });

  it("applies the active tag to file listings", async () => {
    (api.listFiles as any).mockResolvedValue({ files: [], omitted: [] });
    useResearchStore.setState({ selectedTagId: "reviewed", selectedCollectionId: null });
    useSettingsStore.setState({ directory: "/dir" });

    await useSettingsStore.getState().refreshFileList();

    expect(api.listFiles).toHaveBeenLastCalledWith("/dir", null, ["reviewed"], null);
  });

  it("previews an unsaved collection expression through the file-list API", async () => {
    (api.listFiles as any).mockResolvedValue({ files: [], omitted: [] });
    useResearchStore.setState({
      selectedCollectionId: null,
      selectedTagId: null,
      draftCollectionExpression: "citation_count > 1",
    });
    useSettingsStore.setState({ directory: "/dir" });

    await useSettingsStore.getState().refreshFileList();

    expect(api.listFiles).toHaveBeenLastCalledWith(
      "/dir",
      null,
      [],
      "citation_count > 1",
    );
  });

  it("should clear file list reactively when directory is removed", async () => {
    useSettingsStore.setState({
      directory: "/some/dir",
      fileList: [{ path: "/some/dir/f.ts", size_bytes: 1, file_type: "PlainText", extension: "ts" }],
      omittedFileList: [],
    });
    (api.updateSettings as any).mockResolvedValue({});

    useSettingsStore.getState().forgetDirectory("/some/dir");

    expect(useSettingsStore.getState().directory).toBe("");
    expect(useSettingsStore.getState().fileList).toEqual([]);
  });

  it("should add a bookmark", async () => {
    (api.updateSettings as any).mockResolvedValue({});

    useSettingsStore.getState().addFavorite("/bookmarked/path");

    const state = useSettingsStore.getState();
    expect(state.favorites).toContain("/bookmarked/path");
    expect(api.updateSettings).toHaveBeenCalled();
  });

  it("should not add duplicate bookmark", async () => {
    useSettingsStore.setState({ favorites: ["/path/1"] });
    useSettingsStore.getState().addFavorite("/path/1");
    expect(useSettingsStore.getState().favorites).toEqual(["/path/1"]);
    expect(api.updateSettings).not.toHaveBeenCalled();
  });

  it("should remove a bookmark", async () => {
    useSettingsStore.setState({ favorites: ["/path/1"] });
    (api.updateSettings as any).mockResolvedValue({});

    useSettingsStore.getState().removeFavorite("/path/1");

    const state = useSettingsStore.getState();
    expect(state.favorites).not.toContain("/path/1");
    expect(api.updateSettings).toHaveBeenCalled();
  });

  it("should forget a directory", async () => {
    useSettingsStore.setState({
      favorites: ["/path/1", "/path/2"],
      recentDirs: ["/path/1", "/path/3"],
      directory: "/path/1",
    });
    (api.updateSettings as any).mockResolvedValue({});

    useSettingsStore.getState().forgetDirectory("/path/1");

    const state = useSettingsStore.getState();
    expect(state.favorites).toEqual(["/path/2"]);
    expect(state.recentDirs).toEqual(["/path/3"]);
    expect(state.directory).toBe("");
    expect(api.updateSettings).toHaveBeenCalledWith({
      favorites: ["/path/2"],
      recent_dirs: ["/path/3"],
      last_directory: null,
    });
  });

  it("should remap favorites, history and current directory when a folder is renamed", () => {
    useSettingsStore.setState({
      favorites: ["/lib/old", "/lib/old/sub", "/other"],
      recentDirs: ["/lib/old/sub", "/keep"],
      directory: "/lib/old",
    });
    (api.updateSettings as any).mockResolvedValue({});

    useSettingsStore.getState().renameDirectory("/lib/old", "/lib/new");

    const state = useSettingsStore.getState();
    // The renamed folder and every nested path pick up the new prefix; unrelated
    // paths are untouched.
    expect(state.favorites).toEqual(["/lib/new", "/lib/new/sub", "/other"]);
    expect(state.recentDirs).toEqual(["/lib/new/sub", "/keep"]);
    expect(state.directory).toBe("/lib/new");
    expect(api.updateSettings).toHaveBeenCalledWith({
      favorites: ["/lib/new", "/lib/new/sub", "/other"],
      recent_dirs: ["/lib/new/sub", "/keep"],
      last_directory: "/lib/new",
    });
  });

  it("should apply settings patch", () => {
    useSettingsStore.getState().applySettingsPatch({ theme: "Light" });
    expect(useSettingsStore.getState().theme).toBe("Light");
  });

  it("should set prefer semantic", async () => {
    (api.updateSettings as any).mockResolvedValue({});
    useSettingsStore.getState().setPreferSemantic(true);
    expect(useSettingsStore.getState().preferSemantic).toBe(true);
    expect(api.updateSettings).toHaveBeenCalledWith({ search_prefer_semantic: true });
  });

  it("should update indexing", () => {
    useSettingsStore.getState().setIndexing(true);
    expect(useSettingsStore.getState().indexing).toBe(true);
  });

  it("should apply cached metadata updates to file list entries", () => {
    useSettingsStore.setState({
      fileList: [
        {
          path: "/docs/paper.pdf",
          size_bytes: 10,
          file_type: "Pdf",
          extension: "pdf",
          title: "Old title",
          author: null,
          doi: null,
        },
      ],
      omittedFileList: [],
    });

    useSettingsStore.getState().applyMetadataUpdates([
      {
        path: "/docs/paper.pdf",
        title: "New title",
        author: "Smith et al.",
        doi: "10.1/paper",
        publication_date: "2021-05",
      },
    ]);

    expect(useSettingsStore.getState().fileList[0]).toMatchObject({
      title: "New title",
      author: "Smith et al.",
      doi: "10.1/paper",
      publication_date: "2021-05",
    });
  });

  it("should apply settings patch for extensions", () => {
    useSettingsStore.getState().applySettingsPatch({ supported_extensions: ["rs"] });
    expect(useSettingsStore.getState().supportedExtensions).toEqual(["rs"]);
  });

  it("should persist file sort options", () => {
    (api.updateSettings as any).mockResolvedValue({});

    useSettingsStore.getState().setFileSortKey("size");
    useSettingsStore.getState().setFileSortDirection("desc");

    expect(useSettingsStore.getState().fileSortKey).toBe("size");
    expect(useSettingsStore.getState().fileSortDirection).toBe("desc");
    expect(api.updateSettings).toHaveBeenCalledWith({ file_sort_key: "size" });
    expect(api.updateSettings).toHaveBeenCalledWith({ file_sort_direction: "desc" });
  });

  it("should apply settings patch for file sort options", () => {
    useSettingsStore.getState().applySettingsPatch({
      file_sort_key: "created",
      file_sort_direction: "desc",
    });

    expect(useSettingsStore.getState().fileSortKey).toBe("created");
    expect(useSettingsStore.getState().fileSortDirection).toBe("desc");
  });

  it("should apply settings patch for theme", () => {
    useSettingsStore.getState().applySettingsPatch({ theme: "Dark" });
    expect(useSettingsStore.getState().theme).toBe("Dark");
    expect(window.document.documentElement.classList.contains("dark")).toBe(true);

    useSettingsStore.getState().applySettingsPatch({ theme: "System" });
    expect(useSettingsStore.getState().theme).toBe("System");
  });

  it("holds the native window to the chosen appearance, and hands System back to the OS", () => {
    useSettingsStore.getState().applySettingsPatch({ theme: "Dark" });
    expect(api.setWindowAppearance).toHaveBeenLastCalledWith("dark", expect.any(String));
    useSettingsStore.getState().applySettingsPatch({ theme: "Light" });
    expect(api.setWindowAppearance).toHaveBeenLastCalledWith("light", expect.any(String));
    useSettingsStore.getState().applySettingsPatch({ theme: "System" });
    expect(api.setWindowAppearance).toHaveBeenLastCalledWith(null, expect.any(String));
  });

  it("stops following the OS once another appearance is chosen", () => {
    // As in a browser, and unlike the shared double the tests start with:
    // every call answers with a query of its own.
    const followers = new Set<() => void>();
    const matchMedia = vi.mocked(window.matchMedia);
    const original = matchMedia.getMockImplementation();
    matchMedia.mockImplementation((query: string) => {
      const own = new Set<() => void>();
      return {
        matches: true,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: (_: string, listener: () => void) => {
          own.add(listener);
          followers.add(listener);
        },
        removeEventListener: (_: string, listener: () => void) => {
          if (own.delete(listener)) followers.delete(listener);
        },
        dispatchEvent: vi.fn(),
      } as unknown as MediaQueryList;
    });
    try {
      const choose = (theme: "System" | "Light") => useSettingsStore.getState().applySettingsPatch({ theme });
      choose("System");
      choose("System");
      expect(followers.size).toBe(1);
      choose("Light");
      expect(followers.size).toBe(0);
      expect(useSettingsStore.getState().colorScheme).toBe("light");
    } finally {
      matchMedia.mockImplementation(original!);
    }
  });

  it("repaints the window background when System follows the OS to another scheme", () => {
    const palette = document.createElement("style");
    palette.textContent = ":root { --bg-app: #ffffff; } .dark { --bg-app: #0a0a0a; }";
    document.head.appendChild(palette);
    let osDark = true;
    let onOsChange: (() => void) | null = null;
    const matchMedia = vi.mocked(window.matchMedia);
    const original = matchMedia.getMockImplementation();
    matchMedia.mockImplementation((query: string) => ({
      matches: osDark,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn((_: string, listener: () => void) => { onOsChange = listener; }),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      useSettingsStore.getState().applySettingsPatch({ theme: "System" });
      expect(api.setWindowAppearance).toHaveBeenLastCalledWith(null, "#0a0a0a");

      osDark = false;
      onOsChange!();
      expect(useSettingsStore.getState().colorScheme).toBe("light");
      expect(api.setWindowAppearance).toHaveBeenLastCalledWith(null, "#ffffff");
    } finally {
      matchMedia.mockImplementation(original!);
      palette.remove();
    }
  });
});

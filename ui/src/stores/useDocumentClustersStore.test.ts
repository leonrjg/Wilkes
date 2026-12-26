import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentClusters } from "../lib/types";

const { documentClusters } = vi.hoisted(() => ({ documentClusters: vi.fn() }));
vi.mock("../services", () => ({ api: { documentClusters } }));

import { useDocumentClustersStore } from "./useDocumentClustersStore";

const answer = (overrides: Partial<DocumentClusters> = {}): DocumentClusters => ({
  root: "/lib",
  partition: "p",
  clusters: [
    { cluster_key: "a", paths: ["/lib/1", "/lib/2"], representative: "/lib/1", cohesion: 1, label: null },
  ],
  unclustered: [],
  not_indexed: [],
  sort: { state: "waiting" },
  ...overrides,
});
const store = () => useDocumentClustersStore.getState();

describe("useDocumentClustersStore", () => {
  beforeEach(() => {
    documentClusters.mockReset();
    store().resetForWorkspace();
  });

  it("asks once for a listing, and applies what follows to it alone", async () => {
    documentClusters.mockResolvedValue(answer());
    await store().load("/lib", "one");
    await store().load("/lib", "one");
    expect(documentClusters).toHaveBeenCalledTimes(1);

    store().onLabelled({ cluster_key: "a", label: "Linear Algebra" });
    store().onSort({ partition: "another", sort: { state: "done", order: [] } });
    expect(store().result?.clusters[0].label).toBe("Linear Algebra");
    expect(store().result?.sort).toEqual({ state: "waiting" });
    store().onSort({ partition: "p", sort: { state: "done", order: ["a"] } });
    expect(store().result?.sort).toEqual({ state: "done", order: ["a"] });
  });

  it("keeps what arrives ahead of the answer it is about", async () => {
    let give = (_: DocumentClusters) => {};
    documentClusters.mockReturnValue(new Promise((resolve) => { give = resolve; }));
    const loading = store().load("/lib", "one");
    store().onSort({ partition: "p", sort: { state: "done", order: ["a"] } });
    store().onLabelled({ cluster_key: "a", label: "Linear Algebra" });
    give(answer());
    await loading;
    expect(store().result?.sort.state).toBe("done");
    expect(store().result?.clusters[0].label).toBe("Linear Algebra");
  });

  it("asks again when a model is loaded that the order may have waited for", async () => {
    documentClusters.mockResolvedValue(answer());
    await store().load("/lib", "one");
    store().onReaderLoaded();
    await vi.waitFor(() => expect(store().loading).toBe(false));
    expect(documentClusters).toHaveBeenCalledTimes(2);
    store().onSort({ partition: "p", sort: { state: "done", order: ["a"] } });
    store().onReaderLoaded();
    expect(documentClusters).toHaveBeenCalledTimes(2);
  });

  it("shows why it failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    documentClusters.mockRejectedValue(new Error("No semantic index found."));
    await store().load("/lib", "one");
    expect(store()).toMatchObject({ error: "No semantic index found.", loading: false });
  });
});

import { describe, expect, it } from "vitest";
import type { CitationGraph, FileEntry } from "../types";
import {
  layoutCitationGraph,
  MAX_COLUMN_WIDTH,
  MAX_GRAPH_DOCUMENTS,
  MIN_COLUMN_WIDTH,
  yearOf,
} from "./citationGraphLayout";

const entry = (path: string, publication_date: string | null, title: string | null = null) =>
  ({ path, file_type: "Pdf", title, publication_date }) as FileEntry;

const coverage = {
  files: 0,
  pending_metadata: 0,
  metadata_unavailable: 0,
  with_doi: 0,
  references_fetched: 0,
  references_provider: true,
};

function graph(overrides: Partial<CitationGraph>): CitationGraph {
  return {
    documents: [],
    edges: [],
    external: [],
    external_total: 0,
    without_doi: [],
    coverage,
    ...overrides,
  };
}

describe("layoutCitationGraph", () => {
  it("reads the year at the start of a date and nothing else", () => {
    expect(yearOf("2021-05")).toBe(2021);
    expect(yearOf("1999")).toBe(1999);
    expect(yearOf("May 2021")).toBeNull();
    expect(yearOf(null)).toBeNull();
  });

  it("places works by year, oldest left, and keeps undated ones in a named column", () => {
    const layout = layoutCitationGraph(
      graph({
        documents: [
          { doi: "10.1/new", entries: [entry("/l/new.pdf", "2024-01", "New")], cited_by: [], references_fetched: true },
          { doi: "10.1/old", entries: [entry("/l/old.pdf", "2017", "Old")], cited_by: [0, 2], references_fetched: true },
          { doi: "10.1/undated", entries: [entry("/l/u.pdf", null)], cited_by: [], references_fetched: true },
        ],
        edges: [
          { source: 0, target: 1 },
          { source: 2, target: 1 },
        ],
        external: [
          {
            reference: { doi: "10.9/x", title: "Outside", authors: "Ada", year: 2010, venue: null },
            cited_by: [0, 1],
            library_entry: null,
          },
        ],
      }),
      300,
    );

    expect(layout.columns.map((column) => column.label)).toEqual(["2010", "2017", "2024", "No date"]);
    const x = (key: string) => layout.nodes.find((node) => node.key === key)!.x;
    expect(x("e0")).toBeLessThan(x("d1"));
    expect(x("d1")).toBeLessThan(x("d0"));
    expect(x("d2")).toBe(layout.columns[3].x);
    // Library edges plus one per document citing the outside work.
    expect(layout.edges).toEqual([
      { from: "d0", to: "d1" },
      { from: "d2", to: "d1" },
      { from: "d0", to: "e0" },
      { from: "d1", to: "e0" },
    ]);
    // A node is drawn larger the more it is cited here.
    const r = (key: string) => layout.nodes.find((node) => node.key === key)!.r;
    expect(r("d1")).toBeGreaterThan(r("d0"));
  });

  it("draws only the best-connected documents of a large graph and says so", () => {
    const count = MAX_GRAPH_DOCUMENTS + 5;
    const documents = Array.from({ length: count }, (_, index) => ({
      doi: `10.1/${index}`,
      entries: [entry(`/l/${index}.pdf`, "2020")],
      cited_by: index === 0 ? [1, 2] : [],
      references_fetched: true,
    }));
    const layout = layoutCitationGraph(
      graph({ documents, edges: [{ source: 1, target: 0 }, { source: 2, target: 0 }] }),
      300,
    );
    expect(layout.nodes).toHaveLength(MAX_GRAPH_DOCUMENTS);
    expect(layout.hiddenDocuments).toBe(5);
    expect(layout.nodes.some((node) => node.key === "d0")).toBe(true);
    expect(layout.edges).toHaveLength(2);
  });

  it("spreads year columns over the width given, within readable bounds", () => {
    const dated = (years: number[]) =>
      graph({
        documents: years.map((year, index) => ({
          doi: `10.1/${index}`,
          entries: [entry(`/l/${index}.pdf`, String(year))],
          cited_by: [],
          references_fetched: true,
        })),
      });
    const spacing = (layout: ReturnType<typeof layoutCitationGraph>) =>
      layout.columns[1].x - layout.columns[0].x;

    const fitted = layoutCitationGraph(dated([2001, 2002, 2003, 2004, 2005]), 300);
    expect(fitted.width).toBeLessThanOrEqual(300);
    expect(spacing(fitted)).toBeGreaterThan(MIN_COLUMN_WIDTH);
    // Few years do not stretch into a sparse axis.
    expect(spacing(layoutCitationGraph(dated([2001, 2002]), 1200))).toBe(MAX_COLUMN_WIDTH);
    // Many years in a narrow pane keep their minimum and scroll.
    const crowded = layoutCitationGraph(
      dated(Array.from({ length: 30 }, (_, index) => 1990 + index)),
      300,
    );
    expect(spacing(crowded)).toBe(MIN_COLUMN_WIDTH);
    expect(crowded.width).toBeGreaterThan(300);
  });
});

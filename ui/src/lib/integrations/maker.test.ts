import { describe, expect, it } from "vitest";
import type { ManifestSummary, ReadManifest } from "../types";
import {
  makerDraftFrom,
  makerEditing,
  makerId,
  makerManifest,
  manifestDifferences,
  pagingFrom,
  withMadeIntegration,
  withSearchTerm,
  type MakerDraft,
} from "./maker";

describe("pagingFrom", () => {
  it("reads a page number in the query string", () => {
    expect(pagingFrom("https://site.test/list?sort=new", "https://site.test/list?sort=new&page=2")).toEqual({
      kind: "page",
      template: "https://site.test/list?sort=new&page={page}",
      step: null,
    });
    expect(pagingFrom("https://site.test/list?page=1", "https://site.test/list?page=2")).toMatchObject({
      kind: "page",
      template: "https://site.test/list?page={page}",
    });
  });

  it("keeps what else the next page's link adds, around the one number that counts", () => {
    expect(
      pagingFrom(
        "https://www.nature.com/nature/research-articles",
        "https://www.nature.com/nature/research-articles?searchType=journalSearch&sort=PubDate&page=2",
      ),
    ).toEqual({
      kind: "page",
      template: "https://www.nature.com/nature/research-articles?searchType=journalSearch&sort=PubDate&page={page}",
      step: null,
    });
  });

  it("reads an offset as pages of the step between two", () => {
    expect(pagingFrom("https://site.test/s?q=x", "https://site.test/s?q=x&start=20")).toEqual({
      kind: "offset",
      template: "https://site.test/s?q=x&start={offset}",
      step: 20,
    });
    expect(pagingFrom("https://site.test/s?start=25", "https://site.test/s?start=50")).toMatchObject({
      kind: "offset",
      step: 25,
    });
  });

  it("reads a page number in the path", () => {
    expect(pagingFrom("https://blog.test/", "https://blog.test/page/2/")).toEqual({
      kind: "page",
      template: "https://blog.test/page/{page}/",
      step: null,
    });
    expect(pagingFrom("https://site.test/archive/1", "https://site.test/archive/2")).toMatchObject({
      kind: "page",
      template: "https://site.test/archive/{page}",
    });
  });

  it("says what it cannot describe rather than guessing", () => {
    expect(pagingFrom("https://site.test/list", "https://site.test/list?p=1")).toMatch(/counts its pages from 0/);
    expect(pagingFrom("https://site.test/list", "https://other.test/list?page=2")).toMatch(/another site/);
    expect(pagingFrom("https://site.test/list?a=1", "https://site.test/list?a=2&page=2")).toMatch(/more than a page number/);
    expect(pagingFrom("https://site.test/list", "https://site.test/list?cursor=abc")).toMatch(/more than a page number/);
  });
});

describe("withSearchTerm", () => {
  it("writes the term where the address has it", () => {
    expect(withSearchTerm("https://site.test/s?q=graph+theory&page={page}", "Graph Theory")).toEqual({
      address: "https://site.test/s?q={query}&page={page}",
      inQuery: true,
    });
    expect(withSearchTerm("https://site.test/search/graph%20theory", "graph theory")).toEqual({
      address: "https://site.test/search/{query}",
      inQuery: false,
    });
    expect(withSearchTerm("https://site.test/list", "")).toEqual({ address: "https://site.test/list", inQuery: false });
    expect(withSearchTerm("https://site.test/list", "absent")).toMatch(/not in this page's address/);
  });
});

describe("makerId", () => {
  it("is a slug apart from the ids taken", () => {
    expect(makerId("Journal: Latest Articles!", [])).toBe("journal-latest-articles");
    expect(makerId("Café", ["cafe"])).toBe("cafe-2");
    expect(makerId("***", [])).toBe("website");
  });
});

const draft = (overrides: Partial<MakerDraft> = {}): MakerDraft => ({
  name: "Journal",
  listingUrl: "https://journal.test/latest",
  items: "#main > ul > li.article",
  fields: {
    title: { path: "h3 > a", attribute: null },
    link: { path: "h3 > a", attribute: "href" },
    download: { path: "a.pdf", attribute: "href" },
  },
  searchTerm: "",
  paging: { kind: "page", template: "https://journal.test/latest?page={page}", step: null },
  pageSize: 20,
  readAllPagesOnFirstUse: true,
  ...overrides,
});

describe("makerManifest", () => {
  it("writes a manifest read through the browser", () => {
    expect(makerManifest(draft(), [])).toBe(`manifest_version = 2
id = "journal"
name = "Journal"

## Read, and its files downloaded, through Wilkes's own browser.
[http]
base_url = "https://journal.test"
transport = "browser"

[capabilities.search]
path = "/latest?page={page}"
response_format = "html"
items = "#main > ul > li.article"
page_size = 20

[capabilities.search.fields]
id = { path = "h3 > a", attribute = "href" }
title = "h3 > a"
landing_page_url = { path = "h3 > a", attribute = "href", then = "absolute_url(@)" }
pdf_url = { path = "a.pdf", attribute = "href", then = "absolute_url(@)" }

[capabilities.browse]
path = "/latest?page={page}"
page_size = 20

[feed]
read_all_pages_on_first_use = true

## Where the integration maker picked the elements, to open it there again.
[maker]
listing_url = "https://journal.test/latest"
`);
  });

  it("takes the offset's step as the page size and leaves an unpaged site whole", () => {
    const offset = makerManifest(
      draft({ paging: { kind: "offset", template: "https://journal.test/latest?start={offset}", step: 25 }, pageSize: 10 }),
      [],
    );
    expect(offset).toContain('path = "/latest?start={offset}"\nresponse_format = "html"');
    expect(offset).toContain("page_size = 25");

    const single = makerManifest(draft({ paging: null, readAllPagesOnFirstUse: true }), []);
    expect(single).not.toContain("page_size");
    expect(single).not.toContain("[feed]");
    expect(single).toContain('path = "/latest"');
  });

  it("is searched where the page's address has its words, and listed only where they can be left off", () => {
    const inQuery = makerManifest(
      draft({
        listingUrl: "https://journal.test/search?q=cells",
        searchTerm: "cells",
        paging: { kind: "page", template: "https://journal.test/search?q=cells&page={page}", step: null },
      }),
      [],
    );
    expect(inQuery).toContain('path = "/search?q={query}&page={page}"');
    expect(inQuery).toContain("[capabilities.browse]");

    const inPath = makerManifest(
      draft({ listingUrl: "https://journal.test/search/cells", searchTerm: "cells", paging: null }),
      [],
    );
    expect(inPath).toContain('path = "/search/{query}"');
    expect(inPath).not.toContain("[capabilities.browse]");
  });

  it("tells entries apart by their title when there is no link, and needs a title", () => {
    const untitled = draft({ fields: { title: { path: ":scope", attribute: null } } });
    expect(makerManifest(untitled, [])).toContain('id = ":scope"\ntitle = ":scope"');
    expect(() => makerManifest(draft({ fields: {} }), [])).toThrow(/title/);
    expect(() => makerManifest(draft({ name: " " }), [])).toThrow(/name/);
  });
});

/** The manifest `draft()` writes, as the backend reads it back. */
const read = (overrides: Partial<ReadManifest> = {}): ReadManifest => ({
  manifest_version: 2,
  id: "journal",
  name: "Journal",
  http: { base_url: "https://journal.test", transport: "browser" },
  capabilities: {
    search: {
      path: "/latest?page={page}",
      response_format: "html",
      items: "#main > ul > li.article",
      page_size: 20,
      fields: {
        id: { path: "h3 > a", attribute: "href" },
        title: "h3 > a",
        landing_page_url: { path: "h3 > a", attribute: "href", then: "absolute_url(@)" },
        pdf_url: { path: "a.pdf", attribute: "href", then: "absolute_url(@)" },
      },
    },
    browse: { path: "/latest?page={page}", page_size: 20 },
  },
  feed: { read_all_pages_on_first_use: true },
  maker: { listing_url: "https://journal.test/latest" },
  ...overrides,
});

describe("makerDraftFrom", () => {
  it("reads back the picks a manifest was written from", () => {
    expect(makerDraftFrom(read())).toEqual(draft());
  });

  it("puts the words searched for back where the manifest says {query}", () => {
    const searched = read({
      capabilities: {
        search: { ...read().capabilities!.search!, path: "/search?q={query}&page={page}" },
      },
      maker: { listing_url: "https://journal.test/search?q=cell%20walls", search_term: "cell walls" },
    });
    const back = makerDraftFrom(searched) as MakerDraft;
    expect(back.searchTerm).toBe("cell walls");
    expect(back.paging).toEqual({
      kind: "page",
      template: "https://journal.test/search?q=cell%20walls&page={page}",
      step: null,
    });
    expect(makerManifest(back, [], "journal")).toContain('path = "/search?q={query}&page={page}"');
  });

  it("reads an offset's step from the page size, and refuses a manifest written by hand", () => {
    const offset = read({
      capabilities: { search: { ...read().capabilities!.search!, path: "/latest?start={offset}", page_size: 25 } },
    });
    expect((makerDraftFrom(offset) as MakerDraft).paging).toMatchObject({ kind: "offset", step: 25 });
    expect(makerDraftFrom(read({ maker: null }))).toMatch(/not made by picking/);
  });
});

describe("manifestDifferences", () => {
  it("names what differs, whatever order the keys are in, and takes null for absent", () => {
    expect(manifestDifferences({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1, d: null })).toEqual([]);
    expect(manifestDifferences({ a: { b: 1, c: 2 } }, { a: { b: 1 } })).toEqual(["a.c"]);
    expect(manifestDifferences({ a: [1] }, { a: [1, 2] })).toEqual(["a"]);
  });
});

describe("makerEditing", () => {
  const config = { id: "journal", enabled: true, manifest: "written", secrets: {} };
  const summarize = (handWritten: ReadManifest) => async (manifest: string) =>
    ({ manifest: manifest === "written" ? handWritten : read() }) as ManifestSummary;

  it("opens the picks again under the same id, saying what writing them would change", async () => {
    expect(await makerEditing(config, summarize(read()))).toEqual({ draft: draft(), changed: [] });

    const captured = read();
    captured.capabilities!.search!.fields!.title = { path: "h3 > a", capture: "^(.*)$" };
    captured.capabilities!.search!.fields!.doi = ".doi";
    const answer = await makerEditing(config, summarize(captured));
    expect(answer).toMatchObject({
      changed: ["capabilities.search.fields.doi", "capabilities.search.fields.title"],
    });
  });

  it("says why a manifest cannot be opened in the maker", async () => {
    expect(await makerEditing(config, summarize(read({ maker: null })))).toMatch(/not made by picking/);
    expect(await makerEditing(config, async () => ({ manifest: null }) as ManifestSummary)).toMatch(/could not be read/);
  });
});

describe("withMadeIntegration", () => {
  it("adds a new one switched on, and keeps an existing one's name, state and secrets", () => {
    expect(withMadeIntegration([], "site", "m")).toEqual([
      { id: "site", name: undefined, enabled: true, manifest: "m", secrets: {} },
    ]);
    const existing = [
      { id: "other", enabled: true, manifest: "o", secrets: {} },
      { id: "site", name: "Mine", enabled: false, manifest: "old", secrets: { k: "v" } },
    ];
    expect(withMadeIntegration(existing, "site", "new")).toEqual([
      existing[0],
      { id: "site", name: "Mine", enabled: false, manifest: "new", secrets: { k: "v" } },
    ]);
  });
});

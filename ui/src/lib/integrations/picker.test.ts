// The integration maker's in-page picker (crates/desktop/src/integration_maker/
// picker.js), run in a page as the desktop app runs it: defined by the script,
// then driven through `window.__wilkesMaker`.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

const PICKER = readFileSync(resolve(__dirname, "../../../../crates/desktop/src/integration_maker/picker.js"), "utf8");

interface Maker {
  start(role: string, label: string, items: string | null): void;
  take(): Record<string, unknown>;
  cancel(): void;
  preview(items: string | null, fields: { name: string; path: string; attribute: string | null }[]): {
    records: number;
    fields: Record<string, { found: number; sample: string | null }>;
  };
}

const maker = () => (window as unknown as { __wilkesMaker: Maker }).__wilkesMaker;

/** Load `body` as the page and define the picker in it. */
function page(body: string) {
  delete (window as unknown as { __wilkesMaker?: Maker }).__wilkesMaker;
  document.body.innerHTML = body;
  if (!("escape" in (globalThis.CSS ?? {}))) {
    (globalThis as unknown as { CSS: { escape: (s: string) => string } }).CSS = {
      escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`),
    };
  }
  window.eval(PICKER);
}

function click(element: Element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

const LISTING = `
<div id="main">
  <ul class="results">
    ${[1, 2, 3]
      .map(
        (n) => `<li class="article">
      <h3><a class="title" href="/item/${n}"><span>Item ${n}</span></a></h3>
      <img src="/cover/${n}.jpg">
      <p class="abstract">About ${n}</p>
      <a class="pdf" href="/item/${n}.pdf">PDF</a>
    </li>`,
      )
      .join("")}
  </ul>
  <a class="next" href="/latest?page=2">Next</a>
</div>`;

describe("the maker's picker", () => {
  beforeEach(() => page(LISTING));

  it("finds the entries around a field picked first, and the field inside one", () => {
    maker().start("title", "Title", null);
    click(document.querySelector("li:nth-child(2) span")!);
    const picked = maker().take();
    expect(picked).toMatchObject({
      status: "picked",
      role: "title",
      items: "li.article",
      path: "span",
      count: 3,
      found: 3,
      sample: "Item 2",
      // Where the page is, whatever the pane last loaded.
      page: location.href,
    });
    // Answered once.
    expect(maker().take()).toEqual({ status: "idle" });
  });

  it("takes a link's or a picture's address from the element it is in", () => {
    const items = "li.article";
    maker().start("link", "Link", items);
    click(document.querySelector("li span")!);
    expect(maker().take()).toMatchObject({ path: "a.title", attribute: "href", found: 3 });

    maker().start("image", "Image", items);
    click(document.querySelector("li img")!);
    expect(maker().take()).toMatchObject({ path: "img", attribute: "src" });

    maker().start("image", "Image", items);
    click(document.querySelector("li p")!);
    expect(maker().take()).toMatchObject({ status: "failed" });
  });

  it("picks an entry as the repeated element around the click, and the next page's address", () => {
    maker().start("record", "Entry", null);
    click(document.querySelector("li:nth-child(3) p")!);
    expect(maker().take()).toMatchObject({ status: "picked", items: "li.article", count: 3 });

    maker().start("next", "Next page", null);
    click(document.querySelector("a.next")!);
    expect(maker().take()).toMatchObject({ status: "picked", href: "http://localhost:3000/latest?page=2" });
  });

  it("swallows the click it picks with, and stops on Escape", () => {
    let followed = false;
    document.querySelector("a.next")!.addEventListener("click", () => {
      followed = true;
    });
    maker().start("next", "Next page", null);
    click(document.querySelector("a.next")!);
    expect(followed).toBe(false);

    maker().start("title", "Title", null);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(maker().take()).toMatchObject({ status: "cancelled" });
  });

  it("says what the page holds by what was picked", () => {
    const preview = maker().preview("li.article", [
      { name: "title", path: "h3 > a.title", attribute: null },
      { name: "download", path: "a.pdf", attribute: "href" },
      { name: "missing", path: "time", attribute: null },
    ]);
    expect(preview.records).toBe(3);
    expect(preview.fields.title).toEqual({ found: 3, sample: "Item 1" });
    expect(preview.fields.download.sample).toBe("http://localhost:3000/item/1.pdf");
    expect(preview.fields.missing).toEqual({ found: 0, sample: null });
    expect(document.querySelectorAll('[data-wilkes-maker="record"]')).toHaveLength(3);
  });

  it("shortens a selector only as far as it still finds exactly the same elements", () => {
    page(`<ul class="results">${[1, 2]
      .map(
        (n) => `<li class="article"><a class="title" href="/${n}">T${n}</a>
        <ul class="authors"><li>A${n}</li><li>B${n}</li></ul><ul class="tags"><li>tag</li></ul></li>`,
      )
      .join("")}</ul>`);
    // Clicking the author list takes its items, and not the tags' items too.
    maker().start("authors", "Authors", "li.article");
    click(document.querySelector("ul.authors")!);
    expect(maker().take()).toMatchObject({ path: "ul.authors > li", sample: "A1", found: 2 });
  });

  it("leaves out classes a build tool made up and classes that say a state", () => {
    // As substack.com/@kelseytuoc/posts draws its posts.
    page(`<main class="reader-nav-page logged-out-top-nav"><div class="pageStack-_TN0zS">${[1, 2, 3]
      .map(
        (n) => `<div class="linkRow-ddH7S0 reader2-post-container"><a class="pencraft pc-reset" href="/p/${n}">
        <div class="reader2-post-title reader2-clamp-lines">Post ${n}</div>
        <div class="pencraft pc-reset nowrap-HmtdJX color-secondary-a5M5vW">${n} DEC</div></a></div>`,
      )
      .join("")}</div></main>`);
    maker().start("title", "Title", null);
    click(document.querySelectorAll(".reader2-post-title")[1]);
    const title = maker().take();
    expect(title).toMatchObject({ items: "div.reader2-post-container", path: "div.reader2-post-title.reader2-clamp-lines", found: 3 });

    maker().start("date", "Date", "div.reader2-post-container");
    click(document.querySelectorAll(".nowrap-HmtdJX")[0]);
    const date = maker().take() as { path: string };
    expect(date.path).not.toMatch(/HmtdJX|a5M5vW/);
    expect(date).toMatchObject({ sample: "1 DEC", found: 3 });
  });
});


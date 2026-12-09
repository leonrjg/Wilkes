/**
 * What the integration maker turns the user's picks into: a manifest read
 * through the desktop app's browser (`transport = "browser"`).
 *
 * The maker owns no schema. It writes the same TOML a person would, which the
 * integrations editor then reads, probes and saves like any other manifest, so
 * the backend's validation is the only judge of it.
 */

/** Fields the maker can pick, beside the entries themselves. */
export type MakerField = "title" | "link" | "image" | "description" | "authors" | "date" | "download";

export const MAKER_FIELDS: { role: MakerField; label: string; hint: string }[] = [
  { role: "title", label: "Title", hint: "Required. The entry's name or headline." },
  { role: "link", label: "Link", hint: "The entry's own page. Also what tells entries apart." },
  { role: "image", label: "Image", hint: "A cover or thumbnail." },
  { role: "description", label: "Description", hint: "A summary or abstract." },
  { role: "authors", label: "Authors", hint: "Every author link or name alike is taken." },
  { role: "date", label: "Date", hint: "When it was published, as the page says it." },
  { role: "download", label: "Download link", hint: "The file itself, downloaded in Wilkes's browser." },
];

/** Where a picked field is, inside one entry. */
export interface PickedField {
  /** Selector inside one entry; `:scope` is the entry itself. */
  path: string;
  /** The attribute holding the value, for a link or a picture. */
  attribute: string | null;
}

/** How a site's pages are numbered, as the address of one of them says. */
export interface Paging {
  kind: "page" | "offset";
  /** The listing's address with its page written as `{page}` or `{offset}`,
   *  every other part as the site wrote it. */
  template: string;
  /** For offsets: how far apart two pages start, which is the page's size. */
  step: number | null;
}

export interface MakerDraft {
  name: string;
  /** The page the entries were picked on. */
  listingUrl: string;
  items: string;
  fields: Partial<Record<MakerField, PickedField>>;
  /** The words this page shows results for, when it is a search: where they
   *  are in its address becomes `{query}`. Empty for a plain listing. */
  searchTerm: string;
  paging: Paging | null;
  /** Entries to a page, for a paged site: it sizes its pages itself. */
  pageSize: number | null;
  readAllPagesOnFirstUse: boolean;
}

/** One `key=value` of a query string as it was written. */
interface Parameter {
  raw: string;
  key: string;
  value: string | null;
}

function parameters(search: string): Parameter[] {
  const query = search.startsWith("?") ? search.slice(1) : search;
  if (query === "") return [];
  return query.split("&").map((raw) => {
    const at = raw.indexOf("=");
    const decode = (part: string) => {
      try {
        return decodeURIComponent(part.replace(/\+/g, " "));
      } catch {
        return part;
      }
    };
    return at < 0
      ? { raw, key: decode(raw), value: null }
      : { raw, key: decode(raw.slice(0, at)), value: decode(raw.slice(at + 1)) };
  });
}

/** `raw`'s value replaced by `placeholder`, its key as written. */
function withValue(raw: string, placeholder: string): string {
  const at = raw.indexOf("=");
  return `${at < 0 ? raw : raw.slice(0, at)}=${placeholder}`;
}

const isCount = (value: string | null | undefined): value is string => value != null && /^\d+$/.test(value);

/** A path and query string, as a manifest's path is written. */
function pathAndQuery(path: string, query: string[]): string {
  return query.length > 0 ? `${path}?${query.join("&")}` : path;
}

/** The numbering one changed count says, from `current` (absent on a first
 *  page that names none) to `next`. */
function numbering(current: string | null, next: number): { kind: "page" | "offset"; step: number | null } | string {
  if (current === null) {
    if (next === 2) return { kind: "page", step: null };
    if (next === 1) return "This site counts its pages from 0, which an integration cannot say.";
    return { kind: "offset", step: next };
  }
  const from = Number(current);
  const step = next - from;
  if (step === 1) {
    if (from === 0) return "This site counts its pages from 0, which an integration cannot say.";
    return { kind: "page", step: null };
  }
  if (step > 1 && from % step === 0) return { kind: "offset", step };
  return "The next page's address does not follow from this one's by a page number or an offset.";
}

/**
 * How the pages of the listing at `current` are numbered, from the address
 * of the page after it: one query parameter, or one part of the path, that
 * counts up by one (a page number) or by a page's size (an offset). Anything
 * else is said rather than guessed.
 */
export function pagingFrom(current: string, next: string): Paging | string {
  let here: URL;
  let there: URL;
  try {
    here = new URL(current);
    there = new URL(next);
  } catch {
    return "That link's address could not be read.";
  }
  if (here.origin !== there.origin) return "That link goes to another site.";

  if (here.pathname === there.pathname) {
    const mine = parameters(here.search);
    const theirs = parameters(there.search);
    // The one number that changed is the page. Anything else the next page's
    // link adds or changes (Nature's adds its sort) is kept as the link says
    // it, since every page is asked by that link's address.
    const counters = theirs.filter((parameter) => {
      const before = mine.find((candidate) => candidate.key === parameter.key);
      return before?.value !== parameter.value && isCount(parameter.value);
    });
    if (counters.length !== 1) {
      return "The next page's address differs from this one's in more than a page number.";
    }
    const counter = counters[0];
    const before = mine.find((candidate) => candidate.key === counter.key)?.value ?? null;
    if (before !== null && !isCount(before)) return "The page number in this page's address is not a number.";
    const how = numbering(before, Number(counter.value));
    if (typeof how === "string") return how;
    const placeholder = how.kind === "page" ? "{page}" : "{offset}";
    const query = theirs.map((parameter) => (parameter === counter ? withValue(parameter.raw, placeholder) : parameter.raw));
    return { kind: how.kind, template: `${here.origin}${pathAndQuery(there.pathname, query)}`, step: how.step };
  }

  if (here.search !== there.search) {
    return "The next page's address differs from this one's in more than a page number.";
  }
  const mine = here.pathname.replace(/\/$/, "").split("/");
  const theirs = there.pathname.replace(/\/$/, "").split("/");
  const trailing = there.pathname.endsWith("/") ? "/" : "";
  const query = parameters(here.search).map((parameter) => parameter.raw);
  // One part of the path counts: /archive/1 to /archive/2.
  if (mine.length === theirs.length) {
    const differing = theirs.map((part, index) => (part !== mine[index] ? index : -1)).filter((index) => index >= 0);
    if (differing.length === 1 && isCount(mine[differing[0]]) && isCount(theirs[differing[0]])) {
      const how = numbering(mine[differing[0]], Number(theirs[differing[0]]));
      if (typeof how === "string") return how;
      const path = [...theirs];
      path[differing[0]] = how.kind === "page" ? "{page}" : "{offset}";
      return { kind: how.kind, template: `${here.origin}${pathAndQuery(path.join("/") + trailing, query)}`, step: how.step };
    }
  }
  // A first page that names no page: /blog to /blog/page/2, or /list to /list/2.
  const added = theirs.slice(mine.length);
  if (theirs.slice(0, mine.length).every((part, index) => part === mine[index]) && added.length >= 1 && added.length <= 2) {
    const count = added[added.length - 1];
    if (isCount(count) && (added.length === 1 || !isCount(added[0]))) {
      const how = numbering(null, Number(count));
      if (typeof how === "string") return how;
      const path = [...theirs];
      path[path.length - 1] = how.kind === "page" ? "{page}" : "{offset}";
      return { kind: how.kind, template: `${here.origin}${pathAndQuery(path.join("/") + trailing, query)}`, step: how.step };
    }
  }
  return "The next page's address differs from this one's in more than a page number.";
}

/** Where the search term is in `address`: written as `{query}`, and whether
 *  it is in the query string (where a listing may leave it off). */
export function withSearchTerm(address: string, term: string): { address: string; inQuery: boolean } | string {
  const wanted = term.trim().toLowerCase();
  if (wanted === "") return { address, inQuery: false };
  const at = address.indexOf("?");
  const path = at < 0 ? address : address.slice(0, at);
  const query = at < 0 ? [] : parameters(address.slice(at + 1));
  const inQuery = query.findIndex((parameter) => parameter.value?.trim().toLowerCase() === wanted);
  if (inQuery >= 0) {
    const written = query.map((parameter, index) => (index === inQuery ? withValue(parameter.raw, "{query}") : parameter.raw));
    return { address: pathAndQuery(path, written), inQuery: true };
  }
  const parts = path.split("/");
  const inPath = parts.findIndex((part) => {
    try {
      return decodeURIComponent(part.replace(/\+/g, " ")).trim().toLowerCase() === wanted;
    } catch {
      return false;
    }
  });
  if (inPath >= 0) {
    parts[inPath] = "{query}";
    return { address: pathAndQuery(parts.join("/"), query.map((parameter) => parameter.raw)), inQuery: false };
  }
  return `"${term.trim()}" is not in this page's address, so searching cannot be written into it.`;
}

/** A provider id from its name, apart from every id in `taken`. */
export function makerId(name: string, taken: string[]): string {
  const stem =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 56) || "website";
  let id = stem;
  for (let n = 2; taken.includes(id); n += 1) id = `${stem}-${n}`;
  return id;
}

const toml = (value: string) => JSON.stringify(value);

/** One field's specification, as an inline table or a selector alone. */
function fieldSpec(field: PickedField, extra: Record<string, string | boolean> = {}): string {
  const parts: string[] = [`path = ${toml(field.path)}`];
  if (field.attribute) parts.push(`attribute = ${toml(field.attribute)}`);
  for (const [key, value] of Object.entries(extra)) {
    parts.push(`${key} = ${typeof value === "boolean" ? String(value) : toml(value)}`);
  }
  return parts.length === 1 ? toml(field.path) : `{ ${parts.join(", ")} }`;
}

/**
 * The manifest the draft describes, or what stands in its way. Each field
 * goes where the engine reads it: the link is the entry's page and tells
 * entries apart; a link's and a picture's addresses are made absolute.
 */
export function makerManifest(draft: MakerDraft, takenIds: string[]): string {
  const name = draft.name.trim();
  if (name === "") throw new Error("Give the integration a name.");
  if (!draft.items) throw new Error("Pick an entry of the list first.");
  const { title, link, image, description, authors, date, download } = draft.fields;
  if (!title) throw new Error("Pick each entry's title.");

  const listing = new URL(draft.listingUrl);
  const paged = draft.paging !== null;
  const address = draft.paging ? draft.paging.template : draft.listingUrl;
  const searched = withSearchTerm(address, draft.searchTerm);
  if (typeof searched === "string") throw new Error(searched);
  const path = searched.address.slice(listing.origin.length) || "/";
  const pageSize = paged ? (draft.paging?.kind === "offset" ? draft.paging.step : draft.pageSize) : null;
  if (paged && (!pageSize || pageSize < 1)) throw new Error("Say how many entries a page holds.");

  const absolute = { then: "absolute_url(@)" };
  const fields: [string, string][] = [
    // What tells entries apart: their own page, or else their title.
    ["id", link ? fieldSpec(link) : fieldSpec(title)],
    ["title", fieldSpec(title)],
  ];
  if (link) fields.push(["landing_page_url", fieldSpec(link, absolute)]);
  if (image) fields.push(["image_url", fieldSpec(image, absolute)]);
  if (description) fields.push(["description", fieldSpec(description)]);
  if (authors) fields.push(["authors", fieldSpec(authors, { all: true, then: "join(', ', @)" })]);
  if (date) fields.push(["publication_date", fieldSpec(date)]);
  if (download) fields.push(["pdf_url", fieldSpec(download, absolute)]);

  const lines = [
    "manifest_version = 2",
    `id = ${toml(makerId(name, takenIds))}`,
    `name = ${toml(name)}`,
    "",
    `## Made by picking the elements of ${draft.listingUrl}.`,
    "## Read, and its files downloaded, through Wilkes's own browser.",
    "[http]",
    `base_url = ${toml(listing.origin)}`,
    'transport = "browser"',
    "",
    "[capabilities.search]",
    `path = ${toml(path)}`,
    'response_format = "html"',
    `items = ${toml(draft.items)}`,
    ...(pageSize ? [`page_size = ${pageSize}`] : []),
    "",
    "[capabilities.search.fields]",
    ...fields.map(([field, spec]) => `${field} = ${spec}`),
  ];
  // A listing takes its keyword only in the query string, where it can be
  // left off; a page that is searched by its path is followed by its search.
  if (!draft.searchTerm.trim() || searched.inQuery) {
    lines.push("", "[capabilities.browse]", `path = ${toml(path)}`, ...(pageSize ? [`page_size = ${pageSize}`] : []));
  }
  if (draft.readAllPagesOnFirstUse && paged) {
    lines.push("", "[feed]", "read_all_pages_on_first_use = true");
  }
  return `${lines.join("\n")}\n`;
}

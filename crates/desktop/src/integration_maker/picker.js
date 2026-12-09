// The integration maker's picker, run in the page the maker's pane shows. It
// defines itself once per page: every command's script starts with this file,
// and a page the pane moves on from takes its picker with it, which is how the
// maker learns the page changed under a pick (`take` answers "idle").
//
// A pick is one click on the page, which then does nothing else: no link is
// followed, no button pressed. What it answers is a CSS selector, written the
// way the integration engine reads one (dom_query): the records' selector over
// the whole page, and each field's relative to one record.
(() => {
  if (window.__wilkesMaker) return;

  const MARK = "data-wilkes-maker";
  const STYLE_ID = "wilkes-maker-style";
  // Fields whose value is an attribute, and of which element.
  const ATTRIBUTE_ROLES = {
    link: { closest: "a[href]", attribute: "href" },
    download: { closest: "a[href]", attribute: "href" },
    image: { closest: "img", attribute: "src" },
  };

  let state = { status: "idle" };
  let overlay = null;
  let label = null;
  let listening = null;

  const escape = (name) => CSS.escape(name);

  // The last part of a class a build tool made up: `linkRow-ddH7S0`,
  // `pageStack-_TN0zS`, `nowrap-HmtdJX` (CSS modules), which a site's next
  // release names otherwise: a short last part that mixes letters with
  // digits, or lower case with upper case the way no word does.
  const hashed = (name) => {
    const last = name.split(/[-_]+/).pop() ?? "";
    if (name === last || !/^[A-Za-z0-9]{5,8}$/.test(last)) return false;
    return (/\d/.test(last) && /[A-Za-z]/.test(last)) || /[a-z][A-Z]|[A-Z]{2}/.test(last);
  };

  // A class worth keeping in a selector: a word a site chose, not a state
  // (active, logged-out, hover:...) or a hash its build tool made up.
  const stable = (name) =>
    /^[A-Za-z_][\w-]*$/.test(name) &&
    !/^(active|selected|current|hover|focus|open|is-|has-|js-)/i.test(name) &&
    !/(^|-)(logged-(in|out)|signed-(in|out)|loading|loaded)(-|$)/i.test(name) &&
    !/[0-9a-f]{6,}/i.test(name) &&
    !hashed(name) &&
    !/^(css|sc|jsx|emotion)-/i.test(name);

  const stepOf = (element) => {
    const classes = [...element.classList].filter(stable).slice(0, 3);
    return element.tagName.toLowerCase() + classes.map((name) => `.${escape(name)}`).join("");
  };

  const all = (selector, root = document) => {
    try {
      return [...root.querySelectorAll(selector)];
    } catch {
      return [];
    }
  };

  // The shortest ending of `steps` that `holds`: a selector with no more of
  // the page's wrappers in it than it needs, so a site that moves its
  // wrappers around keeps being read.
  const shortest = (steps, holds) => {
    for (let k = 1; k < steps.length; k += 1) {
      const candidate = steps.slice(-k).join(" > ");
      if (holds(candidate)) return candidate;
    }
    return steps.join(" > ");
  };

  const sameElements = (a, b) => a.length === b.length && a.every((one, index) => one === b[index]);

  // From `ancestor` (not included) down to `element`: the shortest selector
  // that finds `element` first inside `ancestor`, and in every entry exactly
  // what the whole path finds there.
  const relativePath = (ancestor, element, entries = []) => {
    const steps = [];
    for (let node = element; node && node !== ancestor; node = node.parentElement) {
      steps.unshift(stepOf(node));
    }
    const full = steps.join(" > ");
    const found = entries.map((entry) => all(full, entry));
    return shortest(
      steps,
      (candidate) =>
        all(candidate, ancestor)[0] === element &&
        entries.every((entry, index) => sameElements(all(candidate, entry), found[index])),
    );
  };

  // From the nearest ancestor with an id of its own, or the body, down to
  // `element`, without the place of each step among its siblings: the
  // selector of every element in the same place in the same kind of record,
  // shortened to what selects exactly those.
  const pagePath = (element) => {
    const steps = [];
    for (let node = element; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      if (node !== element && node.id && /^[A-Za-z][\w-]*$/.test(node.id) && document.querySelectorAll(`#${escape(node.id)}`).length === 1) {
        steps.unshift(`#${escape(node.id)}`);
        break;
      }
      steps.unshift(stepOf(node));
    }
    const same = all(steps.join(" > "));
    return shortest(steps, (candidate) => sameElements(all(candidate), same));
  };

  // The record `element` is in: the nearest ancestor that is one of several
  // alike under one parent -- a row of a list, a card of a grid.
  const repeatedAncestor = (element) => {
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      const parent = node.parentElement;
      if (!parent) break;
      const step = stepOf(node);
      const alike = [...parent.children].filter((child) => stepOf(child) === step);
      if (alike.length >= 2) return node;
    }
    return null;
  };

  // The record around a field picked before any record was: the highest
  // ancestor holding no other element of the field's kind.
  const recordAround = (element) => {
    const kind = all(pagePath(element));
    if (kind.length < 2) return null;
    let record = element;
    while (
      record.parentElement &&
      record.parentElement !== document.body &&
      kind.filter((other) => record.parentElement.contains(other)).length === 1
    ) {
      record = record.parentElement;
    }
    return record === element ? repeatedAncestor(element) ?? record : record;
  };

  const text = (element) => (element.innerText ?? element.textContent ?? "").replace(/\s+/g, " ").trim();

  const valueOf = (element, attribute) => {
    if (!attribute) return text(element);
    // The resolved address the browser would follow or show.
    if (attribute === "href" && element.href) return String(element.href);
    if (attribute === "src" && element.currentSrc) return String(element.currentSrc);
    return element.getAttribute(attribute) ?? "";
  };

  // Where an attribute role's value is, from the element clicked: the link
  // or picture it is in, or the one it holds.
  const target = (role, element) => {
    const wanted = ATTRIBUTE_ROLES[role];
    if (!wanted) return element;
    return element.closest(wanted.closest) ?? element.querySelector(wanted.closest);
  };

  const describe = (role, element, items) => {
    if (role === "record") {
      const record = repeatedAncestor(element);
      if (!record) return { error: "Nothing repeats around that element. Click inside one entry of a list." };
      const selector = pagePath(record);
      return { items: selector, count: all(selector).length, sample: text(record).slice(0, 160) };
    }
    if (role === "next") {
      const link = element.closest("a[href]");
      if (!link) return { error: "That is not a link. Click the link to the next page." };
      return { href: String(link.href), sample: text(link).slice(0, 80) };
    }
    let picked = target(role, element);
    // A list of authors clicked whole is read as its items, each one a name.
    if (picked && role === "authors") {
      const children = [...picked.children];
      if (children.length >= 2 && children.every((child) => stepOf(child) === stepOf(children[0]))) {
        picked = children[0];
      }
    }
    if (!picked) {
      const wanted = ATTRIBUTE_ROLES[role].closest === "img" ? "a picture" : "a link";
      return { error: `That is not ${wanted}. Click ${wanted} inside an entry.` };
    }
    let record;
    let recordSelector = items;
    if (items) {
      record = all(items).find((candidate) => candidate.contains(picked));
      if (!record) return { error: "That is outside every entry. Pick it inside one, or pick the entry again." };
    } else {
      record = recordAround(picked);
      if (!record) return { error: "There is only one of those on the page. Pick a whole entry first." };
      recordSelector = pagePath(record);
    }
    const attribute = ATTRIBUTE_ROLES[role]?.attribute ?? null;
    const records = all(recordSelector);
    const path = record === picked ? ":scope" : relativePath(record, picked, records);
    const found = path === ":scope" ? records.length : records.filter((one) => all(path, one).length > 0).length;
    return {
      items: recordSelector,
      path,
      attribute,
      count: records.length,
      found,
      sample: valueOf(picked, attribute).slice(0, 240),
    };
  };

  const highlight = (element) => {
    if (!overlay) return;
    if (!element) {
      overlay.style.display = "none";
      return;
    }
    const rect = element.getBoundingClientRect();
    Object.assign(overlay.style, {
      display: "block",
      left: `${rect.left - 2}px`,
      top: `${rect.top - 2}px`,
      width: `${rect.width + 4}px`,
      height: `${rect.height + 4}px`,
    });
    label.textContent = state.role === "record" ? "Entry" : state.label ?? state.role;
  };

  // What the pointer would pick for the current role.
  const candidate = (element) => {
    if (!element || element === overlay) return null;
    if (state.role === "record") return repeatedAncestor(element);
    if (state.role === "next") return element.closest("a[href]");
    return target(state.role, element);
  };

  const swallow = (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  };

  const stop = () => {
    if (listening) {
      for (const [type, handler] of listening) document.removeEventListener(type, handler, true);
      listening = null;
    }
    overlay?.remove();
    overlay = null;
    label = null;
  };

  const start = (role, roleLabel, items) => {
    stop();
    state = { status: "waiting", role, label: roleLabel };
    overlay = document.createElement("div");
    overlay.setAttribute(MARK, "overlay");
    Object.assign(overlay.style, {
      position: "fixed",
      zIndex: "2147483647",
      pointerEvents: "none",
      border: "2px solid #f97316",
      background: "rgba(249, 115, 22, 0.12)",
      borderRadius: "3px",
      display: "none",
    });
    label = document.createElement("span");
    Object.assign(label.style, {
      position: "absolute",
      top: "-18px",
      left: "-2px",
      font: "600 11px/16px system-ui, sans-serif",
      color: "#fff",
      background: "#f97316",
      padding: "0 4px",
      borderRadius: "3px 3px 0 0",
      whiteSpace: "nowrap",
    });
    overlay.appendChild(label);
    document.documentElement.appendChild(overlay);

    const move = (event) => highlight(candidate(event.target));
    const click = (event) => {
      swallow(event);
      const element = event.target;
      if (!(element instanceof Element)) return;
      const answer = describe(role, element, items);
      stop();
      // The page's own address, which a page that changes tabs by script
      // (Substack's Posts) has moved on to without loading anew.
      state = answer.error
        ? { status: "failed", role, error: answer.error }
        : { status: "picked", role, page: location.href, ...answer };
    };
    const key = (event) => {
      if (event.key !== "Escape") return;
      swallow(event);
      stop();
      state = { status: "cancelled", role };
    };
    listening = [
      ["mousemove", move],
      ["click", click],
      ["mousedown", swallow],
      ["mouseup", swallow],
      ["pointerdown", swallow],
      ["pointerup", swallow],
      ["auxclick", swallow],
      ["dblclick", swallow],
      ["submit", swallow],
      ["keydown", key],
    ];
    for (const [type, handler] of listening) document.addEventListener(type, handler, true);
  };

  // A pick that ended is handed over once; one that has not, or none at all,
  // is said as it is.
  const take = () => {
    const taken = state;
    if (taken.status !== "waiting" && taken.status !== "idle") state = { status: "idle" };
    return taken;
  };

  const cancel = () => {
    stop();
    state = { status: "idle" };
  };

  const clearMarks = () => {
    for (const marked of document.querySelectorAll(`[${MARK}="record"], [${MARK}="field"]`)) {
      marked.removeAttribute(MARK);
    }
  };

  // Outline every record and the fields found in it, and say what the first
  // record holds: how the integration will read this page.
  const preview = (items, fields) => {
    clearMarks();
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = `[${MARK}="record"] { outline: 2px dashed #3b82f6 !important; outline-offset: 2px !important; }
[${MARK}="field"] { outline: 2px solid #f97316 !important; outline-offset: 1px !important; }`;
      document.documentElement.appendChild(style);
    }
    const records = items ? all(items) : [];
    const summary = {};
    for (const field of fields) summary[field.name] = { found: 0, sample: null };
    for (const record of records) {
      record.setAttribute(MARK, "record");
      for (const field of fields) {
        const element = field.path === ":scope" ? record : all(field.path, record)[0];
        if (!element) continue;
        if (element !== record) element.setAttribute(MARK, "field");
        const entry = summary[field.name];
        entry.found += 1;
        if (entry.sample === null) entry.sample = valueOf(element, field.attribute).slice(0, 240);
      }
    }
    return { records: records.length, fields: summary };
  };

  const clearPreview = () => {
    clearMarks();
    document.getElementById(STYLE_ID)?.remove();
  };

  window.__wilkesMaker = { start, take, cancel, preview, clearPreview };
})();

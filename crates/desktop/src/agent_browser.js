// What the agent does in its browser's page: list the elements it can act on,
// each under a ref, and act on one by its ref. Evaluated as an expression, a
// function of the operation and its arguments, that answers with a JSON
// string: {"ok": result} or {"error": message}.
//
// Refs live in the page, on a property of its window the page does not
// enumerate, so a page that replaces its document forgets them: the agent is
// told to list again. An element keeps its ref for as long as it stays in the
// page, however often it is listed.
//
// Actions are the page's own events, not the user's input: a page sees them
// as untrusted, and a key pressed does not do what the browser itself would
// do with it, except Enter in a form's field, which submits the form.
((op, args) => {
  const KEY = "__wilkesAgent";
  let agent = window[KEY];
  if (!agent) {
    agent = { next: 1, byRef: new Map(), refOf: new WeakMap() };
    Object.defineProperty(window, KEY, { value: agent, enumerable: false, configurable: true });
  }

  const INTERACTIVE = [
    "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary",
    "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=switch]",
    "[role=tab]", "[role=menuitem]", "[role=menuitemcheckbox]", "[role=menuitemradio]",
    "[role=option]", "[role=combobox]", "[role=textbox]", "[role=searchbox]",
    "[role=slider]", "[role=spinbutton]", "[role=treeitem]",
    "[contenteditable='']", "[contenteditable=true]", "[onclick]",
    "[tabindex]:not([tabindex='-1'])",
  ].join(",");

  const clean = (text) => (text ?? "").replace(/\s+/g, " ").trim();
  // Cut by characters, never through one.
  const cut = (text, most) => {
    const chars = [...clean(text)];
    return chars.length > most ? chars.slice(0, most - 1).join("") + "…" : chars.join("");
  };

  // Every element matching INTERACTIVE, in document order, from the page,
  // its open shadow roots and the frames of the page's own origin.
  const collect = (root, found) => {
    for (const element of root.querySelectorAll(INTERACTIVE)) found.push(element);
    for (const host of root.querySelectorAll("*")) {
      if (host.shadowRoot) collect(host.shadowRoot, found);
      if (host.tagName === "IFRAME" || host.tagName === "FRAME") {
        let inner = null;
        try {
          inner = host.contentDocument;
        } catch (_) {
          // Another site's frame: not ours to read.
        }
        if (inner) collect(inner, found);
      }
    }
    return found;
  };

  const viewOf = (element) => element.ownerDocument.defaultView;

  const shown = (element) => {
    if (!element.getClientRects().length) return false;
    const style = viewOf(element).getComputedStyle(element);
    if (style.visibility === "hidden" || style.visibility === "collapse") return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };

  // The element's box in the top page's viewport, across the frames it is in.
  const boxInTop = (element) => {
    const box = element.getBoundingClientRect();
    let x = box.left;
    let y = box.top;
    let view = viewOf(element);
    while (view !== window && view.frameElement) {
      const frame = view.frameElement.getBoundingClientRect();
      x += frame.left;
      y += frame.top;
      view = view.parent;
    }
    return { x, y, width: box.width, height: box.height };
  };

  const inView = (element) => {
    const box = boxInTop(element);
    return box.x < innerWidth && box.y < innerHeight && box.x + box.width > 0 && box.y + box.height > 0;
  };

  const INPUT_ROLES = {
    checkbox: "checkbox", radio: "radio", button: "button", submit: "button", reset: "button",
    image: "button", range: "slider", number: "spinbutton", search: "searchbox", file: "file",
    color: "color", date: "date", "datetime-local": "date", month: "date", time: "time", week: "date",
  };

  const roleOf = (element) => {
    const role = element.getAttribute("role");
    if (role) return role.split(/\s+/)[0];
    switch (element.tagName) {
      case "A": return "link";
      case "BUTTON": case "SUMMARY": return "button";
      case "SELECT": return element.multiple || element.size > 1 ? "listbox" : "combobox";
      case "TEXTAREA": return "textbox";
      case "INPUT": return INPUT_ROLES[(element.type || "text").toLowerCase()] ?? "textbox";
    }
    return element.isContentEditable ? "textbox" : "clickable";
  };

  const isField = (element) => element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.tagName === "SELECT";

  const nameOf = (element) => {
    const doc = element.ownerDocument;
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\s+/)
        .map((id) => doc.getElementById(id))
        .filter(Boolean)
        .map((label) => label.innerText || label.textContent)
        .join(" ");
      if (clean(text)) return cut(text, 120);
    }
    const label = element.getAttribute("aria-label");
    if (clean(label)) return cut(label, 120);
    if (element.labels && element.labels.length) {
      const text = [...element.labels].map((label) => label.innerText || label.textContent).join(" ");
      if (clean(text)) return cut(text, 120);
    }
    if (element.tagName === "INPUT") {
      const type = (element.type || "").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") return cut(element.value || type, 120);
      if (type === "image") return cut(element.alt, 120);
    }
    if (!isField(element)) {
      const text = element.innerText || element.textContent;
      if (clean(text)) return cut(text, 120);
      const image = element.querySelector("img[alt]");
      if (image && clean(image.alt)) return cut(image.alt, 120);
    }
    return cut(
      element.getAttribute("placeholder") || element.getAttribute("title") || element.getAttribute("name") || "",
      120,
    );
  };

  const valueOf = (element) => {
    if (element.tagName === "SELECT") {
      const chosen = [...element.selectedOptions].map((option) => clean(option.text));
      return cut(chosen.join(", "), 200);
    }
    if (element.tagName === "TEXTAREA") return cut(element.value, 200);
    if (element.tagName === "INPUT") {
      const type = (element.type || "text").toLowerCase();
      // Never a password's; and a box that is on or off says so by checked.
      if (type === "password" || type === "checkbox" || type === "radio" || type === "file") return undefined;
      if (INPUT_ROLES[type] === "button") return undefined;
      return cut(element.value, 200);
    }
    if (element.isContentEditable) return cut(element.innerText, 200);
    return undefined;
  };

  const checkedOf = (element) => {
    if (element.tagName === "INPUT" && (element.type === "checkbox" || element.type === "radio")) {
      return element.checked;
    }
    const checked = element.getAttribute("aria-checked") ?? element.getAttribute("aria-pressed");
    return checked === null ? undefined : checked === "true";
  };

  const refFor = (element) => {
    let ref = agent.refOf.get(element);
    if (!ref) {
      ref = `e${agent.next++}`;
      agent.refOf.set(element, ref);
      agent.byRef.set(ref, new WeakRef(element));
    }
    return ref;
  };

  const find = (ref) => {
    const element = agent.byRef.get(ref)?.deref();
    if (!element || !element.isConnected) {
      throw new Error(`No element ${ref} on this page any more; call browser_elements again`);
    }
    return element;
  };

  const usable = (element, ref) => {
    if (element.disabled || element.getAttribute("aria-disabled") === "true") {
      throw new Error(`${ref} is disabled`);
    }
  };

  const centre = (element) => {
    element.scrollIntoView({ block: "center", inline: "center" });
    const box = element.getBoundingClientRect();
    return { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  };

  const click = (element) => {
    const view = viewOf(element);
    const mouse = { bubbles: true, cancelable: true, composed: true, view, button: 0, ...centre(element) };
    const pointer = { ...mouse, pointerId: 1, pointerType: "mouse", isPrimary: true };
    element.dispatchEvent(new view.PointerEvent("pointerdown", pointer));
    element.dispatchEvent(new view.MouseEvent("mousedown", mouse));
    element.focus?.({ preventScroll: true });
    element.dispatchEvent(new view.PointerEvent("pointerup", pointer));
    element.dispatchEvent(new view.MouseEvent("mouseup", mouse));
    element.click();
  };

  // Legacy key codes, for pages that still read them.
  const KEY_CODES = {
    Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, " ": 32,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    Home: 36, End: 35, PageUp: 33, PageDown: 34,
  };

  const keyEvent = (view, type, key) => {
    const event = new view.KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true });
    const code = KEY_CODES[key] ?? ([...key].length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    Object.defineProperty(event, "keyCode", { get: () => code });
    Object.defineProperty(event, "which", { get: () => code });
    return event;
  };

  // What has the focus, inside any frame of the page's own origin.
  const focused = () => {
    let element = document.activeElement;
    while (element && (element.tagName === "IFRAME" || element.tagName === "FRAME")) {
      let inner = null;
      try {
        inner = element.contentDocument;
      } catch (_) {
        break;
      }
      if (!inner || !inner.activeElement) break;
      element = inner.activeElement;
    }
    return element || document.body;
  };

  const press = (element, key) => {
    const view = viewOf(element);
    const down = element.dispatchEvent(keyEvent(view, "keydown", key));
    if (down && (key === "Enter" || [...key].length === 1)) {
      element.dispatchEvent(keyEvent(view, "keypress", key));
    }
    element.dispatchEvent(keyEvent(view, "keyup", key));
    // The one default a key's events are given: Enter in a form's field
    // submits the form, as the browser would.
    if (down && key === "Enter" && element.form && element.tagName === "INPUT") {
      element.form.requestSubmit();
    }
  };

  const type = (element, ref, text, submit) => {
    usable(element, ref);
    const view = viewOf(element);
    centre(element);
    element.focus();
    if (element instanceof view.HTMLInputElement || element instanceof view.HTMLTextAreaElement) {
      if (element.readOnly) throw new Error(`${ref} is read-only`);
      const prototype = element instanceof view.HTMLInputElement
        ? view.HTMLInputElement.prototype
        : view.HTMLTextAreaElement.prototype;
      // The prototype's setter, which frameworks that track a field's value
      // through its own setter still hear.
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, text);
      element.dispatchEvent(new view.InputEvent("input", {
        bubbles: true, composed: true, inputType: "insertText", data: text,
      }));
      element.dispatchEvent(new view.Event("change", { bubbles: true }));
    } else if (element.isContentEditable) {
      const selection = view.getSelection();
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
      // Replaces the selection and fires the input events an editor listens to.
      element.ownerDocument.execCommand("insertText", false, text);
    } else {
      throw new Error(`${ref} is not a field to type into`);
    }
    if (submit) {
      if (element.form) element.form.requestSubmit();
      else press(element, "Enter");
    }
  };

  const select = (element, ref, wanted) => {
    usable(element, ref);
    const view = viewOf(element);
    if (!(element instanceof view.HTMLSelectElement)) {
      throw new Error(`${ref} is not a select; click the option it shows instead`);
    }
    const options = [...element.options];
    const option = options.find((option) => option.value === wanted)
      ?? options.find((option) => clean(option.text) === clean(wanted))
      ?? options.find((option) => clean(option.text).toLowerCase() === clean(wanted).toLowerCase());
    if (!option) {
      const offered = options.slice(0, 30).map((option) => clean(option.text)).join(", ");
      throw new Error(`${ref} has no option ${wanted}; it offers: ${offered}`);
    }
    centre(element);
    option.selected = true;
    element.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new view.Event("change", { bubbles: true }));
  };

  // What scrolls the middle of the view: the nearest element around it that
  // scrolls by itself, or the page.
  const scroller = () => {
    let element = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    while (element && element !== document.body && element !== document.documentElement) {
      const overflow = getComputedStyle(element).overflowY;
      if (/(auto|scroll|overlay)/.test(overflow) && element.scrollHeight > element.clientHeight) {
        return element;
      }
      element = element.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  };

  const ops = {
    elements({ query, limit }) {
      const needle = query ? clean(query).toLowerCase() : null;
      const seen = new Set();
      const matched = [];
      for (const element of collect(document, [])) {
        if (seen.has(element) || !shown(element)) continue;
        seen.add(element);
        const role = roleOf(element);
        const name = nameOf(element);
        const href = element.tagName === "A" && element.href ? cut(element.href, 300) : undefined;
        if (needle && ![role, name, href ?? ""].join(" ").toLowerCase().includes(needle)) continue;
        matched.push({ element, role, name, href });
      }
      const elements = matched.slice(0, limit).map(({ element, role, name, href }) => ({
        ref: refFor(element),
        role,
        name,
        value: valueOf(element),
        href,
        checked: checkedOf(element),
        disabled: element.disabled === true || element.getAttribute("aria-disabled") === "true",
        in_view: inView(element),
      }));
      return { url: location.href, title: document.title, elements, total: matched.length };
    },
    click({ ref }) {
      const element = find(ref);
      usable(element, ref);
      click(element);
    },
    type({ ref, text, submit }) {
      type(find(ref), ref, text, submit);
    },
    select({ ref, option }) {
      select(find(ref), ref, option);
    },
    press_key({ ref, key }) {
      let element;
      if (ref) {
        element = find(ref);
        element.focus?.();
      } else {
        element = focused();
      }
      press(element, key);
    },
    scroll({ ref, down }) {
      if (ref) {
        find(ref).scrollIntoView({ block: "center", inline: "center" });
      } else {
        const target = scroller();
        target.scrollBy(0, (down ? 1 : -1) * (target.clientHeight || innerHeight) * 0.85);
      }
    },
    back() {
      history.back();
    },
    forward() {
      history.forward();
    },
    where() {
      return { url: location.href, title: document.title };
    },
  };

  try {
    const run = ops[op];
    if (!run) throw new Error(`Unknown operation ${op}`);
    return JSON.stringify({ ok: run(args ?? {}) ?? null });
  } catch (error) {
    return JSON.stringify({ error: String(error?.message ?? error) });
  }
})

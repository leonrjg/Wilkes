// Screenshot the reader of a running wilkes-server in headless Chrome.
//
//   node scripts/ui-screenshot/shot.mjs <url> <out-prefix> <width> <file-name> [steps-json]
//
// Opens <url>, clicks <file-name> in the file tree, and writes
// <out-prefix>-0.png: the tab strip, the reader bar and the top of the
// document. Each step then runs and is followed by another numbered shot:
//   {"click": "<aria-label>"}   click the element with that aria-label
//   {"hover": "<aria-label>"}   dispatch mouseover on it
//   {"js": "<expression>"}      evaluate in the page
//   {"wait": "<expression>"}    until it is truthy in the page, for up to 90 s
// It also prints the reader bar's height after each shot.
//
// THEME=light|dark forces the theme. CLIP=full shoots the whole window rather
// than the top of the document, HEIGHT=<px> tall (800 unless set). Needs Node 22+ (built-in WebSocket)
// and Google Chrome in /Applications. See README.md for serving and seeding.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [url, out, width, fileName, stepsJson] = process.argv.slice(2);
if (!url || !out || !width || !fileName) {
  console.error("usage: node shot.mjs <url> <out-prefix> <width> <file-name> [steps-json]");
  process.exit(2);
}
const steps = stepsJson ? JSON.parse(stepsJson) : [];
const height = Number(process.env.HEIGHT ?? 800);
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), "wilkes-shot-"));
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  `--window-size=${width},${height}`, "--hide-scrollbars", "about:blank",
], { stdio: "ignore" });
// Chrome keeps writing its profile until it has exited.
const finish = async (code) => {
  const exited = new Promise((r) => chrome.once("exit", r));
  chrome.kill();
  await exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(code);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let targets;
for (let i = 0; i < 50 && !targets; i++) {
  try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch { await sleep(200); }
}
if (!targets) { console.error("Chrome did not start"); await finish(1); }
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}) => new Promise((r) => {
  const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params }));
});
const evalJs = async (expression) =>
  (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;

await send("Emulation.setDeviceMetricsOverride", { width: Number(width), height, deviceScaleFactor: 2, mobile: false });
await send("Page.enable");
await send("Page.navigate", { url });
await sleep(3000);
if (process.env.THEME) {
  await evalJs(`document.documentElement.classList.remove("light","dark"); document.documentElement.classList.add(${JSON.stringify(process.env.THEME)})`);
}

const opened = await evalJs(`(() => {
  const els = [...document.querySelectorAll('button,[role=treeitem],div,span,a')]
    .filter((e) => e.textContent.trim() === ${JSON.stringify(fileName)} && e.offsetParent);
  const el = els[els.length - 1];
  if (!el) return false;
  el.scrollIntoView();
  ['pointerdown','mousedown','pointerup','mouseup','click'].forEach((t) => el.dispatchEvent(new MouseEvent(t, { bubbles: true })));
  return true;
})()`);
if (!opened) {
  const { result } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(`${out}-full.png`, Buffer.from(result.data, "base64"));
  console.error(`"${fileName}" is not in the file tree; wrote ${out}-full.png. Page text:`);
  console.error((await evalJs("document.body.innerText")).slice(0, 800));
  await finish(1);
}
await sleep(3500);

let n = 0;
const shoot = async () => {
  const rect = await evalJs(`(() => {
    const r = document.querySelector('[role=tabpanel]').getBoundingClientRect();
    return { x: r.x, y: Math.max(0, r.y - 110), w: r.width, h: 150 };
  })()`);
  const { result } = await send("Page.captureScreenshot", {
    format: "png",
    ...(process.env.CLIP === "full"
      ? {}
      : { clip: { x: rect.x, y: rect.y, width: rect.w, height: rect.h, scale: 1 } }),
  });
  const file = `${out}-${n++}.png`;
  writeFileSync(file, Buffer.from(result.data, "base64"));
  const barHeight = await evalJs(`document.querySelector('[role=tabpanel]').previousElementSibling.getBoundingClientRect().height`);
  console.log(`${file}: reader bar ${barHeight}px`);
};
await shoot();
for (const step of steps) {
  if (step.click) {
    const found = await evalJs(`(() => { const el = document.querySelector('[aria-label=${JSON.stringify(step.click)}]'); if (!el) return false; el.click(); return true; })()`);
    if (!found) console.error(`no element labelled "${step.click}"`);
  }
  if (step.hover) await evalJs(`document.querySelector('[aria-label=${JSON.stringify(step.hover)}]')?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
  if (step.js) await evalJs(step.js);
  if (step.wait) {
    const until = Date.now() + 90_000;
    while (!(await evalJs(step.wait))) {
      if (Date.now() > until) { console.error(`gave up waiting for ${step.wait}`); await shoot(); await finish(1); }
      await sleep(150);
    }
  }
  await sleep(800);
  await shoot();
}
ws.close();
await finish(0);

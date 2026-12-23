// Open the web UI as a visitor does, and fail on anything that goes wrong in it.
//
//   node scripts/visit_page.mjs <url> [text the page must show]
//
// A request answered with an error or not at all, an error on the console and an
// uncaught exception are each printed, and make the exit status 1. See chrome.mjs
// for what it needs.
import { openPage, sleep } from "./chrome.mjs";

const QUIET_MS = 3000;
const LIMIT_MS = 60_000;

const [url, expected] = process.argv.slice(2);
if (!url) {
  console.error("usage: node visit_page.mjs <url> [text the page must show]");
  process.exit(2);
}
const page = await openPage(1400, 900);
const problems = [];
const requests = new Map();
let last = Date.now();
const heard = () => { last = Date.now(); };
const problem = (text) => { heard(); problems.push(text); };
const path = (address) => address.startsWith(url) ? "/" + address.slice(url.length).replace(/^\//, "") : address;

page.on("Network.requestWillBeSent", ({ requestId, request }) => {
  heard();
  requests.set(requestId, `${request.method} ${path(request.url)}`);
});
page.on("Network.responseReceived", ({ requestId, response }) => {
  heard();
  if (response.status >= 400) problem(`${requests.get(requestId)} answered ${response.status}`);
});
page.on("Network.loadingFailed", ({ requestId, errorText, canceled }) => {
  if (!canceled) problem(`${requests.get(requestId)} failed: ${errorText}`);
});
page.on("Runtime.consoleAPICalled", ({ type, args }) => {
  if (type === "error" || type === "assert") {
    problem(`console: ${args.map((a) => a.value ?? a.description?.split("\n")[0] ?? a.type).join(" ")}`);
  }
});
page.on("Runtime.exceptionThrown", ({ exceptionDetails: e }) => {
  problem(`uncaught: ${e.exception?.description?.split("\n")[0] ?? e.text}`);
});

try {
  for (const domain of ["Network", "Runtime", "Page"]) await page.send(`${domain}.enable`);
  const { result } = await page.send("Page.navigate", { url });
  if (result.errorText) problem(`${url} did not open: ${result.errorText}`);
  const started = Date.now();
  const shows = async () => page.evalJs(expected
    ? `document.body.innerText.includes(${JSON.stringify(expected)})`
    : `document.getElementById("root")?.childElementCount > 0`);
  while (Date.now() - started < LIMIT_MS && (Date.now() - last < QUIET_MS || !(await shows()))) await sleep(200);
  if (!(await shows())) problem(expected ? `the page never showed "${expected}"` : "the page stayed blank");
} finally {
  await page.close();
}
for (const text of problems) console.error(text);
if (!problems.length) console.log(`${url} opened without errors.`);
process.exit(problems.length ? 1 : 0);

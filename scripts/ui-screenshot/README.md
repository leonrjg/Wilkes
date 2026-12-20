# Screenshots of the real UI, without Tauri

For checking a UI change by eye: serve a built UI from `wilkes-server`, seed it
with a few documents, and screenshot the reader in headless Chrome. Comparing
before and after takes two servers, one per build.

```bash
# 1. Build the server (once) and the UI, "before" and/or "after".
cargo build --bin wilkes-server
(cd ui && npx vite build --outDir /tmp/wilkes-shots/dist-after --emptyOutDir)

# 2. Serve it on a scratch data dir (keep it running).
target/debug/wilkes-server --data-dir /tmp/wilkes-shots/data --dist-dir /tmp/wilkes-shots/dist-after --port 4812

# 3. Seed documents (copies; never point the server at the real library).
scripts/ui-screenshot/seed.sh 4812 /tmp/wilkes-shots/paper.pdf /tmp/wilkes-shots/notes.md

# 4. Screenshot: open paper.pdf at 1400px wide, then click "Edit document".
node scripts/ui-screenshot/shot.mjs http://127.0.0.1:4812/ /tmp/wilkes-shots/after 1400 paper.pdf '[{"click":"Edit document"}]'
THEME=light node scripts/ui-screenshot/shot.mjs http://127.0.0.1:4812/ /tmp/wilkes-shots/light 900 notes.md
```

For a panel beside the document rather than its top, shoot the whole window
with `CLIP=full HEIGHT=900`, and use a `{"wait": "<expression>"}` step for
anything a model has to finish first.

`shot.mjs` writes `<prefix>-0.png`, `-1.png`, … (one after opening and one
after each step) and prints the reader bar's height. Its header documents the
steps it understands. To take a different part of the page, change the clip in
`shoot()`.

Notes:
- `wilkes-server --help` fails with "Read-only file system": run it with real
  arguments instead.
- The UI built from this checkout needs a server built from it too. A stale
  binary can miss endpoints the UI calls.
- Semantic search is not set up on a fresh data dir, so panels that need the
  index (topics) show as disabled.
- Headless Chrome is Chromium, not the desktop app's WebKit. For bugs that only
  happen in WebKit, drive a WKWebView instead.

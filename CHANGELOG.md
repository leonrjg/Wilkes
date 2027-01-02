# Changelog

## Unreleased

### Added

- "Define", beside Bookmark when a term is selected in a document, says what it means there. Definitions come from English Wikipedia, downloaded once in Settings › Integrations › Definitions (about 1.9 GB, 3 GB on disk) and looked up on this computer, so a lookup sends nothing anywhere. A term that can mean several things has all of its meanings listed; with a decision model chosen in Settings › LOVM, Wilkes picks the one the words around it call for, and says so when none of them fits.
- LOVM gives the definition of a term your draft leaves unexplained, when you ask for it at the mark.
- `GET /api/definitions` lists what definitions can be taken from and what is held. `POST` and `DELETE /api/definitions/sources/{source}` download and remove one, and `POST /api/definitions/lookup` looks a term up at a place in a document.
- Search results come in pages. Previous and next are under the list whenever there is more than one page, and a search goes on until the library has nothing further to show. Documents already read for one page are not read again for the next. Agents and the HTTP API ask for a page with `page`, counted from 1; the answer says whether another follows.
- The file list can be sorted by clusters: the folder's documents in groups by subject, across its subfolders, from the vectors semantic search already stores. The documents decide how many groups there are, and what the whole folder is about does not hide how they differ. It needs the index, not the embedding model. With a decision model chosen in Settings › LOVM, the clusters to study first come first; without one, the largest does.

### Changed

- "Max results" in Settings is now "Results per page". It was a limit: nothing past it could be reached.
- A combined search takes exact matches and related passages in turn. A word that occurs often used to fill the whole list with exact matches from a few documents.
- In LOVM, the Predictability tint only shades sentences the reader could largely have predicted. It used to shade every sentence by how it compared with the rest of the draft.
- LOVM no longer calls the first words of a draft unexpected, and finds other slips more often for it.
- LOVM's reasoning checker says itself why a sentence does not seem to hold, without a language model or a second download. GPRM 4B, which used to explain FoVer's marks, can be chosen as the checker in its place. It is much slower.
- LOVM says which sentences your library has something on, with the lines and the page, which opens at a click. It compares each sentence with the lines nearest to it, not with whole passages, and lists what it finds under Notes in the review, without a mark in the text. When the reasoning checker doubts a sentence and your library backs what it says is wrong, that is noted too. Both need a decision model and are found under Settings › LOVM. They replace "At odds with your library", which found nothing on real pages; if you changed that decision, your version is kept as your own.
- A decision of your own can be only a note: listed in the review, with no mark in the text.
- LOVM is set up with one switch in Settings › LOVM. Turning it on downloads a reader that suits the computer, loads it, and measures what it can be trusted to find; it used to take choosing a model, switching the reader on and starting the measurement by hand. Another reader, and the models that add to it, are below the switch and optional.
- LOVM measures new models by itself, after a change of model too, once they have all loaded. A measurement you cancel is not started again until you ask, change a model or restart Wilkes.
- Marks the reader is less sure of are shown, outlined, unless you switch them off. They used to be hidden at first, which with some readers left nothing to see. If you have LOVM settings already, yours is kept.
- The reader has no switch of its own any more: it is in memory while drafts are read, and not otherwise. In the settings file and over HTTP, `reader.enabled` is gone; `lovm.enabled` decides.
- Measuring the signals takes far fewer texts, and says it is counting texts. They are measured again after this update.
- Plain text files are edited on the same page as Markdown: its typeface, size and width, with no fold gutter. They are not read as Markdown. Code keeps the monospace editor.
- In LOVM, a marked sentence is underlined with a hairline, dotted where the reader is less sure. The underlines were heavy enough to make a draft with many marks hard to read.
- Next mark and Previous mark come round from the last mark to the first, and back.
- The reader's remarks are shown in the box that appears when the pointer rests on a marked sentence, and no longer as cards in the text or beside it. That box is plain, and opens where the pointer is, not at the start of the sentence. A remark that could not be written is passed over, and the others are still written.
- LOVM's review is plain rows: a mark is named in text with the dot it has beside the draft, where there were coloured pills, cards, rails and bars.

### Fixed

- An exact search shows the same first results every time. Which documents got a place under the limit used to depend on which were read fastest.
- Searching all libraries by meaning no longer fails when it needs more than 4,096 passages, as it could with no limit set or with a collection or tag that few of the nearest passages belong to.
- A search result's file name is shown in full when the pointer rests on it.
- A search whose results arrive in quick succession, as they can while an index is being built, no longer fails with "Minified React error #185".
- Files and folders dropped on a window are added again once a browser pane has been opened in it. From then until the app was restarted, or the pane closed, drops did nothing; the agent's browser kept it so even after it was closed, because that one is only hidden.
- The reader's remarks are no longer drawn on top of the text.
- A reader's remark that only repeats its sentence is not shown. Small language models write those.
- LOVM's dots beside the text no longer drift left into the line numbers, and the text does not move when the first mark arrives.
- Embedding on another Wilkes installs the model there when it is missing. With a built-in SBERT model such as e5-small-v2, the other instance said the download was done without downloading anything, then refused to embed with `MODEL_NOT_INSTALLED`. The fix is in the instance that embeds, so that one has to be updated.
- Turning on embedding on another Wilkes, or starting with it on, downloads the index's model there if it is missing, with its progress shown and Cancel to stop waiting for it. It used to ask you to download the model from the model list first.
- With semantic search switched off, the editor said "Semantic index is not available" after every pause in typing. The index was there: completions need the embedding model, which is not loaded while semantic search is off. The editor now says so where it said "Ready", and asks for no completion.

### Removed

- Sixteen of LOVM's signals, which were wrong, silent or no better than chance on real texts, and the marks that rested on them: Sets up, Pays off, Dangling, Unprepared, Against thesis, Early break, Wrong link, Missing link and Great. Drafts kept with those marks still open.
- LOVM's "Reader's takeaway" and "What the reader holds at the caret". The takeaway was often nonsense.

## 1.0.10 - 2026-12-22

Released as a container image only; the desktop apps stay at 1.0.1.

### Fixed

- In the container, semantic search with a FastEmbed model works again after a restart. The model was downloaded to a folder where it was not looked for again. One already downloaded is moved into place at the next start, and indexes are kept. The same happened anywhere `HF_HOME` was set.
- In a browser, the search bar takes the full width of its row in a wide window.
- A library that has not been indexed yet no longer logs "getIndexStatus failed: 500" on every visit. `GET /api/embed/status` answers `null` for it, and an error only for an index that cannot be read.

## 1.0.9 - 2026-12-22

Released as a container image only; the desktop apps stay at 1.0.1.

### Upgrading from 1.0.1

- There is no way back without a backup: 1.0.1 cannot list files, tags or bookmarks, or search, in a data folder 1.0.9 has opened. Copy the folder first if you may want to return.
- The setting for which side bookmarks dock on is gone. Bookmarks, the topic cloud and citations dock on the right.

### Added

- The document editor can read a draft over your shoulder (Settings › LOVM, off by default): a language model reads it as a first-time reader would, and the editor shows what happened to that reader. A badge after a sentence says they stumbled, are waiting for something promised, have read this before, doubt the claim, or found it striking, among others; outlined badges rest on less certain signals and can be switched off. Where a badge is about particular words, such as a term the reader does not know, those words are underlined. Above the text a single row counts the marks, goes to the next and the previous, and follows how the reader is doing across the piece; its View menu tints the text by how predictable it is, by its tone, or by what a chosen sentence depends on, and says which of these need the signals measured first and which the reader in use cannot show. Review opens a list of the marks, each led by what happened to the reader, with the one at the caret opened: why it was made, in words and with its evidence, a rewrite to accept or not, and dismissing it, for a common reason in two clicks. The panel also compares the marks of two versions of the draft, and holds a brief (thesis, audience, tone, outline, notes), saved as it is typed. Brief, dismissed marks and versions are kept with the document and followed when it is renamed. Nothing is claimed until the signals have been validated on the models in use, and the editor says so until they are: Measure the signals, the second step in the settings, plants known flaws in bundled essays, and in your own earlier documents if you choose some, and lists for every signal how well it found them and how far it is trusted. A measurement that is cancelled, or interrupted by quitting, goes on from where it stopped the next time. It reads each stretch of text once for all the signals that ask about it, where the reader can, and stops trying a signal that has found almost none of one kind of flaw in its first 12 texts of that kind. Doubted claims are validated apart for facts about named things, for numbers and comparisons, and for general claims, which readers are not equally good at. Changing a model asks for it again.
- A reading model role, beside embedding and generation: a base language model asked how expected a text is rather than to write one. It runs in the Python worker in a process of its own, with its own model list and device setting. On Apple silicon a second engine, MLX, reads with quantised models, which are larger for the same memory but give no attention or input attribution, so the signals that need those stay unavailable. Each model is listed with the memory it takes beside what the computer has. A second embedding model can be chosen to measure voice with, which the index never uses, and for some readers a dictionary of interpretable features can be downloaded. On the server, `GET /api/reader/ready`, `/api/reader/models`, `/api/reader/models/size?model_id=`, `POST /api/reader/load` and `POST /api/lovm/<command>`.
- A custom integration can be made from a website by pointing at it: Add integration › Pick parts of a website in Settings › Integrations › Custom opens a browser on the site beside what an integration needs. Open the page that lists what you want (an archive, the latest articles, a search's results), pick one entry and then its title, link, image, description, authors, date and download link by clicking them in the page, and click the link to the next page to say how its pages are numbered (a page number or an offset, in the address's query or its path). Words the page shows results for become where a search writes its own. What is picked is outlined in the page, with how many entries each was found in. Check reads it once as Wilkes will, through its browser, and shows what it found; Save saves it as an integration, switched on. Edit on a made integration's row (its manifest is under the row's ⋯ menu), or the edit button on a feed that follows one, opens it in the maker again on the page its elements were picked on, with those picks; anything written into its manifest by hand that the maker cannot show is named first, as what saving from the maker would write over. Feeds › Add has the same maker for a site with no feed ("pick its listing's parts"): Save and follow saves the integration and follows its listing, or the words its page searched for. A made manifest records where its elements were picked under `[maker]` (`listing_url`, `search_term`), which nothing else reads. Desktop app only.
- A custom integration can be read through the desktop app's own browser instead of Wilkes's HTTP client, with `[http] transport = "browser"`: every request opens in that browser, signed in wherever you signed in there, and is answered with the page as its scripts have drawn it, given a few seconds to draw the records it lists; a result's file is downloaded there too. It suits a site that refuses a plain client or draws its listing with script. Such a manifest reads HTML only, sends no headers of its own and runs no program, and it works only while the desktop app is running. Integrations made from a website are read this way.
- A custom integration can say how many records a page holds for a service that sizes its own pages, with `page_size` on search or browse: `{offset}` then counts in pages of that size, every record a page holds is kept, and a feed takes a page holding fewer as the last.
- A custom integration can ask to be read whole the first time a feed follows it, with `[feed] read_all_pages_on_first_use = true` ("Read all pages on first use" in the maker): the feed's first refresh reads every page, up to 200, and puts every item in the inbox, rather than the newest ten.
- The chat's agent can drive the agent browser, not only open and read pages in it. `browser_elements` lists the links, buttons, fields, checkboxes and selects of the page it shows, each under a ref, with its role, name, a field's value (never a password's), a link's address and whether it is in view; same-origin frames and open shadow roots are included. `browser_act` navigates, clicks, types (replacing a field's text, and submitting its form if asked), selects an option, presses a key, scrolls, or goes back, forward or reload, by ref, then waits for any page the action opens and says where the browser is. A download an action starts is not kept; the agent fetches files with `download` as before. `browser_screenshot` returns a PNG of the page, at most 1280 pixels wide. `read_web_page` without `url` reads the page as the agent left it. Listing and screenshots run without asking; every `browser_act` asks for permission first, as `download` does. Actions are the page's own events, so a page sees them as script rather than the user, and a key pressed does nothing the browser itself would do with it, except Enter in a form's field, which submits the form.
- The file list can be sorted by reading order: the documents that others in the folder build on come first. A document's subjects are the phrases of its title, file name and folders that its own text uses, and a document comes after the ones whose subjects its text names; between documents on the same subject, level words ("Introduction", "Advanced") and volume numbers decide, and a citation between two of them counts too. Each row says where it stands (a foundation, a bridge, a specialised text) and what it comes after, with the reasons on hover. Documents nothing ties to the others are listed as readable at any time, and ones with no text read yet or no subject found are listed as not placed, never given a position. A theme (one of the folder's subjects, or any phrase of up to four words) ranks the documents by how much of each discusses it instead. It reads the stored text of the library and runs no model; the level words are English and names are matched literally. Also `POST /api/reading-order`.
- A folder can be tidied up: Tidy up… in a root's menu in the strip at the top, or in a folder's menu in the sidebar tree, suggests where each document directly in it belongs among the library's other folders, and moves the ones you keep ticked. A folder is judged by the documents already in it and by its name, so an empty folder made for the purpose is matched by its name alone; a folder that holds only folders is not offered. Documents are compared by the semantic index, as related documents are, and a document it does not hold gets no suggestion and stays. A document that fits two folders about equally is marked a close call and left unticked. Each document lists its best few folders to choose from instead. Desktop app only, as moving files is.
- A desktop Wilkes can run its embeddings on another Wilkes: Settings › Semantic Search › Models › Embed on another Wilkes takes the other instance's HTTP API address, and its token when it requires one. Index builds, search queries, managed corpora and LOVM's style embedder all embed there, with the model chosen here; the library, the index and extraction stay on this machine. The model list shows what the other instance has, and a model it lacks is downloaded there with its progress shown here. The other instance keeps nothing of the request: no corpus, no index, and the model is loaded on its own worker, so one it already uses is not loaded twice. There is no fallback: while the other instance cannot be reached, embedding stops until it can, or until the setting is turned off. Switching between this machine and another keeps the index usable when the model is the same.
- `POST /api/embed/text` and `POST /api/embed/query` take `"embedder": {"engine", "model"}` in place of `scope`, to embed with a model named by the caller rather than an index's. A model the server does not have is refused with `MODEL_NOT_INSTALLED` (409), never downloaded on the way. `POST /api/embed/install` with the same `{"engine", "model"}` downloads one into the server's model cache, streaming `progress` events and ending with `done` or `error`; unlike `/api/embed/download` it does not change the workspace's model. Every `/api/embed/text` and `/api/embed/query` reply now also carries `embedding_space_identity`.
- A desktop Wilkes can also run text generation on another Wilkes: Settings › Generation › LLMs › Generate on another Wilkes, set separately from embeddings, so the two can run on different machines. Summaries, explanations, labels, completions and HyDE all generate there, streamed as they are written, with the backend and model chosen here. With Candle the model runs on the other instance's worker and its device; with Ollama it is one from the other instance's Ollama, with the context window set here. A model the other instance lacks is downloaded there with its progress shown here. Prompts, with the passages they quote, are sent to the other instance. It stores none of them, but its log shows them, as it does its own. Stopping a generation here stops it there. There is no fallback to this machine.
- `GET /api/generation/capabilities?engine=candle|ollama` lists what a server can generate with. `POST /api/generation/prepare` with `{"engine", "model", "context_tokens"?}` makes one ready, downloading it if needed: `progress` events, ended by `ready` with the context window, or `error`. `POST /api/generation/generate` with `{"generator", "request"}` streams `token` events, ended by `done` or `error`; a model the server does not have is refused with `MODEL_NOT_INSTALLED` (409). None of them changes the server's own generation settings.
- A desktop Wilkes can also have its drafts read on another Wilkes: Settings › LOVM › Read on another Wilkes, set separately from embeddings and generation. The reader model is chosen here from what the other instance can run, so a computer that cannot run MLX can read with a Mac's; it downloads and runs there, on that instance's device, and so do feature dictionaries. The text being read is sent to the other instance for each pass; the drafts, and everything measured about a reader, stay here, and a measurement still counts on either computer when the model is exactly the same. A pass you overtake by typing is withdrawn there too. There is no fallback to this machine.
- `GET /api/reader/capabilities` says what a server can read with: its engines, memory, models and installed feature dictionaries. `POST /api/reader/prepare` with `{"engine", "model"}` makes one of those models ready, downloading and measuring it if needed: `progress` events, ended by `ready` with what the model turned out to be, or `error`. `POST /api/reader/read` with `{"reader", "identity", "operation"}` performs one read, ended by `answer` or `error`; a model the server does not have is refused with `MODEL_NOT_INSTALLED`, and one that has changed since it was prepared with `READER_CHANGED` (both 409). None of them changes the server's own reader or settings. `GET /api/reader/catalogue` replaces `GET /api/reader/models`.
- The HTTP API can require a bearer token, on every route but `/health` and `POST /api/login`. It is off by default, and the API stays unauthenticated unless it is turned on. In the desktop app it is Settings › Servers › HTTP API › Require bearer token, which creates the token, shows it and can replace it; `wilkes-server` requires one when `WILKES_API_TOKEN` is set. The web interface asks for it once and keeps it as a cookie.
- A PDF's text can be edited in place. The edit button on a PDF makes its text something to type in: click in any paragraph for a caret, and nothing on the page changes until you type. The lines after an edit move to make room: down the page, into the next column and on to the following pages, with pages added at the end if it comes to that. When text is deleted, what follows moves back up, across any column or page break the document only made for lack of room. A paragraph that reaches the foot of a column or a page goes on at the head of the next. A selection can span paragraphs, and typing or deleting over it leaves one paragraph of what remains. Enter starts a paragraph, Shift+Enter breaks a line, and Backspace or Delete at a paragraph's edge joins it to the next one in reading order, including across a column, a page or a figure. Cmd/Ctrl+B and Cmd/Ctrl+I make the selection bold or italic. A paragraph keeps its italics, bold, colour and raised characters, and a tinted box, border or image behind it stays and grows with it. Formulas and tables the index recognised move whole and cannot be typed into. Bookmarks and highlights, the find match and links stay with the lines they are on as those move; a link is followed with Cmd/Ctrl+click. Edited text is set in the document's font if it is installed, and otherwise in the system's serif, sans-serif or monospace at the same weight and slant. Changes are kept per workspace until they are saved or discarded. Save a copy writes a new PDF and never alters the original: text that was replaced is removed from the copy, fonts are embedded with only the glyphs used, links, outline entries and cross-references follow the text they are on or point at, and pages the changes did not reach are left as they were. On the server the copy is a download, from `POST /api/pdf-edit/export`; `POST /api/pdf-edit/font` and `GET /api/pdf-edit/font-bytes?id=` resolve fonts.
- Settings includes an HTTP Requests tab with the latest 500 directly initiated host HTTP calls, retained in memory for the session. Worker and library-internal traffic is excluded.
- Library downloads default to a 1 GB per-file limit, configurable in Settings → General.
- More than one chat or literature pane can be open at once, each with its own conversation or search. Open another from the chevron beside the toolbar button; requests such as "Ask about this file" go to the pane last used.
- A custom integration's manifest can fetch a result by running a command-line program instead of naming a URL: `resolve_download.run = { program, args, env }`. The program runs without a shell in a temporary directory of its own (`{output_dir}`); a declared `resolve_download.filename` reaches it as `{filename}`, and the integration's secrets reach it as environment variables or as whole arguments. Every file it writes is added to the library under the same name, overwrite and duplicate rules as a download, several into a folder of their own. This holds for adding from the literature pane and for the MCP `download` tool, whose answer now lists every file. Any other request a manifest makes can be a program too: health, search, browse, a filter's suggestions, lookup, references and resolver steps take `run` in place of `path`. The program's output is read as the response, and browse leaves off an argument, or a group of them, that has no value to carry. A manifest whose every request is a program needs no `[http]`. Each program runs only once allowed by name. On the desktop app that is a checkbox in the import dialog. The server allows only the programs listed in `WILKES_ALLOWED_PROGRAMS` (separated as `PATH` is), and its settings cannot change that list.
- A custom integration's browse can send one query parameter per filter value, as services that repeat a key do (`status[]=ongoing&status[]=hiatus`). Where `{filters}`, `{sort}` or a filter's name stands by itself in `browse.path` (`/list?{filters}&{sort}`), each clause and the chosen sort option is a parameter of its own, named by what precedes its first `=`, with the name and value encoded separately; a mode with `repeat = true` writes one per value. Before, such a placeholder was sent as one encoded word that the service could not read. A placeholder standing alone must name its parameter before `{value}`, and `{query}`, `{limit}`, `{page}` and `{offset}` cannot stand alone.
- MCP clients can write custom integrations. `read_custom_integrations` lists them and returns the manifest format's authoring guide, but never a stored manifest's text: to have the chat change one, use Edit with chat in its row's ⋯ menu in Settings › Integrations, which sends the manifest with the change you ask for. `probe_custom_integration` runs a draft's search once without saving it. `save_custom_integration` adds a manifest or replaces the one with the same id. A replaced integration keeps its name, and keeps its stored secrets only if the new manifest reaches no origin or program the old one did not. A new one is off unless asked for. Saving never sets a secret or allows a program; the answer names what the user still has to set. The probe likewise runs with stored secrets only under that same origin and program rule. Settings that are open pick up the saved manifest instead of overwriting it. A chat reads integration settings as they are at each call, not as they were when it started, so it can search a provider saved during it.
- Literature and catalogue results can be saved for later with the bookmark button on a result, and listed from the bookmark button in the literature pane's header. A saved work keeps the result as it was found, takes a note, and once added to the library stays on the list, linked to the file. The same DOI from another provider counts as the same saved work. MCP clients can save a `literature_search` result with `save_literature_result`, and list, annotate or remove saved works with `read_library` and `edit_library`.
- The file list shows each document's cover beside its name. Covers load as rows come on screen and are kept on disk under the data directory, in up to 256 MB shared between workspaces, so a list is only drawn the first time it is shown and a changed file is drawn again. Clicking a cover shows it as large as the window allows. On the server, `GET /api/file/cover?path=&max_edge=` returns one for a file in the uploads directory.
- `POST /api/chunks/resolve` takes an optional `"neighbors": {"before": n, "after": n}` and then also returns the passages either side of each requested one in the same document, as `"neighbors": [{"of": <chunk_ref>, "before": [...], "after": [...]}]`: one entry per requested ref, in request order, each neighbour a full chunk with its own ref and ordinal, in reading order. A side is shorter only where the document starts or ends. Neighbours count toward the 512-passage limit on one reply, so a window of one on each side allows 170 refs. Requests without `neighbors` are answered as before.
- `POST /api/corpora/documents/cover` returns the first page of an imported document as a small PNG, addressed by corpus and snapshot id, so a client listing documents does not have to fetch each whole document to draw it.
- SBERT no longer needs Python installed. The app installs the Python and packages it needs under its data directory, using a bundled `uv`, and rebuilds the old environment once. `WILKES_PYTHON` still names an interpreter to use instead.
- A custom SBERT model runs in an environment built for what it needs: the Transformers version its own code was written for, older or newer than the app's, on the newest Python that version installs on, plus any packages its code imports. Models that need the same thing share one environment, and packages are shared between environments, so a second one takes a fraction of the first. A model that cannot be set up on the machine is refused with the reason, before anything is installed.
- Installing a custom SBERT model now embeds a short text, so a model that loads but cannot run fails at installation rather than during an index build. Setting up an environment shows what it is doing.
- Settings › Workers lists Python environments with their size, last use and the models that use them. Any can be removed, and is rebuilt with the same versions the next time a model needs it. Environments are never removed automatically.
- Custom models can be removed from the model list, which deletes their downloaded files.
- Add Custom in the embedding model list searches Hugging Face as you type, opening on the most downloaded models, and clicking a result adds it. Results are embedding models the engine could download: rerankers and gated repositories are left out, and for Candle so is any repository without the files it loads. A repository ID or URL can still be entered directly. On the server, `GET /api/embed/model-search?engine=&query=` runs the same search.
- The desktop app can send files to other Wilkes on the local network. Turn on Settings › Servers › Local network, and every other instance with it on appears in a file's menu as Send to <computer>. Instances find each other over mDNS. A received file lands in the receiver's current folder without a prompt, under the same name, type and duplicate rules as a drop onto the file list, and up to the library download limit. Sharing is off by default.

- Learning catalogues can be browsed in the literature pane like OpenAlex: listed without a keyword, a page at a time with a total, in title order or, with a keyword, by relevance. LibreTexts, OpenStax and MIT OCW filter by subject, picked from a searchable list of the subjects the synced catalogue holds, A–Z with how many works carry each, matching any or all of several. OpenStax books are filed under OpenStax's finer categories (Calculus, Physics, Economics, …) as well as its broad subjects, once OpenStax is synced again. LibreTexts also filters by library (Mathematics, Chemistry, …) and orders by length. DevDocs lists A–Z. A catalogue not yet synced says so instead of listing nothing. On the server, `/api/literature/browse` answers for catalogues as for other providers.
- Learning catalogue results show the work's picture: the cover for LibreTexts and OpenStax books and the course image for MIT OCW. DevDocs publishes none. A catalogue synced before this shows pictures once it is synced again.
- The document editor shows Markdown formatted as it is edited. Headings, emphasis, links, lists, task checkboxes, quotes, code blocks (highlighted by their language), images, tables, TeX math (`$…$`, `$$…$$`, drawn with KaTeX) and Mermaid diagrams render in place, and the Markdown of whatever the cursor is on shows for editing. The file's text is never rewritten: what is saved is exactly what was typed. Clicking a rendered table, formula or diagram, or moving onto it with the arrow keys, opens its source; clicking a task's checkbox ticks it in the text; ⌘/Ctrl-click follows a link. Images beside the document are shown, remote ones are not loaded. Tables and display math inside a blockquote stay as source. A Markdown document being edited is laid out as it is read: the reader's face, size and measure, headings, spacing between blocks, code blocks and tables, with no gutter, so switching between reading and editing moves nothing but the source the cursor shows. One blank line between blocks takes the space the reader leaves there; every further blank line, and any above the first block, is a line of its own, so each Enter adds a line that can be seen and each Backspace removes one. Up and Down pass over the space between blocks rather than opening it. Tab and Shift-Tab nest a list item under the one before it and lift it back out, with everything the item holds, and nested items are indented as far as the reader indents them. ⌘/Ctrl-B, -I and -K make the selection bold, italic or a link. In other text files Tab and Shift-Tab indent and outdent; Escape, then Tab, moves focus on.
- Settings › General › Editor turns the editor's line numbers off and on. They are shown by default, and switching them keeps the open document's undo history. In Markdown they sit on the page beside the lines they number, level with the text, and lines that are only space between blocks have none.
- The viewer splits into side-by-side panes, as many as wanted. Right-click a tab and choose Split Right to give it a pane of its own beside its current one, or Move to Left/Right Pane to send it to a neighbouring pane; Join All Panes brings every tab back into one, and Close All in Pane closes just that pane. Each pane has its own tabs, toolbar and document, and the handle between two panes resizes them (drag, arrow keys, or double-click to even them out). Clicking in a pane focuses it: new documents open there, and its document is the one chat and MCP clients see as active. A document is open in one pane at a time, so opening one already open elsewhere shows it there. The layout, each pane's tab and the focus are restored with the session; sessions saved before this open as one pane.
- The citation graph's References list names each cited work by its title, with its authors, year and venue beneath, taken from the same OpenAlex requests that already resolved its DOI, so no request is added. It no longer shows the line of the document that contains the DOI. A custom integration maps these from its `references.resolve` records with `fields = { title, authors, year, venue }`; one without it lists DOIs as before. The metadata cache is rebuilt once to hold them, so documents are re-read and re-enriched the first time they are listed.
- The citations button beside the topic cloud opens a pane showing the citation graph of the current folder, or of the whole library across every root of the workspace. It lists the documents cited most by others in the scope and the works outside it that the scope cites most, each with its title, authors, year and venue, filtered by how many documents cite them (at least 2 by default). A work that is elsewhere in the library opens; one that is not can be looked up in the literature pane. A graph view places every document in the column of its publication year, older to the left, sized by how often it is cited in the scope, with outside works drawn dashed beside them; works without a date get a column of their own. The pane says how much of the scope it covers: how many files have a DOI, how many of those have had their references fetched, and how many are still being read. It can fetch the missing references, and it lists the documents without a DOI and those with no links in the scope in the file list. Copies of one paper count as one document. On the server, `POST /api/citation-graph` returns the graph and `POST /api/citation-graph/fetch-missing` queues the fetches; MCP clients read it with `get_citation_graph`. The metadata cache now records when a document's references were fetched, so one that cites nothing is told apart from one never asked about.

### Changed

- In Settings, Semantic Search › Embedding models is now Models, and Generation › LLM models is now LLMs.
- On macOS a workspace window's title bar and the search bar are one row. The traffic lights stand in it, centred on the search field and the buttons beside it, and they stay put when the title, the size, the appearance or full screen changes. The empty parts of the row move the window, also when it is behind another, and a double-click there zooms it. In full screen the row starts at the window's edge. The search's options (regular expression, case, semantic, all roots, history) are inside the search field, and the buttons that open panes are plain icons, coloured while their pane is open.
- The buttons that hide the sidebar and the workspace bar are in the title row, at the sidebar's edge, instead of tabs on the edge of what they hide, where one covered the open document's close button. On macOS hiding the workspace bar leaves the search where it is; in full screen and on other platforms the search row goes with it, as before.
- The literature pane's Search in is one line saying what is searched (All sources, the one or two chosen, or how many of how many) instead of a chip per source. It opens a checklist grouped into catalogues, research databases and your integrations, where Only searches just one source, All a whole group, and Search all sources every one, including sources switched on later.
- Settings › Integrations › Custom lists integrations as one list, each row showing its switch, name and id with Test, Edit and a ⋯ menu (Edit with chat, Rename, Extend, Remove). Add integration offers every way to add one (pick parts of a website, describe it to the chat, write a manifest), and an integration's manifest is edited in its own row.
- The indexing toast shows how far indexing has got, as a bar and a percentage beside the elapsed time, both for an index build and when files that changed are re-read, and whether embedding runs on this machine or on another Wilkes. A build's progress now counts embedding as well as reading, so the bar in Settings › Semantic Search no longer reaches its end while documents are still being embedded.
- **Breaking MCP change:** `download` takes a list, `downloads`, of up to 20 files, each named by `url` or by `provider` and `result_id` as before, with its own `filename` and `through_browser`; `workspace` stays outside the list. The files are fetched at the same time, six at once, and the answer lists each one's files or its error in the order asked, so one failing does not stop the others; the call is an error only when none reached the library. Several files used to take one call each, which clients run one after another with a permission check in between, so a batch of papers took seconds per file whatever the site's speed. Downloads through the agent browser still take turns there.
- MCP tools that only read say so (`readOnlyHint`): `list_context`, `search`, `literature_search`, the document and library readers and `read_custom_integrations`. Clients that run read-only calls side by side, as Claude Code does, no longer queue them one at a time. `download` says it only adds files (`destructiveHint: false`).
- An MCP `search` answers with what it has found after 20 seconds instead of 60.
- The document editor no longer shows a notice that grounded completions need the semantic index or a generation model. Completions still start only once both are ready.
- A text document has one toggle in the viewer's toolbar, between viewing it and editing it; the separate Edit button is gone. For Markdown and HTML, editing takes the place of the read-only source view, so the toggle goes between the rendered page and the editor. Other text files go between the read-only view and the editor. The choice is remembered per document, as the view/source choice was. The standalone viewer, which has no editor, keeps the read-only source.
- **API change:** `POST /api/catalogue/acquire` and the desktop `catalogue_acquire` command are removed. A result with a direct file, from a catalogue or any other provider, is added with `POST /api/literature/acquire` (desktop `literature_acquire`), so its provider decides what the file is called. Byte progress still arrives on `catalogue-download-progress`.
- Exact search no longer extracts PDFs and other paged documents on every search when they are not embedded. Wilkes keeps their text in a store of its own beside the semantic index (`document_text.db` in the workspace's data directory), filled in the background when a folder joins the library and kept current from then on: on startup, as files change in the open folder, and after an index build. Embedded documents are copied from the semantic index, with any text recognized in their images; the rest are read once for the text they typeset, using half the machine's cores. Deleting or rebuilding the semantic index leaves this store in place. Settings › Search › Exact search › "Use index for exact search" turns the store and its upkeep on and off, and is on by default.
- The Python worker's dependencies are pinned and locked per environment, so every install gets the same versions. `semantic-text-splitter`, `sqlite-vec` and PyMuPDF, which it never used, are gone.

### Fixed

- Choosing Light on a Mac set to dark, or Dark on one set to light, works after the appearance has been System. The window kept following the system's, and repainted itself more times with every change.
- Settings can be opened while the search bar is hidden.
- The integration maker fills the window when it is opened from Settings. The page showed in a strip below it.
- LibreTexts books are saved as their title followed by the book's id, as in `Calculus (math-70414).pdf`. Every book was saved as `pdf.pdf`, so each one after the first was refused as a file already present.
- SBERT models use the prefixes they ship. Each search query was embedded with the document prefix on Jina v5, because the model's default prompt applied to everything, and any other SBERT model's own prefixes were not read at all. Indexes built with Jina v5 stay valid. An index built with a custom SBERT model that ships prefixes should be rebuilt, because its passages were embedded without them.
- OBLIQ-IR models use the `query: ` and `passage: ` prefixes their card requires.
- SBERT models in their own environment load at the precision they ship in, instead of being expanded to 32-bit. This halves the memory of a `bfloat16` model, which is what lets ReasonIR-8B run on a 24 GB machine.
- SBERT models the worker has already downloaded show as cached in the model list.
- nomic-embed-text-v1 and nomic-embed-text-v1.5 load on SBERT. Both were listed and downloaded, then failed on every embedding, because the code in their repositories does not run on Transformers 5; they now load through the implementation Transformers has of its own, which gives the same vectors. nomic-embed-text-v1 is listed with 768 dimensions, which is what it has, instead of 384.
- ModernBERT models load on Candle. They were read as plain BERT, because the check looked for a model type Hugging Face does not use, and failed when loading. This covers embedding models such as Granite Embedding r2 and `nomic-ai/modernbert-embed-base`.
- Cancelling while a Python environment is being set up stops it within the cancellation deadline, instead of leaving it running to the end.
- An open chat no longer uses more than a full CPU core while it sits idle.
- CBZ comics open and scroll by loading individual page images, avoiding full-book
  PDF conversion and keeping only nearby images in the reader. They show the same
  page indicator and zoom controls as other documents.

## 1.0.1 - 2026-10-17

### Fixed

- Provider settings retain every typed character while saves are pending,
  including API keys and custom API URLs.

- **OpenAlex:** the settings ask for an API key, sent as `api_key`, instead of an
  email address. OpenAlex retired the `mailto` polite pool in February 2026 and
  ignores it, so the email field had no effect. A stored OpenAlex email is
  dropped when settings load.

## 1.0.0 - 2026-10-17

Wilkes 1.0 expands the document reader and local search app into a
workspace-based research library, with literature search, OCR, local generation
and agent tools. Desktop packages are distributed without a verified publisher
signature: macOS uses ad-hoc signing and Windows packages are unsigned.

### Highlights

- Read PDFs, ebooks, comic archives and text documents with saved reading
  positions, tabs, bookmarks and highlights.
- Organize multiple library folders in separate workspaces, with tags, smart
  collections, topic exploration and citation tools.
- Combine exact and semantic search, recognize scanned content with dedicated
  readers, and generate summaries and completions using local models.
- Search literature providers and learning catalogues, and connect applications
  through HTTP, MCP and desktop agent chat.

### Breaking changes

- **Desktop IPC:** `catalogue_status` and `catalogue_search` are removed; HTTP routes are unchanged.
- **Integration manifests:** `browse` filters using `kind` must be updated; ranges use two filters sharing a `group`.
- **API change:** managed-corpus routes move from `/api/integrations/underdog/` to `/api/corpora/*`. Ensure requests include `owner`.
- **API change:** passage operations use `/api/chunks/{resolve,accumulate,similarity,search}`, a shared `scope` and stable `ChunkRef`s. `/api/embed/centroid`, `/api/embed/similarity` and `/api/export/chunk-text` are removed; embedding and export routes use `scope`. Chunk exports include `chunk_ref` and `text_sha256`; older indexes require a rebuild. `accumulate` returns a sum and count, and `resolve` accepts 512 refs.
- **API change:** `GET /api/embed/capabilities` replaces `/api/embed/engines` and `/api/embed/models`, including default and recommended model flags.
- **API change:** catalogue routes move to `/api/catalogue/*`.
- **API changes:** document metadata uses a `providers` map. Desktop provider commands are replaced by `literature_provider_status`, `literature_provider_lookup` and `literature_browse`; HTTP clients use `/api/literature/status`, `/api/literature/lookup` and `/api/literature/browse`.
- **Breaking MCP change:** literature downloads use `provider` and `result_id`, with file URLs resolved by Wilkes. Search results report `downloadable` instead of direct file URLs, and `literature_resolve_download` is removed. User-supplied URLs remain supported by `download`.
- A manifest's `browse.path` now says where everything the user may vary is
  written: `{query}`, `{sort}`, any filter by name, and `{filters}` for the
  rest, beside `{limit}` and `{page}` or `{offset}`. A query parameter with
  nothing set is left off, so a service with one parameter per filter can be
  described, including a range in one parameter (`year={year_from}-{year_to}`).
  `query_required = true` declares a listing that needs a keyword. This replaces
  `query_param`, `filter_param` and `sort.param`, which are no longer read: a
  manifest written against this development branch's earlier browse needs those
  three folded into its path.
- Extraction recipe `wilkes-extractors-v2` re-extracts and re-embeds managed documents. Legacy indexed files update through their normal reindexing path.

### Added

- Literature requests are decoded once against the selected providers' merged
  controls, then translated and checked in each provider's own terms. Manifests
  can tag shared filters and sort orders with `equivalent_to` and translate
  option values with `equivalent_values`; OpenAlex declares the shared tags.
  Unsupported parts are reported per provider; a decode failure fails the
  whole request.

- A manifest can list where a file may be, in order of preference:
  `url = ["{pdf_url}", "{download_url}"]` under `resolve_download`. The first
  template whose values are all known is the URL, and the steps run only while
  none can be written — so a result that already carries a link, such as an
  open-access PDF, is downloaded from it without a resolver request or a
  credential being spent, and every other result is resolved as before. A list
  holds two to four templates. A single template is unchanged: all its steps
  run. Which template is used is decided by what is known, never by whether a
  download worked, and a `filename` that names a step's value needs that step
  to have run.
- A download step can say that a missing value means "no file". A
  `resolve_download` step field written with `missing = "unavailable"` —
  `md5 = { path = "a[href*='md5=']", attribute = "href", missing = "unavailable" }`
  — makes a selector that finds nothing the answer that the service holds no
  file for that result, reported as the provider not providing one, instead of
  `field 'md5' matched nothing`. Unsaid, a field that matches nothing is still
  an error, and a value that is found and does not fit (a capture that does not
  match) is an error either way. A probe whose example result has no file says
  the resolver was not checked rather than that it failed.
- Custom integrations can extend a built-in or custom provider's capabilities and declare only what they add. Use the "Extend" button on a provider's tab or row to get started.
- With a generation model ready, describe a literature search in a sentence and press the lightning button to set filters, sort order and keywords. Anything the selected providers cannot apply is reported.
- LibreTexts, OpenStax, MIT OCW and DevDocs can be synced locally, searched in the literature pane and added to the workspace. Manage them in Settings › Integrations › Catalogues; records without a full download offer their landing page. Library searches also suggest catalogue matches.
- The sidebar remembers closed folders per workspace across root switches and restarts. New folders open by default.
- Learning catalogues can be removed in Settings › Integrations › Catalogues and restored by syncing again. Refresh updates only installed catalogues.
- Literature providers can declare more filter types and combine values with "Any of", "All of" or "None of". OpenAlex now offers 48 filters, including author and institution suggestions, citation relationships and exclusions. An "Add a filter" menu keeps large filter sets manageable.
- Keyword searches in the literature pane have a "Load more" button per provider. Custom providers can enable pagination with `{page}` or `{offset}` in `search.path`. Providers without pagination show every result returned in their response.
- The literature pane supports browsing by filters and sort order, with or without keywords. Each selected provider has its own controls and removable filter chips. Manifests can also declare DOI lookup and reference retrieval.
- Readers remember page, scroll position, zoom and source/rendered mode across restarts, for up to 500 documents per workspace. Moved or renamed documents start at the beginning; standalone windows do not save reading positions.
- EPUB, MOBI, AZW3 and FB2 books, plus CBZ/CBT comic archives, can be read, searched and indexed alongside PDFs, with bookmarks, highlights and tables of contents where supported. Comic text requires a configured recognizer. AZW3 layout is approximate and internal Kindle links are unavailable; incomplete text extraction is reported. Ebook support alone does not invalidate PDF indexes; see Breaking changes for extraction-recipe updates.
- Workspaces keep separate library roots, indexes, research data and saved sessions. Create, rename and switch workspaces from the workspace picker.
- Libraries can include multiple roots, with whole-library and global search across them.
- Save document selections as bookmarks with notes, revisit highlighted passages and copy quotes as Markdown. Related bookmarks can be grouped by meaning.
- Organize documents with tags and saved smart collections, use collections to scope searches, and revisit search history.
- Zotero integration looks up documents in the local Zotero library, copies formatted citations and adds documents to Zotero.
- OpenAlex and Semantic Scholar provide bibliographic enrichment and literature search, available from the literature pane and chat tools.
- In-app chat gives an agent access to the active document, attached files and Wilkes document and literature tools.
- An external MCP server exposes Wilkes tools to other clients, with configurable network binding and optional bearer authentication. HTTP API and MCP controls are grouped under Settings › Servers; the desktop can also expose the HTTP API.
- MCP tools can read bookmarks, tags, smart collections and search history, and edit research data, rename files or refresh metadata. Edits preserve research links and refresh the UI. MCP is also available at `/mcp` on the shared HTTP API.
- Local generation with Candle or Ollama provides document summaries, cited search summaries, bookmark and topic labels, and explanations of related documents.
- Text documents can be edited with inline completions grounded in the library, pinned sources, source provenance and an inspectable context budget.
- Semantic search supports optional HyDE query expansion and automatic relevance feedback from top results.
- Topic clouds let you explore related passages across a library or within one document. Related-document suggestions and a citation graph offer more ways to explore connections.
- Open multiple documents in viewer tabs and restore the session after restarting.
- Markdown has rendered and source views. Text readers support find, zoom, selections and bookmarks; PDF readers support tables of contents, internal links and destination previews on hover.
- The sidebar includes a file tree, file sorting and configurable metadata columns. Files can be imported by pasting.
- Custom providers can be added from manifests, validated and tested before enabling. Copyable authoring instructions help an LLM write a manifest; download resolvers can contact explicitly declared origins.
- Indexing can recognize scanned pages, images, formulas and tables, with page layout detection and specialized readers. Formula readers include Texify, PP-FormulaNet and UniMERNet.
- Applications can export document outlines and figure inventories, find figures associated with passages and retrieve their images through `/api/export/outline`, `/api/export/figures`, `/api/chunks/figures` and `/api/figure`.
- Applications can import documents into managed corpora with retained source copies and stable passage identities. Managed corpora support backup and restore through `/api/corpora/backup` and `/api/corpora/restore`.

### Changed

- OCR defaults to off, with **Use general reader** also off by default.
  PP-FormulaNet_plus-S replaces Texify as the formula default when no formula
  model is saved. Explicit saved reader choices are preserved; installations
  without these fields use the new defaults.

- Release builds validate the exact source commit before publishing desktop and
  container artifacts. Candidates remain prereleases and do not update stable
  container tags. Signing is explicit, required package outputs are checked,
  and releases include artifact checksums. Docker and CI share a pinned Rust
  toolchain, and Docker builds exclude local caches and generated artifacts.

- UI help text focuses on actions, setting tradeoffs and consequences, with
  shorter guidance across settings, catalogues, topics and research.

- OCR settings show layout detection as the shared prerequisite for page
  regions, with effective readers beside formulas, tables and embedded images.
  Dedicated readers can run without a general reader, missing dependencies
  can be installed together, and model selections apply after installation.
  Technical model details and optional image descriptions are expandable.

- Semantic Scholar offers filters: year range, publication type, field of
  study, venue, minimum citations and public PDF, beside a keyword.
- The manifest authoring prompt asks for everything the service offers that the
  schema can express: every capability, paging, every result field (including a
  value held inside a longer string) and every filter and sort. `UNSUPPORTED:`
  is now returned only when search itself cannot be expressed; anything else
  that does not fit is named in `# NOT REPRESENTED:` comment lines at the top of
  the manifest instead of being dropped silently.
- OpenAlex and Semantic Scholar use the same manifest engine as custom integrations. Custom providers with DOI lookup can enrich document metadata. Existing settings and manifests migrate automatically to format version 2; stored manifest comments are lost, and conversion failures are reported.
- Document extraction names now cover paged formats beyond PDF. Serialized file types and saved collection filters remain compatible.
- Right-clicking empty space in the sidebar creates a folder at that location, with an inline name field.
- Files can be dragged from the sidebar onto another root in the top strip to move them there. The strip scrolls when the drag reaches either end.
- Files dragged in from the file manager are imported into the folder under the pointer, with highlighting, auto-scroll and automatic opening of closed folders.
- Advanced › Data can delete workspaces, including managed corpora and their projections, without deleting source documents. The last workspace cannot be deleted. Also available through `DELETE /api/workspaces/{id}`.
- The root strip shows whether each root is fully indexed or needs updating, with document counts in the tooltip. API clients can use `POST /api/embed/coverage`.
- Applications can retrieve retained copies of managed-corpus documents through `POST /api/corpora/documents/snapshot`. Missing snapshots report `DOCUMENT_INDEX_INCOMPLETE`.
- Documents opened through the operating system use a standalone reader. Other applications can also use `wilkes://open?path=...` links; add a workspace for the main window, and `page` or `line` for a position. Invalid destinations are reported.
- Settings › Activity is now Workers, showing the current document, indexing stage, saved work, extraction failures and worker diagnostics. Progress survives restarts, and unfinished runs are marked as interrupted.
- Interrupted index builds keep completed documents and offer to continue unfinished work. Failed documents have a separate retry action.
- Combined search finds both exact wording and related passages, and labels each result's evidence. It replaces the Semantic checkbox and is the default for MCP `search`. Regular expressions use exact search; if semantic search is unavailable, exact results are returned with a note.
- Dropping folders onto the window adds them as library roots. Mixed drops also import files into the root that was active when the drop began.
- Viewer tab context menus offer "Close" and "Close All".
- HTML files open rendered, with a source toggle, find, zoom, bookmarks and highlights. Local images and document links work; scripts, author styles and remote images are blocked.
- Catalogue syncs show page and record counts; downloads show byte progress. Downloads exceeding 100 MiB are stopped while being received.
- Managed corpora can use multiple embedding models without duplicating source documents or extraction. Add a space with `PUT /api/corpora/spaces`; unavailable or outdated spaces must catch up before serving results.
- Catalogue searches accept multiple source grains through `grains`, allowing courses, textbooks and other kinds of material in one query.
- MCP tools can read a specific `workspace` without switching the app. `list_context` lists workspaces and marks the active one; switching no longer restarts the external listener.
- Search matches cached authors as well as filenames and titles, with author matches labelled in the results.
- General OCR can be disabled independently of formula and table recognition. At least one reader must remain enabled. Changing reader roles causes affected documents to be re-extracted.
- Switching roots shows indexing coverage instead of starting an index build. Builds are started explicitly from Settings › Semantic.
- `/api/catalogue/search` returns the searchable `terms`. The UI explains when a query contains none instead of implying that the catalogues are empty.
- Data settings show separate application-data and active-workspace paths, each with its own open button.
- The catalogue mirror is shared across workspaces. Existing workspace mirrors are not migrated; sync once to populate the shared mirror.
- Catalogue databases accept new source grains without a schema constraint update. Existing databases migrate automatically; unknown grains are reported.
- Pre-workspace installations migrate automatically into the Default workspace on startup. Migration can resume after interruption; conflicting library files are reported before anything moves. The manual migration script is removed.
- Workspace migration relocates saved upload roots and stored document references with the uploads directory, including bookmarks and indexed paths. Relocation resumes after interruption without changing index schemas or vectors.
- HTTP uploads register their directory in the owning workspace so the returned root can be searched without a settings update. Existing uploads are registered when searched; the active directory is preserved.
- Application-managed workspaces are visible and searchable. Their contents remain read-only to users, and listings include `read_only` and `managed_by`.
- Catalogue acquisition and MCP `download` share the same download handling.
- PDF extraction joins words split across lines, removes repeated headers and page numbers, and places margin notes after the page text. Search, embeddings and document exports use the cleaned text; queries copied from PDF viewers still match across line-wrap hyphenation.
- PDF outlines include offsets into the extracted text and report how each destination was resolved.
- Shipped and generated manifests use one line per entry. Existing custom manifests do not need to change their layout.
- Literature results show year, citations and open-access status before authors and venue, keeping key facts visible with long author lists.
- Supported document formats are always enabled. Extension settings configure text formats separately.
- Window and browser-tab titles identify the active document, root and workspace.

### Fixed

- macOS desktop launches restore the account's interactive login-shell PATH
  before checking agent dependencies or starting subprocesses, so Node.js and
  npx installed through shell configuration are visible outside development.
  Shell initialization is bounded to two seconds and preserves the inherited
  PATH on failure.

- Web/server builds enable layout-detector downloads alongside the OCR readers they offer.

- Scrollable settings pages retain bottom spacing after their last control.

- Ollama models using its MLX runner work for generation tasks even when the runner ignores output constraints. Replies are still validated.
- Ollama output constraints handle multiline text and quotation marks correctly.
- Cancelling an index build completes within three seconds. Completed documents are saved in the background and remain available for continuation.
- Searching an unindexed root reports that it needs indexing instead of starting a build automatically.
- MCP `search` returns within sixty seconds, with partial matches and `complete: false` if an exact scan reaches its time limit.
- Combined search reports unavailable semantic search in `notes` instead of counting it as an error when exact search succeeds.
- Embedding batch size is configurable under Workers and defaults to 16 to reduce memory pressure. Lower it if indexing causes swapping, or raise it when more memory is available.
- Workspaces share a limit of one worker per kind, preventing duplicate model loads when several workspaces are read at once.
- The topic cloud displays cached names when generation is off. Unnamed topics show passage counts and remain clickable, with an explanation of missing names instead of endless loading placeholders.
- The topic cloud keeps build errors visible and explains when no folder is selected.
- Reading outlines, summaries, citation labels or document text no longer starts recognition. These reads use indexed text where available or the document's own text; text inside images requires indexing.
- Documents indexed by the file watcher receive the same stable passage identities as documents indexed by a build.
- Downloading identical content to an existing filename reports it as already present. Different content is still refused without overwriting the file.
- Downloads whose URLs lack an extension are named using the server's content type. Unrecognized types are reported.
- Missing citation counts no longer appear as "0 citations". Previously cached zeros remain until the document is refreshed.
- Confirmation dialogs work again when clearing logs, deleting an index or switching workspaces with unsaved edits.
- Literature results remain available across MCP requests, so a download following a search can find the selected result.
- Provider rate limits beyond the retry budget are reported promptly instead of leaving requests to time out.
- Provider requests work with TLS-1.3-only services on macOS.
- Provider-supplied download filenames are sanitized and validated before saving.
- Custom-provider validation, health-check and request errors are visible, with bounded retries for transient request failures.
- Exact search reuses indexed text where available, and filename, title and content matches appear together in search results.
- PDF text selection is smoother in WebKit, scanned PDF pages render correctly, and comic and other non-PDF documents open in the appropriate reader.
- The maximum file size setting can be edited normally and saves on blur or Enter.

## 0.9.5 - 2026-04-20

### Added

- Document metadata extraction (title, DOI, author and date), with titles and PDF creation dates shown in the viewer.
- Open and copy a document’s DOI, or look it up on Google Scholar, from viewer metadata.
- Context menus for file and directory rows.

## 0.9.4 - 2026-04-15

### Changed

- Search consistently follows the supported extensions configured in Settings. The separate search extension filter is removed.

### Fixed

- Corrected the Docker container port and improved image publishing reliability.

## 0.9.3 - 2026-04-11

### Added

- Automated publishing of Docker images to GitHub Container Registry.

## 0.9.2 - 2026-04-11

### Fixed

- Workers shut down reliably, including on Windows, and no longer leave requests blocked during shutdown.

## 0.9.1 - 2026-04-11

### Added

- The file list shows omitted files and explains unsupported extensions or size limits.

### Changed

- Candle’s default embedding model is MiniLM-L6 instead of MiniLM-L12.
- Improved PDF page sizing and virtualization.

### Fixed

- Python environment setup no longer opens unwanted console windows on Windows.

## 0.9.0 - 2026-04-10

### Added

- Exact and local semantic search across PDFs and text files, with regex, case-sensitive matching and highlighted results.
- PDF and code viewers with match navigation, plus PDF page controls, zoom and in-document search.
- Fastembed, Sentence Transformers and Candle embedding engines, with custom models, model downloads, configurable chunking and CPU/device selection.
- Library settings, configurable text extensions and file-size limits, logs and worker controls.
- Desktop support for macOS, Windows and Linux, plus a web server and Docker packaging.

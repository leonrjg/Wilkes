//! The agent's browser: the MCP tools' way to fetch, read and work through
//! pages as the user's own browser would, signed in where the user signed in.
//!
//! It is the agent's pane in the main window (`browser_pane`, `PaneKind::Agent`):
//! made hidden the first time an agent needs it, sharing the user's pane's
//! data store, and shown only when the user opens it from the browser button's
//! menu -- to watch, or to take over where a site asks for a person.
//!
//! One agent operation runs at a time: there is one pane, and a page read
//! while another is being fetched would be read from the wrong page. While an
//! operation runs, every download that starts in the agent's pane is its: the
//! first is what it fetched, any other is discarded. A download the user
//! starts there with no operation running goes to the library like one from
//! their own pane.
//!
//! A download is taken from the page the pane already shows when that page is
//! the address asked for, or where opening that address led -- a redirect, a
//! bot check that forwarded once the user passed it there -- rather than by
//! opening the address again: some sites (ETH's Research Collection) ask a
//! fresh visit to pass their check again, however recently it was passed.
//! What the page shows is taken as it loaded, on macOS, without asking the
//! site again; elsewhere it is downloaded from the page's own address through
//! the pane's session.
//!
//! The agent drives the page by `agent_browser.js`: it lists the elements it
//! can act on, each under a ref, and clicks, types or chooses by ref. An
//! action is an operation like any other, and is followed to whatever it set
//! going -- a page it opened, once loaded, or a download, which it does not
//! keep: what the agent fetches goes through `download`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use tauri::webview::Color;
use tauri::{AppHandle, Manager, Url, Webview};
use tokio::sync::oneshot;
use wilkes_agent::browser::{
    ActionOutcome, AgentBrowser, BrowserAction, BrowserElements, BrowserPage, RenderedPage,
    StagedDownload,
};

#[cfg(target_os = "macos")]
use crate::browser_pane::staging_dir;
use crate::browser_pane::{
    clear_staging, create_pane, emit, is_web_page, web_url, PageEvent, PaneId, AGENT_OWNER,
};

/// How long a page has to load before the agent is told it did not.
const PAGE_TIMEOUT: Duration = Duration::from_secs(60);

/// How long a page answered with a bot check's status is given to pass the
/// browser and forward itself to what was asked for.
const CHECK_WAIT: Duration = Duration::from_secs(10);

/// How long a web page shown where a file was asked for is given to move on
/// to the file by itself. ETH's Research Collection answers a file's address
/// with its own page, which fetches the file by script a few seconds after it
/// has loaded.
const FORWARD_WAIT: Duration = Duration::from_secs(10);

/// How often the pane is looked at again while a page loads or a check runs,
/// besides whenever a page finishes loading.
const LOOK_AGAIN: Duration = Duration::from_secs(2);

/// How long a page an action opens has to start loading before the action is
/// taken to have opened none. A page that changes without loading another --
/// a menu, a page of results drawn by script -- is given as long to draw.
const ACTION_GRACE: Duration = Duration::from_millis(600);

/// How often the pane is asked whether it is loading, while an action is
/// followed.
const ACTION_POLL: Duration = Duration::from_millis(100);

/// What an operation on the page says where the pane has shown none yet.
const NO_PAGE: &str =
    "The agent browser shows no page yet: open one with read_web_page or browser_act navigate";

/// The script that lists the page's elements and acts on them: a function of
/// an operation's name and its arguments.
const PAGE_SCRIPT: &str = include_str!("agent_browser.js");

/// What `PAGE_SCRIPT` answers with.
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ScriptAnswer<T> {
    Ok(T),
    Error(String),
}

/// Where the page is, as `PAGE_SCRIPT`'s `where` says.
#[derive(Deserialize)]
struct Whereabouts {
    url: String,
    title: String,
}

/// The statuses a bot check answers with before the browser has passed it:
/// Cloudflare's are 403 and 503. A page answered with one of these may yet
/// forward itself; one answered with any other error will not.
fn may_be_a_check(status: u16) -> bool {
    matches!(status, 403 | 503)
}

fn refused(status: u16, waited: bool) -> String {
    let waited = if waited {
        format!(
            " and did not move on within {} seconds",
            CHECK_WAIT.as_secs()
        )
    } else {
        String::new()
    };
    format!(
        "The site answered HTTP {status}{waited}. If it asks for a sign-in or a check a person must pass, ask the user to open Agent browser from the browser button's menu in Wilkes, where the page is showing, deal with it there, and try again."
    )
}

const NEEDS_USER: &str = "The site answered with a page instead of the file, most likely a sign-in or a check. The agent browser now shows that page: ask the user to open Agent browser from the browser button's menu in Wilkes, deal with it there, and try again.";

/// What the page says about itself, as `READ_SCRIPT` encodes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageReport {
    url: String,
    title: String,
    content_type: String,
    text: String,
}

/// The page's address, title, type and text as the browser renders it.
const READ_SCRIPT: &str = r#"JSON.stringify({
  url: location.href,
  title: document.title,
  contentType: document.contentType ?? "",
  text: (document.body ?? document.documentElement)?.innerText ?? ""
})"#;

/// What the page holds, as `RENDER_SCRIPT` encodes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenderReport {
    url: String,
    content_type: String,
    html: String,
}

/// The page's address, type and markup as its scripts have left it.
const RENDER_SCRIPT: &str = r#"JSON.stringify({
  url: location.href,
  contentType: document.contentType ?? "",
  html: document.documentElement?.outerHTML ?? ""
})"#;

/// Whether the page has drawn anything `selector` matches yet: "yes", "no",
/// or "invalid" for a selector this browser does not read.
fn ready_script(selector: &str) -> String {
    let selector = serde_json::to_string(selector).expect("a string serializes");
    format!(
        r#"(() => {{ try {{ return document.querySelector({selector}) ? "yes" : "no"; }} catch (e) {{ return "invalid"; }} }})()"#
    )
}

/// How long a loaded page is given to draw the records a render waits for.
const READY_WAIT: Duration = Duration::from_secs(8);
/// How often it is looked at meanwhile.
const READY_LOOK: Duration = Duration::from_millis(250);

/// Whether a document of `content_type` is a page, which is what can be read
/// or rendered: a file is downloaded.
fn is_page_type(content_type: &str) -> bool {
    let content_type = content_type.to_ascii_lowercase();
    content_type.is_empty() || content_type.contains("html") || content_type.starts_with("text/")
}

/// A download the agent's pane finished.
struct Fetched {
    path: PathBuf,
    success: bool,
}

/// The operation in progress's claim on the agent pane's downloads.
struct Claim {
    /// The download it took, once one started.
    url: Option<String>,
    answer: Option<oneshot::Sender<Fetched>>,
}

#[derive(Default)]
pub struct AgentState {
    claim: Mutex<Option<Claim>>,
    /// Downloads no one waits for any more: an operation's that was dropped,
    /// or a second one that started while an operation ran.
    abandoned: Mutex<HashSet<String>>,
    /// Told when the agent's pane finishes loading a page.
    loaded: Mutex<Option<oneshot::Sender<()>>>,
    /// What the agent's pane is showing, as far as an operation needs to know.
    page: Mutex<PageState>,
    /// The address last opened in the agent's pane, by an operation or by the
    /// user from its address bar. The page shown is that address or one it
    /// led to by itself, unless the user followed a link from it.
    opened: Mutex<Option<Url>>,
    /// The address of the last page the agent's pane finished loading, after
    /// any redirect. Noted here rather than asked of the webview: a WKWebView
    /// that has shown nothing yet has no address, and wry's `url()` panics on
    /// one.
    shown: Mutex<Option<Url>>,
    /// One operation at a time.
    turn: tokio::sync::Mutex<()>,
    /// The user has the pane open, to watch or to take over: it is where they
    /// put it, at the size they gave it. Otherwise it is hidden, and lays
    /// pages out at a browser window's size.
    watched: AtomicBool,
    /// How many pages the agent's pane has finished loading, so an action can
    /// tell a page it opened from what was there.
    loads: AtomicU64,
    /// Whether WebView2 has started a navigation it has not completed.
    #[cfg(windows)]
    navigating: AtomicBool,
}

/// The page in the agent's pane: the HTTP status its document was answered
/// with, and whether it has finished loading. Reset when an operation opens
/// an address, so a page from before cannot pass for the one asked for.
#[derive(Clone, Debug, Default, PartialEq)]
struct PageState {
    /// None for a document that came with no HTTP status.
    status: Option<u16>,
    loaded: bool,
    /// The name the response gave the document, to save it by. Said by the
    /// platform with the response on macOS, the one platform that takes the
    /// document as it loaded.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    suggested_name: Option<String>,
    /// The document's MIME type, as its response gave it. Said on macOS.
    mime_type: Option<String>,
}

/// What the platform says about a document's response as it arrives.
pub(crate) struct Response {
    pub status: Option<u16>,
    pub suggested_name: Option<String>,
    pub mime_type: Option<String>,
}

impl PageState {
    /// Whether the document is a web page, by its response's type. A page
    /// whose type was not said is not known to be one.
    fn is_web_page(&self) -> bool {
        self.mime_type.as_deref().is_some_and(|mime| {
            let mime = mime.trim().to_ascii_lowercase();
            mime == "text/html" || mime == "application/xhtml+xml"
        })
    }

    /// What the operation should do about the page.
    fn verdict(&self) -> Verdict {
        match self.status {
            _ if !self.loaded => Verdict::Loading,
            Some(status) if !(200..300).contains(&status) => Verdict::Refused(status),
            _ => Verdict::Content,
        }
    }
}

#[derive(Debug, PartialEq)]
enum Verdict {
    Loading,
    Content,
    Refused(u16),
}

/// The agent's pane got the `response` to its document: a new page, not
/// loaded yet. Where the platform says so as the response arrives.
pub(crate) fn response_arrived(app: &AppHandle, pane: &PaneId, response: Response) {
    if pane.kind == crate::browser_pane::PaneKind::Agent {
        *app.state::<AgentState>().page.lock().unwrap() = PageState {
            status: response.status,
            loaded: false,
            suggested_name: response.suggested_name,
            mime_type: response.mime_type,
        };
    }
}

/// Whether the user has the agent's pane open. While they do, it keeps the
/// size the page gives it; while they do not, it is sized for pages again.
pub(crate) fn watching(app: &AppHandle, watched: bool) {
    app.state::<AgentState>()
        .watched
        .store(watched, Ordering::Relaxed);
}

/// The user opened `url` in the agent's pane from its address bar: what it
/// shows from now on comes from there.
pub(crate) fn opening(app: &AppHandle, url: &Url) {
    *app.state::<AgentState>().opened.lock().unwrap() = Some(url.clone());
}

/// The same address, whatever place in the page each points at.
fn same_address(a: &Url, b: &Url) -> bool {
    let (mut a, mut b) = (a.clone(), b.clone());
    a.set_fragment(None);
    b.set_fragment(None);
    a == b
}

/// Whether a download of `asked` is to be taken from the page the pane shows,
/// last loaded at `shown`, rather than by opening `asked` again: the pane is
/// at that address, or `asked` is the address last `opened` there and the
/// pane is where it led, and the page has loaded what was asked for or is
/// loading still. A pane that has loaded nothing shows nothing to take. A
/// page the site refused is opened afresh: a check not passed yet starts
/// over, and an error may not be the site's answer the next time.
fn reusable(asked: &Url, opened: Option<&Url>, shown: Option<&Url>, page: &PageState) -> bool {
    let Some(shown) = shown else {
        return false;
    };
    let from_asked =
        same_address(shown, asked) || opened.is_some_and(|opened| same_address(opened, asked));
    from_asked && !matches!(page.verdict(), Verdict::Refused(_))
}

/// The agent's pane's document was answered with `status`, said once it has
/// loaded. Where the platform only says so then: WebView2.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn response_completed(app: &AppHandle, status: Option<u16>) {
    let state = app.state::<AgentState>();
    state.page.lock().unwrap().status = status;
    #[cfg(windows)]
    state.navigating.store(false, Ordering::SeqCst);
}

/// WebView2 started a navigation in the agent's pane's main frame.
#[cfg(windows)]
pub(crate) fn navigation_started(app: &AppHandle) {
    app.state::<AgentState>()
        .navigating
        .store(true, Ordering::SeqCst);
}

/// Whether WebView2 has a navigation of the agent's pane under way.
#[cfg(windows)]
pub(crate) fn navigating(app: &AppHandle) -> bool {
    app.state::<AgentState>().navigating.load(Ordering::SeqCst)
}

/// A download starting in the agent's pane at `url`: whether it is an agent
/// operation's, and so not the library's.
pub(crate) fn claim(app: &AppHandle, url: &str) -> bool {
    let state = app.state::<AgentState>();
    let mut claim = state.claim.lock().unwrap();
    match claim.as_mut() {
        None => false,
        Some(claim) if claim.url.is_none() => {
            claim.url = Some(url.to_string());
            // A navigation that became a download never finishes loading a
            // page: whoever waits for it is done waiting.
            wake(app);
            true
        }
        Some(_) => {
            state.abandoned.lock().unwrap().insert(url.to_string());
            true
        }
    }
}

/// A download in the agent's pane finished at `path`: whether an agent
/// operation took it, by handing it on or discarding it.
pub(crate) fn finished(app: &AppHandle, url: &str, path: &Path, success: bool) -> bool {
    let state = app.state::<AgentState>();
    {
        let mut claim = state.claim.lock().unwrap();
        if let Some(claim) = claim
            .as_mut()
            .filter(|claim| claim.url.as_deref() == Some(url))
        {
            let fetched = Fetched {
                path: path.to_path_buf(),
                success,
            };
            match claim.answer.take().map(|answer| answer.send(fetched)) {
                Some(Ok(())) => {}
                // The operation went between claiming the download and its end.
                Some(Err(_)) | None => clear_staging(path),
            }
            return true;
        }
    }
    if state.abandoned.lock().unwrap().remove(url) {
        clear_staging(path);
        return true;
    }
    false
}

/// The agent's pane finished loading the page at `url`.
pub(crate) fn page_finished(app: &AppHandle, url: &Url) {
    // The blank page the pane is made with is not a page anyone asked for:
    // its load ending must not pass for the one an operation is waiting on.
    if url.as_str() != "about:blank" {
        let state = app.state::<AgentState>();
        state.page.lock().unwrap().loaded = true;
        *state.shown.lock().unwrap() = Some(url.clone());
        state.loads.fetch_add(1, Ordering::SeqCst);
    }
    wake(app);
}

/// Tell whoever waits that the pane has something new to look at.
fn wake(app: &AppHandle) {
    if let Some(loaded) = app.state::<AgentState>().loaded.lock().unwrap().take() {
        // Nothing is waiting if the operation went meanwhile.
        loaded.send(()).ok();
    }
}

/// An operation's claim on the agent pane's downloads, for as long as it runs.
/// A download it claimed and did not see finish is abandoned with it.
struct ClaimGuard<'a> {
    state: &'a AgentState,
}

impl<'a> ClaimGuard<'a> {
    fn new(state: &'a AgentState, answer: oneshot::Sender<Fetched>) -> Self {
        *state.claim.lock().unwrap() = Some(Claim {
            url: None,
            answer: Some(answer),
        });
        Self { state }
    }

    /// Whether a download has started for this operation.
    fn started(&self) -> bool {
        self.state
            .claim
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|claim| claim.url.is_some())
    }
}

impl Drop for ClaimGuard<'_> {
    fn drop(&mut self) {
        if let Some(Claim {
            url: Some(url),
            answer: Some(_),
        }) = self.state.claim.lock().unwrap().take()
        {
            self.state.abandoned.lock().unwrap().insert(url);
        }
    }
}

/// The window told an agent is using its browser, for as long as this lives.
struct Busy<'a> {
    app: &'a AppHandle,
}

impl<'a> Busy<'a> {
    fn new(app: &'a AppHandle) -> Self {
        emit(app, &PaneId::agent(), PageEvent::Busy { busy: true });
        Self { app }
    }
}

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        emit(self.app, &PaneId::agent(), PageEvent::Busy { busy: false });
    }
}

pub struct DesktopAgentBrowser {
    app: AppHandle,
}

impl DesktopAgentBrowser {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }

    fn state(&self) -> &AgentState {
        self.app.state::<AgentState>().inner()
    }

    /// The agent's pane, made hidden in the main window if it is not there.
    fn webview(&self) -> Result<Webview, String> {
        let pane = PaneId::agent();
        if let Some(webview) = self.app.get_webview(&pane.label()) {
            return Ok(webview);
        }
        let window = self
            .app
            .get_window(AGENT_OWNER)
            .ok_or_else(|| "The Wilkes window is not open".to_string())?;
        // A pane before this one, gone with its window, left its page behind.
        *self.state().opened.lock().unwrap() = None;
        *self.state().shown.lock().unwrap() = None;
        *self.state().page.lock().unwrap() = PageState::default();
        create_pane(
            &window,
            &pane,
            Url::parse("about:blank").expect("a valid address"),
            None,
            Color(255, 255, 255, 255),
        )
    }

    /// Wait to be told the pane has something new to look at.
    fn expect_load(&self) -> oneshot::Receiver<()> {
        let (loaded, waiting) = oneshot::channel();
        *self.state().loaded.lock().unwrap() = Some(loaded);
        waiting
    }

    /// The page in the pane, read on the main thread after every browser
    /// event already queued there: a status the platform reports in a
    /// handler of its own, after the one that says the page loaded, is in by
    /// then.
    async fn page(&self, webview: &Webview) -> Result<PageState, String> {
        let (answer, answered) = oneshot::channel();
        let app = self.app.clone();
        webview
            .with_webview(move |_| {
                let page = app.state::<AgentState>().page.lock().unwrap().clone();
                answer.send(page).ok();
            })
            .map_err(|e| e.to_string())?;
        answered
            .await
            .map_err(|_| "The agent browser closed".to_string())
    }

    /// Open `url` in the pane and wait until it shows what was asked for.
    async fn open(
        &self,
        webview: &Webview,
        url: &Url,
        claim: Option<&ClaimGuard<'_>>,
    ) -> Result<(), String> {
        // A hidden pane keeps the size it was last shown at, which may be a
        // narrow dock: a site lays out for that, and its narrow layout can
        // leave out what its wide one shows (Substack drops its posts'
        // subtitles below 600 pixels). Nobody watching, it is a browser
        // window's size again, at a page's own size: zoomed out to fit a
        // narrow dock, it would lay pages out wider than a browser window.
        if !self.state().watched.load(Ordering::Relaxed) {
            webview
                .set_size(crate::browser_pane::UNSEEN_SIZE)
                .map_err(|e| e.to_string())?;
            webview.set_zoom(1.0).map_err(|e| e.to_string())?;
        }
        *self.state().page.lock().unwrap() = PageState::default();
        *self.state().opened.lock().unwrap() = Some(url.clone());
        let loaded = self.expect_load();
        webview.navigate(url.clone()).map_err(|e| e.to_string())?;
        self.settle(webview, claim, Some(loaded)).await
    }

    /// Whether the pane shows the page a download of `url` is to be taken
    /// from, rather than opening `url` again (`reusable`).
    async fn shows_page_from(&self, webview: &Webview, url: &Url) -> Result<bool, String> {
        // Read after the pane's queued events, as the page is.
        let page = self.page(webview).await?;
        let shown = self.state().shown.lock().unwrap().clone();
        let opened = self.state().opened.lock().unwrap().clone();
        Ok(reusable(url, opened.as_ref(), shown.as_ref(), &page))
    }

    /// Wait until the pane shows what was asked for: a page loaded with a 2xx
    /// status. A page answered with a bot check's status is given time to
    /// pass the browser and forward itself -- which it does in the pane,
    /// hidden or not -- and any other error is the site's answer. A download,
    /// which holds a `claim`, wants a file: a web page loaded in its place is
    /// given time to move on to it, and is what the download takes if it
    /// does not. A download the page started is also an end. With `next`,
    /// told of the load the caller just started, the pane is looked at once
    /// that load ends; without, at once.
    async fn settle(
        &self,
        webview: &Webview,
        claim: Option<&ClaimGuard<'_>>,
        mut next: Option<oneshot::Receiver<()>>,
    ) -> Result<(), String> {
        let load_deadline = Instant::now() + PAGE_TIMEOUT;
        let mut check_deadline: Option<Instant> = None;
        let mut forward_deadline: Option<Instant> = None;
        loop {
            if let Some(next) = next.take() {
                let _ = tokio::time::timeout(LOOK_AGAIN, next).await;
            }
            if claim.is_some_and(ClaimGuard::started) {
                return Ok(());
            }
            let now = Instant::now();
            let page = self.page(webview).await?;
            match page.verdict() {
                Verdict::Content if claim.is_some() && page.is_web_page() => {
                    let deadline = *forward_deadline.get_or_insert_with(|| {
                        tracing::info!("agent browser: waiting for a page to move on to the file");
                        now + FORWARD_WAIT
                    });
                    if now >= deadline {
                        return Ok(());
                    }
                }
                Verdict::Content => return Ok(()),
                Verdict::Refused(status) if !may_be_a_check(status) => {
                    return Err(refused(status, false));
                }
                Verdict::Refused(status) => {
                    let deadline = *check_deadline.get_or_insert_with(|| {
                        tracing::info!(status, "agent browser: waiting for a check to pass");
                        now + CHECK_WAIT
                    });
                    if now >= deadline {
                        return Err(refused(status, true));
                    }
                }
                Verdict::Loading if now >= load_deadline && check_deadline.is_none() => {
                    return Err(format!(
                        "The page did not finish loading within {} seconds",
                        PAGE_TIMEOUT.as_secs()
                    ));
                }
                Verdict::Loading => {}
            }
            next = Some(self.expect_load());
        }
    }

    /// The pane, where it shows a page an operation on the page can act on.
    fn showing(&self) -> Result<Webview, String> {
        if self.state().shown.lock().unwrap().is_none() {
            return Err(NO_PAGE.to_string());
        }
        self.webview()
    }

    /// Run `op` of `PAGE_SCRIPT` with `args` in the page the pane shows.
    async fn run<T: DeserializeOwned>(
        &self,
        webview: &Webview,
        op: &str,
        args: serde_json::Value,
    ) -> Result<T, String> {
        let answer = crate::browser_script::evaluate(webview, &page_call(op, &args)).await?;
        match serde_json::from_str::<ScriptAnswer<T>>(&answer)
            .map_err(|e| format!("The page's answer could not be read: {e}"))?
        {
            ScriptAnswer::Ok(value) => Ok(value),
            ScriptAnswer::Error(message) => Err(message),
        }
    }

    /// Follow what an action set going, once it has: a download it started,
    /// or a page it opened -- which starts loading within `ACTION_GRACE` or
    /// not at all -- until that page has loaded and is judged as any page an
    /// operation opens is. `loads` is how many pages the pane had loaded
    /// before the action. Whether the action opened a page.
    async fn follow(
        &self,
        webview: &Webview,
        claim: &ClaimGuard<'_>,
        loads: u64,
    ) -> Result<bool, String> {
        let grace = Instant::now() + ACTION_GRACE;
        let deadline = Instant::now() + PAGE_TIMEOUT;
        loop {
            // Asked for before looking, so a load that ends meanwhile still
            // wakes the wait below.
            let next = self.expect_load();
            if claim.started() {
                return Ok(false);
            }
            if self.state().loads.load(Ordering::SeqCst) != loads {
                // A check the page answered with is given time to pass, and a
                // refusal is the site's answer, as for a page opened.
                self.settle(webview, None, None).await?;
                return Ok(true);
            }
            let loading = crate::browser_status::is_loading(webview).await?;
            let now = Instant::now();
            if !loading && now >= grace {
                return Ok(false);
            }
            if now >= deadline {
                return Err(format!(
                    "The page did not finish loading within {} seconds",
                    PAGE_TIMEOUT.as_secs()
                ));
            }
            let _ = tokio::time::timeout(ACTION_POLL, next).await;
        }
    }

    /// Set `action` going in the pane.
    async fn start(&self, webview: &Webview, action: &BrowserAction) -> Result<(), String> {
        let (op, args) = match action {
            BrowserAction::Navigate { url } => {
                let url = web_url(url)?;
                *self.state().page.lock().unwrap() = PageState::default();
                *self.state().opened.lock().unwrap() = Some(url.clone());
                return webview.navigate(url).map_err(|e| e.to_string());
            }
            BrowserAction::Reload => return webview.reload().map_err(|e| e.to_string()),
            BrowserAction::Click { element } => ("click", serde_json::json!({ "ref": element })),
            BrowserAction::Type {
                element,
                text,
                submit,
            } => (
                "type",
                serde_json::json!({ "ref": element, "text": text, "submit": submit }),
            ),
            BrowserAction::Select { element, option } => (
                "select",
                serde_json::json!({ "ref": element, "option": option }),
            ),
            BrowserAction::PressKey { key, element } => (
                "press_key",
                serde_json::json!({ "ref": element, "key": key }),
            ),
            BrowserAction::Scroll { element, down } => (
                "scroll",
                serde_json::json!({ "ref": element, "down": down }),
            ),
            BrowserAction::Back => ("back", serde_json::json!({})),
            BrowserAction::Forward => ("forward", serde_json::json!({})),
        };
        self.run::<serde_json::Value>(webview, op, args)
            .await
            .map(drop)
    }

    /// Take what the pane shows as it loaded it, by the name its response
    /// gave it -- the PDF a site let through once, without asking again.
    #[cfg(target_os = "macos")]
    async fn take_shown_page(
        &self,
        webview: &Webview,
        _fetched: oneshot::Receiver<Fetched>,
    ) -> Result<StagedDownload, String> {
        let (answer, answered) = oneshot::channel();
        let app = self.app.clone();
        webview
            .with_webview(move |platform| {
                // Read with the document, on the main thread, so a page that
                // replaces it meanwhile cannot lend it its name.
                let name = app
                    .state::<AgentState>()
                    .page
                    .lock()
                    .unwrap()
                    .suggested_name
                    .clone();
                crate::browser_webkit_download::loaded_document(&platform, move |data| {
                    // Nothing is waiting if the operation went meanwhile.
                    answer.send(data.map(|data| (name, data))).ok();
                });
            })
            .map_err(|e| e.to_string())?;
        let (name, data) = answered
            .await
            .map_err(|_| "The agent browser closed".to_string())??;
        let name = name.ok_or_else(|| "WebKit gave the page no name to save it by".to_string())?;
        let name = Path::new(&name)
            .file_name()
            .ok_or_else(|| format!("The page's name is not a file name: {name}"))?
            .to_os_string();
        let dir = staging_dir(&self.app, AGENT_OWNER)?;
        let file = dir.join(&name);
        let staged = StagedDownload::new(dir, file.clone(), name.to_string_lossy().into_owned());
        tokio::fs::write(&file, data)
            .await
            .map_err(|e| format!("Could not stage the page: {e}"))?;
        Ok(staged)
    }

    /// Download what the pane shows from its own address, through the pane's
    /// own session, as the user's pane's Save to library does.
    #[cfg(not(target_os = "macos"))]
    async fn take_shown_page(
        &self,
        webview: &Webview,
        fetched: oneshot::Receiver<Fetched>,
    ) -> Result<StagedDownload, String> {
        webview
            .eval(crate::browser_pane::SAVE_PAGE_SCRIPT)
            .map_err(|e| e.to_string())?;
        staged(fetched).await
    }
}

/// The script that runs `op` of `PAGE_SCRIPT` with `args`.
fn page_call(op: &str, args: &serde_json::Value) -> String {
    format!(
        "{PAGE_SCRIPT}({}, {args})",
        serde_json::Value::String(op.to_string())
    )
}

/// The download the agent's pane finished for an operation, staged.
async fn staged(fetched: oneshot::Receiver<Fetched>) -> Result<StagedDownload, String> {
    let Fetched { path, success } = fetched
        .await
        .map_err(|_| "The agent browser stopped before the download finished".to_string())?;
    let dir = path
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "The download has no staging directory".to_string())?;
    let suggested_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let staged = StagedDownload::new(dir, path, suggested_name);
    if !success {
        return Err("The agent browser could not download it".to_string());
    }
    Ok(staged)
}

#[async_trait]
impl AgentBrowser for DesktopAgentBrowser {
    async fn download(&self, url: &str) -> Result<StagedDownload, String> {
        let url = web_url(url)?;
        let _turn = self.state().turn.lock().await;
        let _busy = Busy::new(&self.app);
        let webview = self.webview()?;
        let (answer, fetched) = oneshot::channel();
        let claim = ClaimGuard::new(self.state(), answer);
        // Loaded first rather than downloaded outright, because some sites
        // tell the two apart: the ACM Digital Library answers a bare download
        // request with a page, and serves the PDF to a browser that has
        // loaded it. Opening it may start a download of its own, of a file
        // served as an attachment; otherwise what it shows is taken.
        if self.shows_page_from(&webview, &url).await? {
            tracing::info!(url = %url, "agent browser: taking the download from the page it shows, not opening it again");
            self.settle(&webview, Some(&claim), None).await?;
        } else {
            self.open(&webview, &url, Some(&claim)).await?;
        }
        let staged = if claim.started() {
            staged(fetched).await?
        } else {
            self.take_shown_page(&webview, fetched).await?
        };
        drop(claim);
        // The page is already in the pane, where the user will look for it.
        if is_web_page(staged.file()).map_err(|e| e.to_string())? {
            tracing::warn!(
                url = %url,
                bytes = std::fs::metadata(staged.file()).map(|m| m.len()).unwrap_or(0),
                title = ?page_title(staged.file()),
                "agent browser: the download came back as a page"
            );
            return Err(NEEDS_USER.to_string());
        }
        Ok(staged)
    }

    async fn read(&self, url: Option<&str>) -> Result<BrowserPage, String> {
        let url = url.map(web_url).transpose()?;
        let _turn = self.state().turn.lock().await;
        let _busy = Busy::new(&self.app);
        let webview = match url {
            Some(url) => {
                let webview = self.webview()?;
                self.open(&webview, &url, None).await?;
                webview
            }
            None => self.showing()?,
        };
        let report = crate::browser_script::evaluate(&webview, READ_SCRIPT).await?;
        let page: PageReport = serde_json::from_str(&report)
            .map_err(|e| format!("The page's report could not be read: {e}"))?;
        if !is_page_type(&page.content_type) {
            return Err(format!(
                "This address serves a file ({}), not a page; use download with through_browser=true",
                page.content_type
            ));
        }
        Ok(BrowserPage {
            url: page.url,
            title: page.title,
            text: page.text,
        })
    }

    async fn render(&self, url: &str, ready: Option<&str>) -> Result<RenderedPage, String> {
        let url = web_url(url)?;
        let _turn = self.state().turn.lock().await;
        let _busy = Busy::new(&self.app);
        let webview = self.webview()?;
        self.open(&webview, &url, None).await?;
        if let Some(selector) = ready {
            self.wait_until_drawn(&webview, selector).await?;
        }
        let report = crate::browser_script::evaluate(&webview, RENDER_SCRIPT).await?;
        let page: RenderReport = serde_json::from_str(&report)
            .map_err(|e| format!("The page's report could not be read: {e}"))?;
        if !is_page_type(&page.content_type) {
            return Err(format!(
                "{} serves a file ({}), not a page",
                page.url, page.content_type
            ));
        }
        Ok(RenderedPage {
            url: page.url,
            html: page.html,
        })
    }

    async fn elements(&self, query: Option<&str>, limit: usize) -> Result<BrowserElements, String> {
        let _turn = self.state().turn.lock().await;
        let webview = self.showing()?;
        self.run(
            &webview,
            "elements",
            serde_json::json!({ "query": query, "limit": limit }),
        )
        .await
    }

    async fn act(&self, action: BrowserAction) -> Result<ActionOutcome, String> {
        let _turn = self.state().turn.lock().await;
        let _busy = Busy::new(&self.app);
        let webview = match action {
            BrowserAction::Navigate { .. } => self.webview()?,
            _ => self.showing()?,
        };
        let (answer, mut fetched) = oneshot::channel();
        let claim = ClaimGuard::new(self.state(), answer);
        let loads = self.state().loads.load(Ordering::SeqCst);
        self.start(&webview, &action).await?;
        let navigated = self.follow(&webview, &claim, loads).await?;
        let download = self
            .state()
            .claim
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|claim| claim.url.clone());
        // A download the action started is not kept: one still running is
        // discarded as it ends, one already over is discarded now.
        drop(claim);
        if let Ok(done) = fetched.try_recv() {
            clear_staging(&done.path);
        }
        if navigated && !matches!(action, BrowserAction::Navigate { .. }) {
            // The page shown came from the action, not from the address last
            // opened: a download of that address must not be taken from it.
            *self.state().opened.lock().unwrap() = None;
        }
        let page: Whereabouts = self.run(&webview, "where", serde_json::json!({})).await?;
        Ok(ActionOutcome {
            url: page.url,
            title: page.title,
            navigated,
            download,
        })
    }

    async fn screenshot(&self) -> Result<Vec<u8>, String> {
        let _turn = self.state().turn.lock().await;
        let webview = self.showing()?;
        crate::browser_snapshot::capture(&webview).await
    }
}

impl DesktopAgentBrowser {
    /// Give a loaded page a few seconds to draw something `selector` matches:
    /// a page that fills itself in by script after it has loaded. One that
    /// never does is taken as it is, since a listing with nothing on it is an
    /// answer too.
    async fn wait_until_drawn(&self, webview: &Webview, selector: &str) -> Result<(), String> {
        let script = ready_script(selector);
        let deadline = Instant::now() + READY_WAIT;
        loop {
            match crate::browser_script::evaluate(webview, &script)
                .await?
                .as_str()
            {
                "yes" => return Ok(()),
                "invalid" => {
                    tracing::warn!(
                        selector,
                        "agent browser: the browser does not read this selector, so nothing waits for it"
                    );
                    return Ok(());
                }
                _ if Instant::now() >= deadline => {
                    tracing::info!(
                        selector,
                        "agent browser: the page drew nothing the selector matches; taking it as it is"
                    );
                    return Ok(());
                }
                _ => tokio::time::sleep(READY_LOOK).await,
            }
        }
    }
}

/// The `<title>` of a downloaded page, for saying in the log what a site
/// answered with instead of the file.
fn page_title(path: &Path) -> Option<String> {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(64 * 1024)
        .read_to_end(&mut head)
        .ok()?;
    let head = String::from_utf8_lossy(&head);
    // ASCII lowercasing keeps every character's length, so a position found
    // in the lowered text is the same position in the text.
    let lowered = head.to_ascii_lowercase();
    let open = lowered.find("<title")?;
    let start = open + lowered[open..].find('>')? + 1;
    let end = start + lowered[start..].find("</title")?;
    Some(head[start..end].trim().chars().take(200).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claimed(state: &AgentState) -> Option<String> {
        state
            .claim
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|claim| claim.url.clone())
    }

    #[test]
    fn an_operation_claims_its_first_download_and_abandons_it_when_dropped() {
        let state = AgentState::default();
        let (answer, _fetched) = oneshot::channel();
        let guard = ClaimGuard::new(&state, answer);
        assert!(!guard.started());
        state.claim.lock().unwrap().as_mut().unwrap().url = Some("https://a/1".to_string());
        assert!(guard.started());
        assert_eq!(claimed(&state).as_deref(), Some("https://a/1"));
        drop(guard);
        assert!(state.claim.lock().unwrap().is_none());
        assert!(state.abandoned.lock().unwrap().contains("https://a/1"));
    }

    #[test]
    fn a_delivered_download_is_not_abandoned() {
        let state = AgentState::default();
        let (answer, _fetched) = oneshot::channel();
        let guard = ClaimGuard::new(&state, answer);
        {
            let mut claim = state.claim.lock().unwrap();
            let claim = claim.as_mut().unwrap();
            claim.url = Some("https://a/1".to_string());
            claim.answer.take();
        }
        drop(guard);
        assert!(state.abandoned.lock().unwrap().is_empty());
    }

    fn url(address: &str) -> Url {
        Url::parse(address).unwrap()
    }

    fn page(status: Option<u16>, loaded: bool) -> PageState {
        PageState {
            status,
            loaded,
            suggested_name: None,
            mime_type: None,
        }
    }

    #[test]
    fn a_page_is_told_from_a_file_by_its_type() {
        let typed = |mime: Option<&str>| PageState {
            mime_type: mime.map(str::to_string),
            ..page(Some(200), true)
        };
        assert!(typed(Some("text/html")).is_web_page());
        assert!(typed(Some("application/xhtml+xml")).is_web_page());
        assert!(!typed(Some("application/pdf")).is_web_page());
        assert!(!typed(None).is_web_page());
    }

    const ASKED: &str = "https://www.research-collection.ethz.ch/bitstreams/5c1c/download";
    const LED_TO: &str =
        "https://www.research-collection.ethz.ch/server/api/core/bitstreams/5c1c/content";

    /// Whether a download of `ASKED` reuses the pane's page, with `opened` the
    /// address last opened there and `shown` the page it last loaded.
    fn reuses(opened: Option<&str>, shown: Option<&str>, page: PageState) -> bool {
        let (opened, shown) = (opened.map(url), shown.map(url));
        reusable(&url(ASKED), opened.as_ref(), shown.as_ref(), &page)
    }

    #[test]
    fn a_download_is_taken_from_the_page_already_at_its_address() {
        // A check passed in the pane, which reloaded the same address.
        assert!(reuses(Some(ASKED), Some(ASKED), page(Some(200), true)));
        // Opened by the user from the address bar, or before the pane
        // remembered what it opened: the address shown is enough.
        assert!(reuses(None, Some(ASKED), page(Some(200), true)));
        // Another place in the same page.
        let elsewhere_in_it = format!("{ASKED}#page=2");
        assert!(reuses(None, Some(&elsewhere_in_it), page(Some(200), true)));
        // Still loading what the check forwarded to: waited for, not reloaded.
        assert!(reuses(Some(ASKED), Some(ASKED), page(Some(200), false)));
    }

    #[test]
    fn a_download_is_taken_from_the_page_its_address_led_to() {
        assert!(reuses(Some(ASKED), Some(LED_TO), page(Some(200), true)));
        // A PDF shown from elsewhere, with no HTTP status.
        assert!(reuses(Some(ASKED), Some(LED_TO), page(None, true)));
    }

    #[test]
    fn an_address_is_opened_afresh_where_the_pane_shows_no_page_from_it() {
        // A pane just made, which has loaded nothing -- even where the address
        // was opened in a pane before it.
        assert!(!reuses(None, None, page(None, false)));
        assert!(!reuses(Some(ASKED), None, page(Some(200), true)));
        // Another address opened since.
        let other = "https://dl.acm.org/doi/pdf/10.1145/1";
        assert!(!reuses(Some(other), Some(LED_TO), page(Some(200), true)));
        // The check not passed yet starts over; an error is asked again.
        assert!(!reuses(Some(ASKED), Some(LED_TO), page(Some(403), true)));
        assert!(!reuses(Some(ASKED), Some(ASKED), page(Some(404), true)));
    }

    #[test]
    fn a_page_is_what_was_asked_for_once_loaded_with_a_2xx_status() {
        let page = |status, loaded| page(status, loaded).verdict();
        assert_eq!(page(Some(200), false), Verdict::Loading);
        assert_eq!(page(Some(200), true), Verdict::Content);
        assert_eq!(page(Some(204), true), Verdict::Content);
        // A document with no HTTP status: a file shown from elsewhere.
        assert_eq!(page(None, true), Verdict::Content);
        assert_eq!(page(Some(403), true), Verdict::Refused(403));
        assert_eq!(page(Some(404), true), Verdict::Refused(404));
        assert!(may_be_a_check(403) && may_be_a_check(503));
        assert!(!may_be_a_check(404) && !may_be_a_check(401));
    }

    #[test]
    fn a_downloaded_page_is_named_by_its_title() {
        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("page");
        std::fs::write(&page, "<html><head><TITLE> Just a moment… </TITLE>").unwrap();
        assert_eq!(page_title(&page).as_deref(), Some("Just a moment…"));
        std::fs::write(&page, "<html><body>no title").unwrap();
        assert_eq!(page_title(&page), None);
    }

    #[test]
    fn the_ready_script_carries_the_selector_as_a_string() {
        let script = ready_script(r#"a[href="x"]"#);
        assert!(script.contains(r#"document.querySelector("a[href=\"x\"]")"#));
        assert!(is_page_type("text/html; charset=utf-8"));
        assert!(is_page_type(""));
        assert!(!is_page_type("application/pdf"));
    }

    #[test]
    fn the_read_script_reports_a_json_string() {
        assert!(READ_SCRIPT.starts_with("JSON.stringify("));
        let report: PageReport = serde_json::from_str(
            r#"{"url":"https://a/","title":"T","contentType":"text/html","text":"x"}"#,
        )
        .unwrap();
        assert_eq!(report.content_type, "text/html");
    }
}

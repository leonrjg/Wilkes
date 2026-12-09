//! The app's browser: a webview of the desktop app's own, signed in to
//! whatever the user signed in to in the browser pane, that pages are fetched
//! and read through as the user's own browser would.
//!
//! Some sites refuse a plain HTTP client whatever cookies it carries -- the ACM
//! Digital Library answers 403 -- but serve the same address to a browser the
//! user is signed in with, and some draw their content with script, so only a
//! browser sees it at all. Wilkes owns no such browser outside the desktop
//! app, so this is a boundary the desktop app fills in and every other host
//! leaves empty; whatever needs it says so rather than falling back to a fetch
//! the site would refuse.
//!
//! Two kinds of caller use it: the MCP tools, which their host hands the
//! browser to (so a host decides whether agents may browse), and custom
//! integrations made to be read through it (`[http] transport = "browser"`),
//! which are built from settings wherever a registry is needed and so find
//! the installation's browser through [`installed`].
//!
//! The browser only fetches. What becomes of a download -- its name, the size
//! limit, whether the library already has it -- is decided by the same core
//! rules every other download keeps.

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde::Serialize;
use tracing::error;

/// What anything that needs the app's browser answers where there is none.
pub const BROWSER_UNAVAILABLE: &str =
    "The agent browser is only available while the Wilkes desktop app is running";

/// A file the browser downloaded into a staging directory of its own, which
/// goes with it.
#[derive(Debug)]
pub struct StagedDownload {
    dir: PathBuf,
    file: PathBuf,
    /// The name the site gave the file.
    pub suggested_name: String,
}

impl StagedDownload {
    /// `file` inside `dir`, a directory that holds nothing else worth keeping:
    /// it is removed when this is dropped.
    pub fn new(dir: PathBuf, file: PathBuf, suggested_name: String) -> Self {
        Self {
            dir,
            file,
            suggested_name,
        }
    }

    pub fn file(&self) -> &Path {
        &self.file
    }
}

impl Drop for StagedDownload {
    fn drop(&mut self) {
        if let Err(e) = std::fs::remove_dir_all(&self.dir) {
            if e.kind() != std::io::ErrorKind::NotFound {
                error!("agent browser: could not clear {}: {e}", self.dir.display());
            }
        }
    }
}

/// A page as the browser shows it, as text.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct BrowserPage {
    /// Where the browser ended up, after any redirect.
    pub url: String,
    pub title: String,
    /// The page's text as the browser renders it.
    pub text: String,
}

/// A page as the browser shows it, as markup: the document after its scripts
/// have run, which is what a page drawn by script holds and its source does
/// not.
#[derive(Clone, Debug, PartialEq)]
pub struct RenderedPage {
    /// Where the browser ended up, after any redirect.
    pub url: String,
    pub html: String,
}

#[async_trait]
pub trait AgentBrowser: Send + Sync {
    /// Download `url` through the browser's own session. A page in place of a
    /// file -- a sign-in, a check, a paywall -- is an error, and the browser
    /// is left showing it for the user to deal with.
    async fn download(&self, url: &str) -> Result<StagedDownload, String>;

    /// Open `url` and return the page it lands on.
    async fn read(&self, url: &str) -> Result<BrowserPage, String>;

    /// Open `url` and return the document it lands on, once loaded. With
    /// `ready`, a CSS selector, the page is also given a few seconds to draw
    /// something it matches, for a page that fills itself in by script after
    /// it has loaded; a page that never does is returned as it is, since an
    /// empty listing is an answer too.
    async fn render(&self, url: &str, ready: Option<&str>) -> Result<RenderedPage, String>;
}

/// The installation's browser, where the host has one.
static INSTALLED: RwLock<Option<Arc<dyn AgentBrowser>>> = RwLock::new(None);

/// Make `browser` the one integrations read through: the desktop app's, once
/// it has started.
pub fn install(browser: Arc<dyn AgentBrowser>) {
    *INSTALLED.write().unwrap_or_else(|p| p.into_inner()) = Some(browser);
}

/// The installation's browser, or none outside the desktop app.
pub fn installed() -> Option<Arc<dyn AgentBrowser>> {
    INSTALLED.read().unwrap_or_else(|p| p.into_inner()).clone()
}

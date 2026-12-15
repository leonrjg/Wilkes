//! The agent's browser: a webview of the desktop app's own, signed in to
//! whatever the user signed in to in the browser pane, that MCP tools fetch
//! and read pages through, and that the agent drives where a page has to be
//! worked through. It is the app's browser, which custom integrations
//! read through too, so it is defined in `wilkes_core::browser`; the MCP
//! tools are handed it by their host, which decides whether agents browse.

pub use wilkes_core::browser::{
    ActionOutcome, AgentBrowser, BrowserAction, BrowserElement, BrowserElements, BrowserPage,
    RenderedPage, StagedDownload, BROWSER_UNAVAILABLE,
};

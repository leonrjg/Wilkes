//! The HTTP status of each page the agent's pane loads, and whether it is
//! loading one. The status is heard here on the platforms
//! where it is heard apart from the navigation itself: WebKitGTK says it as
//! the response is committed, WebView2 once the navigation completes. On
//! macOS the pane's navigation stand-in hears it (`browser_webkit_download`).
//!
//! The agent judges a page by it: a document answered with an error is not
//! what was asked for, and a bot check's status says the page may yet move on.

#[cfg(not(target_os = "macos"))]
use tauri::AppHandle;
use tauri::Webview;
use tokio::sync::oneshot;
#[cfg(not(target_os = "macos"))]
use tracing::error;

/// Whether the agent's pane is loading a page into its main frame: asked of
/// WebKit, which knows; on WebView2, from the navigations it has said start
/// and complete (`listen`), which only ever concern the main frame.
pub(crate) async fn is_loading(webview: &Webview) -> Result<bool, String> {
    let (answer, answered) = oneshot::channel();
    #[cfg(target_os = "macos")]
    webview
        .with_webview(move |platform| {
            // SAFETY: `inner` is the pane's live WKWebView, on the main
            // thread, where `with_webview` calls back.
            let view = unsafe { &*platform.inner().cast::<objc2::runtime::AnyObject>() };
            let loading: bool = unsafe { objc2::msg_send![view, isLoading] };
            answer.send(loading).ok();
        })
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    webview
        .with_webview(move |platform| {
            use webkit2gtk::WebViewExt;
            answer.send(platform.inner().is_loading()).ok();
        })
        .map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use tauri::Manager;
        // Read on the main thread, after the navigation events queued there.
        let app = webview.app_handle().clone();
        webview
            .with_webview(move |_| {
                answer.send(crate::agent_browser::navigating(&app)).ok();
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (webview, answer);
        return Err("The agent browser is not supported on this platform".to_string());
    }
    answered
        .await
        .map_err(|_| "The agent browser closed".to_string())
}

/// Start noting the status of every page the agent's pane loads.
#[cfg(not(target_os = "macos"))]
pub(crate) fn listen(webview: &Webview, app: &AppHandle) {
    #[cfg(target_os = "linux")]
    let listening = gtk::listen(webview, app.clone());
    #[cfg(windows)]
    let listening = webview2::listen(webview, app.clone());
    #[cfg(not(any(target_os = "linux", windows)))]
    let listening: tauri::Result<()> = {
        let _ = (webview, app);
        Ok(())
    };
    if let Err(e) = listening {
        error!("agent browser: could not listen for its pages' statuses: {e}");
    }
}

#[cfg(target_os = "linux")]
mod gtk {
    use tauri::{AppHandle, Webview};
    use webkit2gtk::{LoadEvent, URIResponseExt, WebResourceExt, WebViewExt};

    use crate::browser_pane::PaneId;

    pub fn listen(webview: &Webview, app: AppHandle) -> tauri::Result<()> {
        webview.with_webview(move |platform| {
            platform.inner().connect_load_changed(move |view, event| {
                if event != LoadEvent::Committed {
                    return;
                }
                let status = view
                    .main_resource()
                    .and_then(|resource| resource.response())
                    .map(|response| response.status_code())
                    // Not an HTTP document: WebKitGTK says 0.
                    .filter(|status| *status != 0)
                    .and_then(|status| u16::try_from(status).ok());
                // The name and type are for taking the document as loaded,
                // which only macOS does.
                crate::agent_browser::response_arrived(
                    &app,
                    &PaneId::agent(),
                    crate::agent_browser::Response {
                        status,
                        suggested_name: None,
                        mime_type: None,
                    },
                );
            });
        })
    }
}

#[cfg(windows)]
mod webview2 {
    use tauri::{AppHandle, Webview};
    use tracing::error;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2NavigationCompletedEventArgs2;
    use webview2_com::{NavigationCompletedEventHandler, NavigationStartingEventHandler};
    use windows_core::Interface;

    pub fn listen(webview: &Webview, app: AppHandle) -> tauri::Result<()> {
        webview.with_webview(move |platform| {
            // SAFETY: COM calls on the pane's own live WebView2, on the thread
            // that made it, where `with_webview` calls back.
            let listening = unsafe {
                (|| -> windows_core::Result<()> {
                    let core = platform.controller().CoreWebView2()?;
                    let started = {
                        let app = app.clone();
                        NavigationStartingEventHandler::create(Box::new(move |_, _| {
                            crate::agent_browser::navigation_started(&app);
                            Ok(())
                        }))
                    };
                    let mut token = 0;
                    core.add_NavigationStarting(&started, &mut token)?;
                    let handler =
                        NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                            let Some(args) = args else { return Ok(()) };
                            let mut status = 0;
                            args.cast::<ICoreWebView2NavigationCompletedEventArgs2>()?
                                .HttpStatusCode(&mut status)?;
                            // 0: no HTTP status, as for a page that failed to load.
                            let status = u16::try_from(status).ok().filter(|status| *status != 0);
                            crate::agent_browser::response_completed(&app, status);
                            Ok(())
                        }));
                    let mut token = 0;
                    core.add_NavigationCompleted(&handler, &mut token)
                })()
            };
            if let Err(e) = listening {
                error!("agent browser: WebView2 would not report its pages' statuses: {e}");
            }
        })
    }
}

//! Where the window's own controls -- macOS's traffic lights -- are drawn over
//! the page.
//!
//! A workspace window's title bar is overlaid on the page (`titleBarStyle:
//! Overlay` in tauri.conf.json), so the page's top row is the title bar and
//! has the traffic lights in it. `trafficLightPosition` says where they go,
//! and the shell alone keeps them there. Where that comes out, in the page's
//! pixels, depends on how the system's version draws them, so the page asks
//! here instead of repeating numbers that match only one of them.
//!
//! The page moves its window by that row itself (`data-tauri-drag-region`),
//! except while the window is not in front: see [`drag_windows_behind`].

use serde::Serialize;

/// The corner of the page the traffic lights take: from its top-left, through
/// them, to as far past them as they are from the edges. A row of this height
/// has them in its middle, and what starts at this width is as far from them
/// as they are from the window's side. In CSS pixels.
// Only macOS draws its controls over the page, so elsewhere none is made.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub(crate) struct WindowControls {
    width: f64,
    height: f64,
}

/// How AppKit draws the traffic lights, whatever their place: the size of
/// one, how far apart they start, and how far they stand above the bottom of
/// the strip along the window's top that holds them.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy)]
struct Buttons {
    width: f64,
    height: f64,
    pitch: f64,
    above_strip_bottom: f64,
}

/// The corner `buttons` take once the shell has put them at `x`, `y`: the
/// first one's left edge at `x`, and the strip made `y` taller than a button,
/// which moves them down with its bottom.
///
/// Worked out, not read off the buttons: a change of appearance has AppKit
/// put them back at its own place until the window is next drawn, and the
/// page, which sets the appearance as it loads, asks within that moment.
#[cfg(any(target_os = "macos", test))]
fn corner(buttons: Buttons, x: f64, y: f64) -> WindowControls {
    let top = y - buttons.above_strip_bottom;
    WindowControls {
        width: 2.0 * x + 2.0 * buttons.pitch + buttons.width,
        height: 2.0 * top + buttons.height,
    }
}

/// The corner the traffic lights take of the calling webview, or none where
/// they are not drawn over it: on other platforms, in a window with a title
/// bar of its own, and in full screen, where macOS shows them with the menu
/// bar instead.
#[tauri::command]
pub(crate) async fn window_controls(
    webview: tauri::Webview,
) -> Result<Option<WindowControls>, String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;

        let place = configured_place(webview.app_handle())?;
        let (sender, measured) = tokio::sync::oneshot::channel();
        webview
            .with_webview(move |platform| {
                // SAFETY: `with_webview` calls back on the main thread, with
                // the live NSWindow holding this webview.
                let buttons = unsafe { overlaid_buttons(&*platform.ns_window().cast()) };
                if sender.send(buttons).is_err() {
                    tracing::warn!("window controls: measured after the request was dropped");
                }
            })
            .map_err(|error| format!("Could not reach the window: {error}"))?;
        let buttons = measured
            .await
            .map_err(|_| "The window closed before its controls were measured".to_string())?;
        Ok(buttons.map(|buttons| corner(buttons, place.x, place.y)))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = webview;
        Ok(None)
    }
}

/// Where the traffic lights are configured to be. The windows drawn this way
/// are all built from the main window's configuration.
#[cfg(target_os = "macos")]
fn configured_place(
    app: &tauri::AppHandle,
) -> Result<tauri::utils::config::LogicalPosition, String> {
    app.config()
        .app
        .windows
        .iter()
        .find(|window| window.label == crate::native_open::MAIN_WINDOW_LABEL)
        .and_then(|window| window.traffic_light_position.clone())
        .ok_or_else(|| "The main window has no trafficLightPosition".to_string())
}

/// Lets a window that is not in front be moved by its title row at the first
/// press, as it would be by a title bar of its own. The page never hears that
/// press: a webview leaves the one that brings its window forward to the
/// window. For the same reason it does not matter what of the page is under
/// it -- nothing there would have answered.
///
/// Called once, on the main thread, for every window there will be.
pub(crate) fn drag_windows_behind(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::ptr::NonNull;

        use block2::RcBlock;
        use objc2::{ClassType, MainThreadMarker};
        use objc2_app_kit::{NSButton, NSEvent, NSEventMask};
        use objc2_foundation::NSObjectProtocol;

        let place = configured_place(app)?;
        let main_thread = MainThreadMarker::new()
            .ok_or_else(|| "Window events are only heard on the main thread".to_string())?;
        let pressed = move |event: &NSEvent| {
            let window = event.window(main_thread)?;
            if window.isKeyWindow() {
                return None;
            }
            let buttons = overlaid_buttons(&window)?;
            let at = event.locationInWindow();
            let below_top = window.frame().size.height - at.y;
            if below_top >= corner(buttons, place.x, place.y).height {
                return None;
            }
            // The traffic lights work in a window behind, too.
            // SAFETY: the content view's superview is the window's own frame,
            // which lives as long as the window.
            let frame = unsafe { window.contentView()?.superview()? };
            if frame.hitTest(at)?.isKindOfClass(NSButton::class()) {
                return None;
            }
            window.performWindowDragWithEvent(event);
            Some(())
        };
        let handler = RcBlock::new(move |event: NonNull<NSEvent>| {
            // SAFETY: AppKit calls this with the live event it is handling.
            pressed(unsafe { event.as_ref() });
            // Passed on either way, to bring the window forward.
            event.as_ptr()
        });
        // SAFETY: the handler answers with the event it was given.
        let monitor = unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(
                NSEventMask::LeftMouseDown,
                &handler,
            )
        }
        .ok_or_else(|| "AppKit refused to report presses".to_string())?;
        // Heard for as long as the application runs.
        std::mem::forget(monitor);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

/// `window`'s traffic lights, if they are drawn over its page.
#[cfg(target_os = "macos")]
fn overlaid_buttons(window: &objc2_app_kit::NSWindow) -> Option<Buttons> {
    use objc2_app_kit::{NSWindowButton, NSWindowStyleMask};

    let style = window.styleMask();
    let overlaid = style.contains(NSWindowStyleMask::FullSizeContentView)
        && window.titlebarAppearsTransparent();
    if !overlaid || style.contains(NSWindowStyleMask::FullScreen) {
        return None;
    }
    let close = window
        .standardWindowButton(NSWindowButton::CloseButton)?
        .frame();
    let minimise = window
        .standardWindowButton(NSWindowButton::MiniaturizeButton)?
        .frame();
    Some(Buttons {
        width: close.size.width,
        height: close.size.height,
        pitch: minimise.origin.x - close.origin.x,
        above_strip_bottom: close.origin.y,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// macOS 26's buttons at the configured place, as the running app draws
    /// them: 13pt from the window's left and top, in a 40pt row.
    #[test]
    fn the_corner_leaves_as_much_room_past_the_buttons_as_before_them() {
        let buttons = Buttons {
            width: 14.0,
            height: 14.0,
            pitch: 23.0,
            above_strip_bottom: 9.0,
        };
        assert_eq!(
            corner(buttons, 13.0, 22.0),
            WindowControls {
                width: 13.0 + (2.0 * 23.0 + 14.0) + 13.0,
                height: 13.0 + 14.0 + 13.0,
            }
        );
    }
}

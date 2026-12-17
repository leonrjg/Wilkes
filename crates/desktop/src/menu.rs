//! One application menu, with command availability supplied by the focused workspace.
use crate::native_open::DOCUMENT_WINDOW_LABEL;
use std::{collections::HashMap, sync::Mutex};
use tauri::{
    menu::{
        AboutMetadata, MenuBuilder, MenuEvent, MenuItem, SubmenuBuilder, HELP_SUBMENU_ID,
        WINDOW_SUBMENU_ID,
    },
    AppHandle, Emitter, Manager, Window,
};
use tauri_plugin_dialog::DialogExt;

struct WorkspaceMenu {
    items: Vec<MenuItem<tauri::Wry>>,
    enabled: Mutex<HashMap<String, Vec<String>>>,
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let mut items = Vec::new();
    let mut command = |id: &str, title: &str, key: Option<&str>| -> tauri::Result<_> {
        let item = MenuItem::with_id(app, id, title, false, key)?;
        items.push(item.clone());
        Ok(item)
    };
    let about = AboutMetadata {
        name: Some(app.package_info().name.clone()),
        version: Some(app.package_info().version.to_string()),
        copyright: app.config().bundle.copyright.clone(),
        authors: app.config().bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let settings = command("settings", "Settings…", Some("CmdOrCtrl+Comma"))?;
    let menu = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    let menu = menu.item(
        &SubmenuBuilder::new(app, &app.package_info().name)
            .about(Some(about))
            .separator()
            .item(&settings)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .separator()
            .quit()
            .build()?,
    );
    let file = SubmenuBuilder::new(app, "File")
        .item(&MenuItem::with_id(
            app,
            "new-window",
            "New Window…",
            true,
            Some("CmdOrCtrl+Shift+N"),
        )?)
        .item(&command(
            "new-workspace",
            "New Workspace…",
            Some("CmdOrCtrl+N"),
        )?)
        .item(&command("switch-workspace", "Switch Workspace…", None)?)
        .separator()
        .item(&command(
            "open-folder",
            "Open Folder…",
            Some("CmdOrCtrl+O"),
        )?)
        .item(&command("save", "Save", Some("CmdOrCtrl+S"))?)
        .separator()
        .item(&command("close-tab", "Close Tab", Some("CmdOrCtrl+W"))?)
        .item(&MenuItem::with_id(
            app,
            "close-window",
            "Close Window",
            true,
            Some("CmdOrCtrl+Shift+W"),
        )?);
    #[cfg(not(target_os = "macos"))]
    let file = file.separator().quit();
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all();
    #[cfg(not(target_os = "macos"))]
    let edit = edit.separator().item(&settings);
    // Cmd/Ctrl+B stays in the webview so rich text editors retain Bold.
    let view = SubmenuBuilder::new(app, "View")
        .item(&command("sidebar", "Toggle Sidebar", None)?)
        .item(&command(
            "header",
            "Toggle Workspace Bar",
            Some("CmdOrCtrl+Shift+H"),
        )?)
        .separator()
        .item(&command("split", "Split Tab Right", None)?)
        .separator();
    #[cfg(target_os = "macos")]
    let view = view.fullscreen();
    #[cfg(not(target_os = "macos"))]
    let view = view.item(&MenuItem::with_id(
        app,
        "fullscreen",
        "Toggle Full Screen",
        true,
        Some("F11"),
    )?);
    let go = SubmenuBuilder::new(app, "Go")
        .item(&command("search", "Focus Search", Some("CmdOrCtrl+K"))?)
        .item(&command(
            "results",
            "Focus Results",
            Some("CmdOrCtrl+Shift+L"),
        )?)
        .separator()
        .item(&command("back", "Back", Some("CmdOrCtrl+BracketLeft"))?)
        .item(&command(
            "forward",
            "Forward",
            Some("CmdOrCtrl+BracketRight"),
        )?)
        .separator()
        .item(&command(
            "previous-tab",
            "Previous Tab",
            Some("Ctrl+Shift+Tab"),
        )?)
        .item(&command("next-tab", "Next Tab", Some("Ctrl+Tab"))?);
    let research = SubmenuBuilder::new(app, "Research")
        .item(&command("bookmarks", "Toggle Bookmarks", None)?)
        .item(&command("citations", "Toggle Library Citations", None)?)
        .item(&command("topics", "Toggle Topic Cloud", None)?)
        .separator()
        .item(&command(
            "literature",
            "Toggle Catalogues and Literature",
            None,
        )?)
        .item(&command("new-literature", "New Literature Pane", None)?)
        .item(&command("chat", "Toggle Document Chat", None)?)
        .item(&command("browser", "Toggle Browser", None)?);
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "Window")
        .minimize()
        .maximize();
    let help = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "Help")
        .text("shortcuts", "Keyboard Shortcuts")
        .separator()
        .item(&command("workers", "Worker Activity…", None)?)
        .item(&command("logs", "View Logs…", None)?);
    #[cfg(not(target_os = "macos"))]
    let help = help.separator().about(Some(about));
    app.set_menu(
        menu.item(&file.build()?)
            .item(&edit.build()?)
            .item(&view.build()?)
            .item(&go.build()?)
            .item(&research.build()?)
            .item(&window.build()?)
            .item(&help.build()?)
            .build()?,
    )?;
    app.manage(WorkspaceMenu {
        items,
        enabled: Mutex::default(),
    });
    Ok(())
}

impl WorkspaceMenu {
    fn apply(&self, label: &str) -> anyhow::Result<()> {
        // Release the lock before touching platform menu objects on the UI thread.
        let enabled = self
            .enabled
            .lock()
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .get(label)
            .cloned();
        for item in &self.items {
            let id = item.id().as_ref();
            let reader = label == DOCUMENT_WINDOW_LABEL && id == "close-tab";
            item.set_enabled(
                reader
                    || enabled
                        .as_ref()
                        .is_some_and(|ids| ids.iter().any(|s| s == id)),
            )?;
        }
        Ok(())
    }
}

pub fn refresh(window: &Window, event: &tauri::WindowEvent) -> anyhow::Result<()> {
    let Some(menu) = window.try_state::<WorkspaceMenu>() else {
        return Ok(());
    };
    match event {
        tauri::WindowEvent::Destroyed => {
            menu.enabled
                .lock()
                .map_err(|e| anyhow::anyhow!("{e}"))?
                .remove(window.label());
        }
        tauri::WindowEvent::Focused(true) => menu.apply(window.label())?,
        _ => {}
    }
    Ok(())
}

#[tauri::command]
pub fn set_menu_commands(window: Window, commands: Vec<String>) -> Result<(), String> {
    let menu = window.state::<WorkspaceMenu>();
    menu.enabled
        .lock()
        .map_err(|e| e.to_string())?
        .insert(window.label().to_owned(), commands);
    if window.is_focused().map_err(|e| e.to_string())? {
        menu.apply(window.label()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn dispatch(app: &AppHandle, event: MenuEvent) {
    if let Err(error) = run(app, event.id().as_ref()) {
        tracing::error!("menu command {:?} failed: {error:#}", event.id());
    }
}

fn run(app: &AppHandle, id: &str) -> anyhow::Result<()> {
    if id == "shortcuts" {
        let key = if cfg!(target_os = "macos") {
            "⌘"
        } else {
            "Ctrl+"
        };
        app.dialog().message(format!(
            "Focus search     {key}K or /\nFocus results     {key}Shift+L\nToggle sidebar     {key}B\nSettings     {key},\n\nSelect tab     {key}1–8\nLast tab     {key}9\nNext / previous tab     Ctrl+Tab / Ctrl+Shift+Tab\nClose tab     {key}W\nClose window     {key}Shift+W"
        )).title("Keyboard Shortcuts").show(|_| {});
        return Ok(());
    }
    let focused = app.get_focused_window();
    let manager = crate::workspace_manager(app);
    if id == "new-window"
        && focused
            .as_ref()
            .is_none_or(|w| manager.view_workspace_id(w.label()).is_none())
    {
        let label = manager
            .view_showing(&manager.active_workspace_id()?)
            .ok_or_else(|| anyhow::anyhow!("no workspace window"))?;
        let window = app
            .get_window(&label)
            .ok_or_else(|| anyhow::anyhow!("missing window {label}"))?;
        window.unminimize()?;
        window.set_focus()?;
        app.emit_to(label, "menu-command", id)?;
        return Ok(());
    }
    let window = focused.ok_or_else(|| anyhow::anyhow!("no focused window"))?;
    match id {
        "close-window" => window.close()?,
        "close-tab" if window.label() == DOCUMENT_WINDOW_LABEL => window.close()?,
        "fullscreen" => window.set_fullscreen(!window.is_fullscreen()?)?,
        _ => app.emit_to(window.label(), "menu-command", id)?,
    }
    Ok(())
}

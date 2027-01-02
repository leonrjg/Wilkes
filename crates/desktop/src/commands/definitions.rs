use wilkes_api::context::{Defined, ListedDefinitions, TermPlace};

use crate::*;

#[tauri::command]
pub(crate) async fn definitions_status(
    window: tauri::Window,
) -> Result<Vec<ListedDefinitions>, String> {
    window_context(&window)
        .definitions_status()
        .await
        .map_err(|error| format!("{error:#}"))
}

// Async though it only starts the download: that is spawned on the runtime,
// which a synchronous command does not run in.
#[tauri::command]
pub(crate) async fn definitions_fetch(source: String, window: tauri::Window) -> Result<(), String> {
    window_context(&window).definitions_fetch(source)
}

#[tauri::command]
pub(crate) fn definitions_cancel(source: String, window: tauri::Window) {
    window_context(&window).definitions_cancel_fetch(&source);
}

#[tauri::command]
pub(crate) async fn definitions_remove(
    source: String,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window).definitions_remove(source).await
}

#[tauri::command]
pub(crate) async fn definitions_of(term: String, window: tauri::Window) -> Result<Defined, String> {
    window_context(&window).definitions_of(term).await
}

#[tauri::command]
pub(crate) async fn define(
    term: String,
    place: TermPlace,
    window: tauri::Window,
) -> Result<Defined, String> {
    window_context(&window).define(term, place).await
}

#[tauri::command]
pub(crate) fn define_cancel(window: tauri::Window) {
    window_context(&window).define_cancel();
}

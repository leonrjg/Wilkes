use std::path::PathBuf;

use wilkes_api::context::{AppContext, TriedDecision};
use wilkes_core::lovm::decisions::{Decision, ListedDecision};
use wilkes_core::lovm::types::{
    Badge, Brief, DictionaryStatus, Draft, DraftComparison, Lens, LensSpan, LovmStatus,
    OpenedSession, ReaderState, SignalReport,
};
use wilkes_core::read::ReaderCatalogue;

use crate::*;

#[tauri::command]
pub(crate) async fn is_reader_ready(window: tauri::Window) -> bool {
    window_context(&window).is_reader_ready().await
}

#[tauri::command]
pub(crate) async fn get_reader_catalogue(window: tauri::Window) -> Result<ReaderCatalogue, String> {
    window_context(&window)
        .reader_catalogue()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub(crate) async fn get_reader_model_size(
    model_id: String,
    window: tauri::Window,
) -> Result<u64, String> {
    window_context(&window)
        .fetch_reader_model_size(&model_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// Download (if needed), measure and attach the configured reader. Progress
/// arrives as reader-progress, terminated by reader-done or reader-error.
#[tauri::command]
pub(crate) async fn load_reader_model(window: tauri::Window) -> Result<bool, String> {
    window_context(&window)
        .load_reader()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub(crate) async fn lovm_status(window: tauri::Window) -> Result<LovmStatus, String> {
    window_context(&window).lovm_status().await
}

#[tauri::command]
pub(crate) async fn lovm_open(
    path: PathBuf,
    text: String,
    window: tauri::Window,
) -> Result<OpenedSession, String> {
    window_context(&window).lovm_open(path, text).await
}

// Async though it only starts the passes: they are spawned on the runtime,
// which a synchronous command does not run in.
#[tauri::command]
pub(crate) async fn lovm_edit(
    path: PathBuf,
    text: String,
    cursor: usize,
    revision: u64,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window).lovm_edit(path, text, cursor, revision)
}

#[tauri::command]
pub(crate) fn lovm_close(path: PathBuf, window: tauri::Window) {
    window_context(&window).lovm_close(&path);
}

#[tauri::command]
pub(crate) async fn lovm_run_idle(path: PathBuf, window: tauri::Window) -> Result<(), String> {
    window_context(&window).lovm_run_idle(path)
}

#[tauri::command]
pub(crate) async fn lovm_lens(
    path: PathBuf,
    lens: Lens,
    window: tauri::Window,
) -> Result<Option<Vec<LensSpan>>, String> {
    window_context(&window).lovm_lens(path, lens).await
}

#[tauri::command]
pub(crate) async fn lovm_state_at(
    path: PathBuf,
    offset: usize,
    window: tauri::Window,
) -> Result<ReaderState, String> {
    window_context(&window).lovm_state_at(path, offset).await
}

#[tauri::command]
pub(crate) async fn lovm_set_brief(
    path: PathBuf,
    brief: Brief,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window).lovm_set_brief(path, brief)
}

#[tauri::command]
pub(crate) async fn lovm_dismiss(
    path: PathBuf,
    sentence: u64,
    badge: Badge,
    decision: Option<String>,
    reason: String,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window)
        .lovm_dismiss(path, sentence, badge, decision, Some(reason))
        .await
}

#[tauri::command]
pub(crate) async fn lovm_restore(
    path: PathBuf,
    sentence: u64,
    badge: Badge,
    decision: Option<String>,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window)
        .lovm_dismiss(path, sentence, badge, decision, None)
        .await
}

#[tauri::command]
pub(crate) async fn lovm_save_draft(
    path: PathBuf,
    name: String,
    window: tauri::Window,
) -> Result<Draft, String> {
    window_context(&window).lovm_save_draft(path, name).await
}

#[tauri::command]
pub(crate) fn lovm_delete_draft(
    path: PathBuf,
    draft_id: String,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window).lovm_delete_draft(&path, &draft_id)
}

#[tauri::command]
pub(crate) async fn lovm_compare_draft(
    path: PathBuf,
    draft_id: String,
    window: tauri::Window,
) -> Result<DraftComparison, String> {
    window_context(&window)
        .lovm_compare_draft(path, draft_id)
        .await
}

#[tauri::command]
pub(crate) async fn lovm_explain(
    request_id: String,
    path: PathBuf,
    event_id: String,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window)
        .lovm_explain(request_id, path, event_id)
        .await
}

#[tauri::command]
pub(crate) async fn lovm_remark(
    request_id: String,
    path: PathBuf,
    sentence: u64,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window)
        .lovm_remark(request_id, path, sentence)
        .await
}

#[tauri::command]
pub(crate) async fn lovm_retry(
    request_id: String,
    path: PathBuf,
    sentence: u64,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window)
        .lovm_retry(request_id, path, sentence)
        .await
}

#[tauri::command]
pub(crate) async fn lovm_signals(window: tauri::Window) -> Result<SignalReport, String> {
    window_context(&window)
        .lovm_signals()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub(crate) async fn lovm_validate(window: tauri::Window) -> Result<(), String> {
    window_context(&window).lovm_validate().await
}

#[tauri::command]
pub(crate) fn lovm_cancel_validation(window: tauri::Window) {
    window_context(&window).lovm_cancel_validation();
}

#[tauri::command]
pub(crate) async fn lovm_dictionaries(
    window: tauri::Window,
) -> Result<Vec<DictionaryStatus>, String> {
    window_context(&window)
        .lovm_dictionaries()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub(crate) async fn lovm_install_dictionary(
    id: String,
    window: tauri::Window,
) -> Result<(), String> {
    window_context(&window).lovm_install_dictionary(&id).await
}

#[tauri::command]
pub(crate) async fn lovm_decisions(window: tauri::Window) -> Result<Vec<ListedDecision>, String> {
    Ok(window_context(&window).lovm_decisions().await)
}

#[tauri::command]
pub(crate) fn lovm_check_decision(decision: Decision) -> Result<(), String> {
    AppContext::lovm_check_decision(&decision)
}

#[tauri::command]
pub(crate) async fn lovm_try_decision(
    path: PathBuf,
    decision: Decision,
    window: tauri::Window,
) -> Result<Vec<TriedDecision>, String> {
    window_context(&window)
        .lovm_try_decision(path, decision)
        .await
}

#[tauri::command]
pub(crate) fn lovm_cancel_try(window: tauri::Window) {
    window_context(&window).lovm_cancel_try();
}

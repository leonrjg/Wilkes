use wilkes_core::lovm::decisions::Decision;
use wilkes_core::lovm::types::{Badge, Brief, Lens};
use wilkes_core::read::engines::remote::{HostRead, ReaderAddress};
use wilkes_core::read::ReaderCatalogue;

use crate::*;

pub(crate) async fn is_reader_ready_handler(State(state): State<Arc<AppState>>) -> Json<bool> {
    Json(state.context().is_reader_ready().await)
}

pub(crate) async fn reader_catalogue_handler(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ReaderCatalogue>, (StatusCode, Json<ErrorBody>)> {
    state
        .context()
        .reader_catalogue()
        .await
        .map(Json)
        .map_err(|e| server_err(format!("{e:#}")))
}

/// What this Wilkes can read with, for another one that would read here.
/// Unlike `/api/reader/catalogue`, which is what this instance's own settings
/// choose from, and so another host's when it reads there.
pub(crate) async fn reader_capabilities_handler(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ReaderCatalogue>, (StatusCode, Json<ErrorBody>)> {
    state
        .context()
        .local_reader_catalogue()
        .await
        .map(Json)
        .map_err(|e| server_err(format!("{e:#}")))
}

/// Make a reader ready on this machine for another Wilkes, downloading and
/// measuring its model if it has to: `progress` events, ended by `ready`,
/// which says what the model turned out to be, or `error`. This instance's own
/// reader is untouched.
pub(crate) async fn prepare_reader_handler(
    State(state): State<Arc<AppState>>,
    Json(address): Json<ReaderAddress>,
) -> impl IntoResponse {
    let (events_tx, events_rx) = tokio::sync::mpsc::channel(64);
    let context = state.context();
    let preparing =
        tokio::spawn(async move { context.prepare_model_reader(address, events_tx).await });
    stream_to_caller(
        ReceiverStream::new(events_rx),
        Some(preparing),
        host_sse_event,
    )
}

/// Read for another Wilkes with the model it names: `progress` events where
/// there is a download, ended by `answer` or `error`. Closing the connection
/// withdraws the read.
pub(crate) async fn read_handler(
    State(state): State<Arc<AppState>>,
    Json(read): Json<HostRead>,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorBody>)> {
    let events = state
        .context()
        .read_with_model(read)
        .await
        .map_err(consumer_err)?;
    Ok(stream_to_caller(
        ReceiverStream::new(events),
        None,
        host_sse_event,
    ))
}

#[derive(Deserialize)]
pub(crate) struct ReaderModelSizeQuery {
    pub(crate) model_id: String,
}

pub(crate) async fn reader_model_size_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ReaderModelSizeQuery>,
) -> Result<Json<u64>, (StatusCode, Json<ErrorBody>)> {
    state
        .context()
        .fetch_reader_model_size(&query.model_id)
        .await
        .map(Json)
        .map_err(|e| server_err(format!("{e:#}")))
}

pub(crate) async fn load_reader_model_handler(
    State(state): State<Arc<AppState>>,
) -> Result<Json<bool>, (StatusCode, Json<ErrorBody>)> {
    state
        .context()
        .load_reader()
        .await
        .map(Json)
        .map_err(|e| server_err(format!("{e:#}")))
}

/// The body of `POST /api/lovm/{command}`, one variant per command.
///
/// One endpoint rather than twenty, because all but a few act on a draft and
/// every draft's path has to be confined to the uploads the same way.
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LovmCommand {
    Status {},
    Open {
        path: String,
        text: String,
    },
    Edit {
        path: String,
        text: String,
        cursor: usize,
        revision: u64,
    },
    Close {
        path: String,
    },
    RunIdle {
        path: String,
    },
    Lens {
        path: String,
        lens: Lens,
    },
    StateAt {
        path: String,
        offset: usize,
    },
    SetBrief {
        path: String,
        brief: Brief,
    },
    Dismiss {
        path: String,
        sentence: u64,
        badge: Badge,
        decision: Option<String>,
        reason: String,
    },
    Restore {
        path: String,
        sentence: u64,
        badge: Badge,
        decision: Option<String>,
    },
    SaveDraft {
        path: String,
        name: String,
    },
    DeleteDraft {
        path: String,
        draft_id: String,
    },
    CompareDraft {
        path: String,
        draft_id: String,
    },
    Explain {
        request_id: String,
        path: String,
        event_id: String,
    },
    Remark {
        request_id: String,
        path: String,
        sentence: u64,
    },
    Retry {
        request_id: String,
        path: String,
        sentence: u64,
    },
    Decisions {},
    CheckDecision {
        decision: Decision,
    },
    TryDecision {
        path: String,
        decision: Decision,
    },
    CancelTry {},
    Signals {},
    Validate {},
    CancelValidation {},
    Dictionaries {},
    InstallDictionary {
        id: String,
    },
}

fn reply<T: serde::Serialize>(
    result: Result<T, String>,
) -> Result<axum::response::Response, (StatusCode, Json<ErrorBody>)> {
    result
        .map(|value| Json(value).into_response())
        .map_err(server_err)
}

fn done(
    result: Result<(), String>,
) -> Result<axum::response::Response, (StatusCode, Json<ErrorBody>)> {
    result
        .map(|()| StatusCode::NO_CONTENT.into_response())
        .map_err(server_err)
}

pub(crate) async fn lovm_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(command): axum::extract::Path<String>,
    body: Option<Json<serde_json::Value>>,
) -> Result<axum::response::Response, (StatusCode, Json<ErrorBody>)> {
    let arguments = body.map_or_else(|| serde_json::json!({}), |Json(value)| value);
    let command: LovmCommand = serde_json::from_value(serde_json::json!({ command: arguments }))
        .map_err(|error| err(format!("Not a LOVM request: {error}")))?;
    let (ctx, uploads) = state.workspace_snapshot();
    // Confined, and then named as the caller names it: analyses and the record
    // kept with the document go by that name, not by what a symlink resolves to.
    let draft = |path: &str| confine_to_uploads(path, &uploads).map(|_| PathBuf::from(path));
    let text = |error: anyhow::Error| format!("{error:#}");
    match command {
        LovmCommand::Status {} => reply(ctx.lovm_status().await),
        LovmCommand::Open { path, text } => reply(ctx.lovm_open(draft(&path)?, text).await),
        LovmCommand::Edit {
            path,
            text,
            cursor,
            revision,
        } => done(ctx.lovm_edit(draft(&path)?, text, cursor, revision)),
        LovmCommand::Close { path } => {
            ctx.lovm_close(&draft(&path)?);
            done(Ok(()))
        }
        LovmCommand::RunIdle { path } => done(ctx.lovm_run_idle(draft(&path)?)),
        LovmCommand::Lens { path, lens } => reply(ctx.lovm_lens(draft(&path)?, lens).await),
        LovmCommand::StateAt { path, offset } => {
            reply(ctx.lovm_state_at(draft(&path)?, offset).await)
        }
        LovmCommand::SetBrief { path, brief } => done(ctx.lovm_set_brief(draft(&path)?, brief)),
        LovmCommand::Dismiss {
            path,
            sentence,
            badge,
            decision,
            reason,
        } => done(
            ctx.lovm_dismiss(draft(&path)?, sentence, badge, decision, Some(reason))
                .await,
        ),
        LovmCommand::Restore {
            path,
            sentence,
            badge,
            decision,
        } => done(
            ctx.lovm_dismiss(draft(&path)?, sentence, badge, decision, None)
                .await,
        ),
        LovmCommand::SaveDraft { path, name } => {
            reply(ctx.lovm_save_draft(draft(&path)?, name).await)
        }
        LovmCommand::DeleteDraft { path, draft_id } => {
            done(ctx.lovm_delete_draft(&draft(&path)?, &draft_id))
        }
        LovmCommand::CompareDraft { path, draft_id } => {
            reply(ctx.lovm_compare_draft(draft(&path)?, draft_id).await)
        }
        LovmCommand::Explain {
            request_id,
            path,
            event_id,
        } => done(ctx.lovm_explain(request_id, draft(&path)?, event_id).await),
        LovmCommand::Remark {
            request_id,
            path,
            sentence,
        } => done(ctx.lovm_remark(request_id, draft(&path)?, sentence).await),
        LovmCommand::Retry {
            request_id,
            path,
            sentence,
        } => done(ctx.lovm_retry(request_id, draft(&path)?, sentence).await),
        LovmCommand::Decisions {} => reply(Ok(ctx.lovm_decisions().await)),
        LovmCommand::CheckDecision { decision } => {
            done(wilkes_api::context::AppContext::lovm_check_decision(&decision))
        }
        LovmCommand::TryDecision { path, decision } => {
            reply(ctx.lovm_try_decision(draft(&path)?, decision).await)
        }
        LovmCommand::CancelTry {} => {
            ctx.lovm_cancel_try();
            done(Ok(()))
        }
        LovmCommand::Signals {} => reply(ctx.lovm_signals().await.map_err(text)),
        LovmCommand::Validate {} => done(ctx.lovm_validate().await),
        LovmCommand::CancelValidation {} => {
            ctx.lovm_cancel_validation();
            done(Ok(()))
        }
        LovmCommand::Dictionaries {} => reply(ctx.lovm_dictionaries().await.map_err(text)),
        LovmCommand::InstallDictionary { id } => done(ctx.lovm_install_dictionary(&id).await),
    }
}

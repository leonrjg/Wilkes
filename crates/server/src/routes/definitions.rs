use wilkes_api::context::{Defined, ListedDefinitions, TermPlace};

use crate::*;

/// The reference works terms can be looked up in, and which are held. They are
/// the installation's, as the catalogues are.
pub(crate) async fn definitions_handler(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<ListedDefinitions>>, (StatusCode, Json<ErrorBody>)> {
    state
        .context()
        .definitions_status()
        .await
        .map(Json)
        .map_err(|error| server_err(format!("{error:#}")))
}

/// Starts a download, which goes on after this has answered: its progress
/// arrives as `definitions-progress` and its end as `definitions-done`.
pub(crate) async fn definitions_fetch_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(source): axum::extract::Path<String>,
) -> Result<StatusCode, (StatusCode, Json<ErrorBody>)> {
    state.context().definitions_fetch(source).map_err(err)?;
    Ok(StatusCode::ACCEPTED)
}

pub(crate) async fn definitions_cancel_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(source): axum::extract::Path<String>,
) -> StatusCode {
    state.context().definitions_cancel_fetch(&source);
    StatusCode::NO_CONTENT
}

pub(crate) async fn definitions_remove_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(source): axum::extract::Path<String>,
) -> Result<StatusCode, (StatusCode, Json<ErrorBody>)> {
    state
        .context()
        .definitions_remove(source)
        .await
        .map_err(err)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DefineBody {
    pub(crate) term: String,
    pub(crate) place: TermPlace,
}

/// What a term can mean, and which of that it means where it was met.
pub(crate) async fn define_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<DefineBody>,
) -> Result<Json<Defined>, (StatusCode, Json<ErrorBody>)> {
    let (ctx, uploads) = state.workspace_snapshot();
    let DefineBody { term, mut place } = body;
    let confined = confine_to_uploads(&place.path().to_string_lossy(), &uploads)?;
    // An open draft goes by the name the caller gave it, as in `lovm_handler`.
    if matches!(place, TermPlace::Document { .. }) {
        place.set_path(confined);
    }
    ctx.define(term, place).await.map(Json).map_err(server_err)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SensesBody {
    pub(crate) term: String,
}

/// What a term can mean, wherever it was met.
pub(crate) async fn senses_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SensesBody>,
) -> Result<Json<Defined>, (StatusCode, Json<ErrorBody>)> {
    state
        .context()
        .definitions_of(body.term)
        .await
        .map(Json)
        .map_err(server_err)
}

pub(crate) async fn define_cancel_handler(State(state): State<Arc<AppState>>) -> StatusCode {
    state.workspace_snapshot().0.define_cancel();
    StatusCode::NO_CONTENT
}

//! The integration maker: a browser pane of its own (`PaneKind::Maker`) where
//! the user opens a site's listing and picks, by clicking, which element of
//! each entry is its title, its link, its picture and so on. What is picked
//! becomes a manifest read through the app's browser (`transport =
//! "browser"`), which the page writes and the integrations editor checks and
//! saves like any other: nothing here stores an integration.
//!
//! The picker is a fixed script (`picker.js`) run in the pane's page; the
//! page's answer to a pick is collected by asking it again, since a page in a
//! pane cannot call the app. Every value given to the page is passed as data,
//! as JSON, never as script.

use serde::{Deserialize, Serialize};
use tauri::Window;

use crate::browser_pane::{pane, PaneKind};

const PICKER: &str = include_str!("integration_maker/picker.js");

/// The picker defined in the page, then `call`, an expression that evaluates
/// to a string.
fn with_picker(call: &str) -> String {
    format!("{PICKER}\n{call}")
}

fn json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).expect("a plain value serializes")
}

async fn evaluate(window: &Window, call: &str) -> Result<String, String> {
    let webview = pane(window, PaneKind::Maker)?;
    crate::browser_script::evaluate(&webview, &with_picker(call)).await
}

/// Start picking `role` in the maker's page: the next click there picks
/// rather than acts. `items`, once the entries are known, is their selector,
/// which a field is picked inside.
#[tauri::command]
pub async fn integration_maker_pick(
    window: Window,
    role: String,
    label: String,
    items: Option<String>,
) -> Result<(), String> {
    evaluate(
        &window,
        &format!(
            "window.__wilkesMaker.start({}, {}, {}); \"started\"",
            json(&role),
            json(&label),
            json(&items)
        ),
    )
    .await
    .map(|_| ())
}

/// Where a pick stands, as the page says it.
#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PickState {
    /// Nothing is being picked: none was started on this page, or the page
    /// the pick started on is gone.
    Idle,
    Waiting {
        role: String,
    },
    Cancelled {
        role: String,
    },
    Failed {
        role: String,
        error: String,
    },
    Picked {
        role: String,
        #[serde(flatten)]
        picked: Picked,
    },
}

/// What a click picked.
#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Picked {
    /// The entries' selector over the whole page.
    #[serde(default)]
    pub items: Option<String>,
    /// The field's selector inside one entry; `:scope` is the entry itself.
    #[serde(default)]
    pub path: Option<String>,
    /// The attribute the field's value is in, for a link or a picture.
    #[serde(default)]
    pub attribute: Option<String>,
    /// How many entries the page holds.
    #[serde(default)]
    pub count: Option<usize>,
    /// In how many of them the field is found.
    #[serde(default)]
    pub found: Option<usize>,
    /// The next page's address, for the link to it.
    #[serde(default)]
    pub href: Option<String>,
    /// What was picked holds, as the integration would read it.
    #[serde(default)]
    pub sample: Option<String>,
    /// The address of the page it was picked on, as the page has it now: a
    /// tab a page switched to by script has an address the pane never
    /// loaded.
    #[serde(default)]
    pub page: Option<String>,
}

/// How the pick started last stands. One that ended is answered once.
#[tauri::command]
pub async fn integration_maker_take_pick(window: Window) -> Result<PickState, String> {
    let answer = evaluate(&window, "JSON.stringify(window.__wilkesMaker.take())").await?;
    serde_json::from_str(&answer).map_err(|e| format!("The picker's answer could not be read: {e}"))
}

#[tauri::command]
pub async fn integration_maker_cancel_pick(window: Window) -> Result<(), String> {
    evaluate(&window, "window.__wilkesMaker.cancel(); \"cancelled\"")
        .await
        .map(|_| ())
}

/// One field as the preview reads it.
#[derive(Debug, Serialize, Deserialize)]
pub struct PreviewField {
    pub name: String,
    pub path: String,
    pub attribute: Option<String>,
}

/// What the page holds by the selectors picked so far.
#[derive(Debug, Serialize, Deserialize)]
pub struct Preview {
    pub records: usize,
    pub fields: std::collections::BTreeMap<String, PreviewFound>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PreviewFound {
    pub found: usize,
    pub sample: Option<String>,
}

/// Outline every entry `items` selects and each field found in it, and say
/// what they hold.
#[tauri::command]
pub async fn integration_maker_preview(
    window: Window,
    items: Option<String>,
    fields: Vec<PreviewField>,
) -> Result<Preview, String> {
    let answer = evaluate(
        &window,
        &format!(
            "JSON.stringify(window.__wilkesMaker.preview({}, {}))",
            json(&items),
            json(&fields)
        ),
    )
    .await?;
    serde_json::from_str(&answer).map_err(|e| format!("The preview could not be read: {e}"))
}

#[tauri::command]
pub async fn integration_maker_clear_preview(window: Window) -> Result<(), String> {
    evaluate(&window, "window.__wilkesMaker.clearPreview(); \"cleared\"")
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_reach_the_page_as_data() {
        let call = format!(
            "window.__wilkesMaker.start({}, {}, {})",
            json(&"title"),
            json(&r#"Title"); alert(1); (""#),
            json(&None::<String>)
        );
        assert!(call.contains(r#""Title\"); alert(1); (\"""#));
        assert!(call.ends_with("null)"));
        assert!(with_picker("1").starts_with("// The integration maker's picker"));
    }

    #[test]
    fn the_pages_answers_are_read() {
        let picked: PickState = serde_json::from_str(
            r#"{"status":"picked","role":"title","items":"ul > li","path":"h3 > a","attribute":null,"count":20,"found":20,"sample":"A title","page":"https://site.test/list"}"#,
        )
        .unwrap();
        assert_eq!(
            picked,
            PickState::Picked {
                role: "title".into(),
                picked: Picked {
                    items: Some("ul > li".into()),
                    path: Some("h3 > a".into()),
                    count: Some(20),
                    found: Some(20),
                    sample: Some("A title".into()),
                    page: Some("https://site.test/list".into()),
                    ..Picked::default()
                }
            }
        );
        let idle: PickState = serde_json::from_str(r#"{"status":"idle"}"#).unwrap();
        assert_eq!(idle, PickState::Idle);
        let failed: PickState =
            serde_json::from_str(r#"{"status":"failed","role":"link","error":"no"}"#).unwrap();
        assert!(matches!(failed, PickState::Failed { .. }));
    }
}

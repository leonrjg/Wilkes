use std::path::Path;
use wilkes_core::types::Settings;

use crate::workspace::{read_manifest, update_manifest};

pub async fn get_settings(path: &Path) -> anyhow::Result<Settings> {
    if !path.exists() {
        return Ok(Settings::default());
    }
    let json = tokio::fs::read_to_string(path).await?;
    let mut settings: Settings = serde_json::from_str(&json)?;
    canonicalize_configured_roots(&mut settings);
    Ok(settings)
}

/// Resolve aliases at the settings boundary so every consumer compares the
/// same spelling of a configured root. Nested roots remain separate: only
/// duplicate aliases within each persisted list are removed.
fn canonicalize_configured_roots(settings: &mut Settings) {
    if let Some(root) = settings.last_directory.as_mut() {
        if let Ok(canonical) = std::fs::canonicalize(&*root) {
            *root = canonical;
        }
    }
    canonicalize_root_list(&mut settings.favorites);
    canonicalize_root_list(&mut settings.recent_dirs);
}

fn canonicalize_root_list(roots: &mut Vec<std::path::PathBuf>) {
    let mut canonical = Vec::with_capacity(roots.len());
    for root in roots.drain(..) {
        let resolved = std::fs::canonicalize(&root).unwrap_or(root);
        if !canonical.contains(&resolved) {
            canonical.push(resolved);
        }
    }
    *roots = canonical;
}

/// Held across every read-modify-write of a settings file.
///
/// The global settings file is the installation's, and every open workspace's
/// context writes it: each window, and each context the HTTP API or an MCP
/// tool opens. A lock owned by one context serializes only that context's
/// writes, so two contexts saving at once each read the file, each merged
/// their own patch, and the second write dropped the first one's change.
/// One process has an installation open at a time (see
/// [`crate::installation`]), so a lock for the process is a lock for the
/// installation.
static SETTINGS_WRITE: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Replaces `path` whole, so a reader in another window never sees half a
/// file. The temporary name is safe to reuse because [`SETTINGS_WRITE`] is
/// held by every writer.
async fn write_settings_file(path: &Path, contents: String) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let tmp = path.with_extension("json.tmp");
    tokio::fs::write(&tmp, contents).await?;
    tokio::fs::rename(&tmp, path).await?;
    Ok(())
}

pub async fn update_settings(path: &Path, patch: serde_json::Value) -> anyhow::Result<Settings> {
    let _write = SETTINGS_WRITE.lock().await;
    update_settings_locked(path, patch).await
}

async fn update_settings_locked(path: &Path, patch: serde_json::Value) -> anyhow::Result<Settings> {
    let mut current = get_settings(path).await?;

    // Merge patch fields into current settings via round-trip through JSON.
    let mut current_json = serde_json::to_value(&current)?;
    if let (Some(obj), Some(patch_obj)) = (current_json.as_object_mut(), patch.as_object()) {
        for (k, v) in patch_obj {
            obj.insert(k.clone(), v.clone());
        }
    }
    current = serde_json::from_value(current_json)?;
    validate_custom_integrations(&current)?;

    write_settings_file(path, serde_json::to_string_pretty(&current)?).await?;

    Ok(current)
}

/// Refuse to persist a custom integration that cannot be loaded back.
///
/// Here rather than in the command that edits one, because `update_settings`
/// is the only way anything reaches the settings file: a check anywhere else
/// would be a check one caller could go around, and the registry would then be
/// dropping providers at load time for a mistake nobody was told about.
fn validate_custom_integrations(settings: &Settings) -> anyhow::Result<()> {
    let mut seen: Vec<&str> = Vec::new();
    for config in &settings.integrations.custom {
        wilkes_core::integrations::custom::CustomSource::from_config(
            config,
            &settings.integrations,
        )
        .map_err(|error| {
            anyhow::anyhow!(
                "custom integration '{}' cannot be saved: {error}",
                config.id
            )
        })?;
        anyhow::ensure!(
            !seen.contains(&config.id.as_str()),
            "two custom integrations share the id '{}'",
            config.id
        );
        seen.push(&config.id);
    }
    Ok(())
}

/// Read global preferences and overlay the roots owned by one workspace.
/// When both paths are identical this preserves the original single-file
/// behavior used by focused AppContext tests.
pub async fn get_scoped_settings(
    global_path: &Path,
    workspace_path: &Path,
) -> anyhow::Result<Settings> {
    let mut settings = get_settings(global_path).await?;
    if global_path == workspace_path {
        return Ok(settings);
    }
    let manifest = read_manifest(workspace_path)?;
    settings.favorites = manifest.favorites;
    settings.recent_dirs = manifest.recent_roots;
    settings.last_directory = manifest.active_root;
    if let Some(semantic) = manifest.semantic {
        settings.semantic = semantic;
    }
    canonicalize_configured_roots(&mut settings);
    Ok(settings)
}

/// Persist root fields only in the active workspace manifest and every other
/// setting only in the global settings file. There is no shadow copy of roots.
pub async fn update_scoped_settings(
    global_path: &Path,
    workspace_path: &Path,
    patch: serde_json::Value,
) -> anyhow::Result<Settings> {
    let _write = SETTINGS_WRITE.lock().await;
    if global_path == workspace_path {
        return update_settings_locked(global_path, patch).await;
    }

    let manifest = read_manifest(workspace_path)?;
    if manifest.is_application_managed() {
        let changes_managed_configuration = patch.as_object().is_some_and(|object| {
            [
                "favorites",
                "bookmarked_dirs",
                "recent_dirs",
                "last_directory",
                "semantic",
            ]
            .iter()
            .any(|key| object.contains_key(*key))
        });
        anyhow::ensure!(
            !changes_managed_configuration,
            "MANAGED_WORKSPACE_PROTECTED: roots and semantic configuration are immutable"
        );
    }

    // Validate and normalize workspace-owned values before writing either
    // file, so a malformed mixed patch cannot partially update global prefs.
    let object = patch.as_object();
    let mut favorites = object
        .and_then(|object| {
            object
                .get("favorites")
                .or_else(|| object.get("bookmarked_dirs"))
        })
        .map(|value| serde_json::from_value::<Vec<std::path::PathBuf>>(value.clone()))
        .transpose()?;
    let mut recent_roots = object
        .and_then(|object| object.get("recent_dirs"))
        .map(|value| serde_json::from_value::<Vec<std::path::PathBuf>>(value.clone()))
        .transpose()?;
    let mut active_root = object
        .and_then(|object| object.get("last_directory"))
        .map(|value| serde_json::from_value::<Option<std::path::PathBuf>>(value.clone()))
        .transpose()?;
    let semantic = object
        .and_then(|object| object.get("semantic"))
        .map(|value| serde_json::from_value(value.clone()))
        .transpose()?;
    if let Some(roots) = favorites.as_mut() {
        canonicalize_root_list(roots);
    }
    if let Some(roots) = recent_roots.as_mut() {
        canonicalize_root_list(roots);
    }
    if let Some(Some(root)) = active_root.as_mut() {
        if let Ok(canonical) = std::fs::canonicalize(&*root) {
            *root = canonical;
        }
    }

    let mut global_patch = patch.clone();
    if let Some(object) = global_patch.as_object_mut() {
        object.remove("favorites");
        object.remove("bookmarked_dirs");
        object.remove("recent_dirs");
        object.remove("last_directory");
        object.remove("semantic");
    }
    if global_patch
        .as_object()
        .is_some_and(|object| !object.is_empty())
    {
        update_settings_locked(global_path, global_patch).await?;
    }
    if global_path.exists() {
        let mut global: serde_json::Value =
            serde_json::from_str(&tokio::fs::read_to_string(global_path).await?)?;
        let mut changed = false;
        if let Some(object) = global.as_object_mut() {
            for key in [
                "favorites",
                "bookmarked_dirs",
                "recent_dirs",
                "last_directory",
                "semantic",
            ] {
                changed |= object.remove(key).is_some();
            }
        }
        if changed {
            write_settings_file(global_path, serde_json::to_string_pretty(&global)?).await?;
        }
    }

    let roots_changed = favorites.is_some() || recent_roots.is_some() || active_root.is_some();
    if roots_changed || semantic.is_some() {
        update_manifest(workspace_path, |manifest| {
            if let Some(value) = favorites {
                manifest.favorites = value;
            }
            if let Some(value) = recent_roots {
                manifest.recent_roots = value;
            }
            if let Some(value) = active_root {
                manifest.active_root = value;
            }
            if roots_changed {
                manifest.record_root_identities();
            }
            if let Some(value) = semantic {
                manifest.semantic = Some(value);
            }
            Ok(())
        })?;
    }

    get_scoped_settings(global_path, workspace_path).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    use wilkes_core::types::{DarkModeReading, FileDisplayField, FileSortDirection, FileSortKey};

    /// Two contexts (two windows, or a window and the HTTP API) saving at
    /// once each change a different setting, and both changes survive.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_saves_from_two_contexts_both_persist() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        for round in 0..20u64 {
            let (a, b) = tokio::join!(
                tokio::spawn({
                    let path = path.clone();
                    async move {
                        super::update_settings(
                            &path,
                            serde_json::json!({ "max_file_size": 1_000 + round }),
                        )
                        .await
                    }
                }),
                tokio::spawn({
                    let path = path.clone();
                    async move {
                        super::update_settings(
                            &path,
                            serde_json::json!({ "context_lines": 10 + round }),
                        )
                        .await
                    }
                }),
            );
            a.unwrap().unwrap();
            b.unwrap().unwrap();
            let saved = super::get_settings(&path).await.unwrap();
            assert_eq!(saved.max_file_size, 1_000 + round);
            assert_eq!(saved.context_lines, 10 + round as usize);
        }
    }

    #[tokio::test]
    async fn download_limit_defaults_migrates_and_persists() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert_eq!(
            super::get_settings(&path).await.unwrap().max_download_bytes,
            1_000_000_000
        );
        let mut legacy = serde_json::to_value(wilkes_core::types::Settings::default()).unwrap();
        legacy.as_object_mut().unwrap().remove("max_download_bytes");
        tokio::fs::write(&path, serde_json::to_vec(&legacy).unwrap())
            .await
            .unwrap();
        assert_eq!(
            super::get_settings(&path).await.unwrap().max_download_bytes,
            1_000_000_000
        );
        super::update_settings(
            &path,
            serde_json::json!({"max_download_bytes": 2_500_000_000u64}),
        )
        .await
        .unwrap();
        assert_eq!(
            super::get_settings(&path).await.unwrap().max_download_bytes,
            2_500_000_000
        );
        for invalid in [
            serde_json::json!(0),
            serde_json::json!(-1),
            serde_json::json!(1.5),
        ] {
            assert!(super::update_settings(
                &path,
                serde_json::json!({"max_download_bytes": invalid})
            )
            .await
            .is_err());
            assert_eq!(
                super::get_settings(&path).await.unwrap().max_download_bytes,
                2_500_000_000
            );
        }
    }

    const VALID_MANIFEST: &str = r#"
manifest_version = 2
id = "crossref"
name = "Crossref"
[http]
base_url = "https://api.crossref.org"
[capabilities.search]
path = "/works?query.bibliographic={query}&rows={limit}"
items = "message.items"
[capabilities.search.fields]
id = "DOI"
title = "title[0]"
"#;

    /// The same service as `VALID_MANIFEST`, written the way manifests were
    /// before version 2.
    const VERSION_ONE_MANIFEST: &str = r#"
manifest_version = 1
id = "crossref"
name = "Crossref"
[http]
base_url = "https://api.crossref.org"
[[http.params]]
location = "header"
name = "User-Agent"
value = "Wilkes"
[capabilities.search]
path = "/works?query.bibliographic={query}&rows={limit}"
items = "message.items[*]"
[capabilities.search.fields]
id = "DOI"
title = "title[0]"
doi = { path = "DOI", coerce = "normalize_doi" }
"#;

    fn custom_patch(id: &str, manifest: &str) -> serde_json::Value {
        serde_json::json!({
            "integrations": {
                "custom": [{"id": id, "enabled": true, "manifest": manifest, "secrets": {}}]
            }
        })
    }

    #[tokio::test]
    async fn a_valid_custom_integration_round_trips_through_the_settings_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let saved = update_settings(&path, custom_patch("crossref", VALID_MANIFEST))
            .await
            .unwrap();
        assert_eq!(saved.integrations.custom.len(), 1);

        let reread = get_settings(&path).await.unwrap();
        assert_eq!(reread.integrations.custom[0].id, "crossref");
        assert!(reread.integrations.custom[0].enabled);
    }

    /// A manifest stored before version 2 is rewritten when the file is read,
    /// and the next save writes only the new form.
    #[tokio::test]
    async fn a_stored_version_one_manifest_is_upgraded_on_read_and_written_back_as_version_two() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let mut stored = serde_json::to_value(Settings::default()).unwrap();
        stored["integrations"] = serde_json::json!({
            "openalex": {"enabled": true, "base_url": "https://api.openalex.org", "email": "me@example.org"},
            "custom": [{"id": "crossref", "enabled": true, "manifest": VERSION_ONE_MANIFEST}]
        });
        tokio::fs::write(&path, serde_json::to_string(&stored).unwrap())
            .await
            .unwrap();

        let read = get_settings(&path).await.unwrap();
        assert!(read.integrations.custom[0]
            .manifest
            .contains("manifest_version = 2"));
        assert!(read.integrations.builtin["openalex"].enabled);
        // OpenAlex retired the `mailto` pool the address was for.
        assert!(read.integrations.builtin["openalex"].secrets.is_empty());
        // Reading changed nothing on disk.
        assert!(tokio::fs::read_to_string(&path)
            .await
            .unwrap()
            .contains("\"openalex\""));

        // Any save writes today's shape and only today's.
        let saved = update_settings(&path, serde_json::json!({"context_lines": 3}))
            .await
            .unwrap();
        assert_eq!(saved.context_lines, 3);
        let written: serde_json::Value =
            serde_json::from_str(&tokio::fs::read_to_string(&path).await.unwrap()).unwrap();
        assert!(written["integrations"].get("openalex").is_none());
        assert!(written["integrations"]["builtin"]["openalex"]["enabled"]
            .as_bool()
            .unwrap());
        assert!(written["integrations"]["custom"][0]["manifest"]
            .as_str()
            .unwrap()
            .contains("manifest_version = 2"));
    }

    /// Nothing invalid may reach the file. The registry drops a manifest it
    /// cannot load, so a save that let one through would produce a provider
    /// that is configured, enabled, and absent.
    #[tokio::test]
    async fn an_invalid_custom_integration_is_refused_and_nothing_is_written() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let broken = VALID_MANIFEST.replace(r#"title = "title[0]""#, r#"titel = "title[0]""#);
        let error = update_settings(&path, custom_patch("crossref", &broken))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("cannot be saved"), "{error}");
        assert!(!path.exists(), "a refused save must not write the file");
    }

    #[tokio::test]
    async fn a_stored_id_that_disagrees_with_the_manifest_is_refused() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let error = update_settings(&path, custom_patch("elsewhere", VALID_MANIFEST))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("does not match"), "{error}");
    }

    /// A provider another one extends cannot be removed from under it: the
    /// save that would leave the second unloadable is the save that is refused.
    #[tokio::test]
    async fn a_provider_that_another_extends_cannot_be_removed() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let derived = r#"
manifest_version = 2
id = "crossref-more"
name = "Crossref, checked"
extends = { provider = "custom:crossref", capabilities = ["search"] }
[capabilities.health]
path = "/works?rows=0"
"#;
        let base = serde_json::json!({"id": "crossref", "enabled": true, "manifest": VALID_MANIFEST, "secrets": {}});
        let extending = serde_json::json!({"id": "crossref-more", "enabled": true, "manifest": derived, "secrets": {}});

        update_settings(
            &path,
            serde_json::json!({"integrations": {"custom": [base, extending.clone()]}}),
        )
        .await
        .unwrap();

        let error = update_settings(
            &path,
            serde_json::json!({"integrations": {"custom": [extending]}}),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("custom integration 'crossref-more' cannot be saved"),
            "{error}"
        );
        assert!(
            error.contains("'custom:crossref', which is not a provider here"),
            "{error}"
        );
        assert_eq!(
            get_settings(&path).await.unwrap().integrations.custom.len(),
            2
        );
    }

    #[tokio::test]
    async fn two_custom_integrations_may_not_share_an_id() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let one = serde_json::json!({"id": "crossref", "enabled": true, "manifest": VALID_MANIFEST, "secrets": {}});

        let error = update_settings(
            &path,
            serde_json::json!({"integrations": {"custom": [one.clone(), one]}}),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("share the id"), "{error}");
    }

    #[tokio::test]
    async fn test_get_settings_default() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let settings = get_settings(&path).await.unwrap();
        assert!(settings.respect_gitignore);
        assert_eq!(settings.context_lines, 2);
        assert_eq!(settings.file_sort_key, FileSortKey::Filename);
        assert_eq!(settings.file_sort_direction, FileSortDirection::Asc);
        assert!(!settings.file_tree_enabled);
        assert_eq!(settings.chat_custom_instructions, "");
        assert!(!settings.external_mcp.enabled);
        assert!(!settings.external_mcp.require_token);
        assert_eq!(
            settings.external_mcp.bind_address,
            std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)
        );
        assert!(settings.external_mcp.port > 0);
    }

    #[tokio::test]
    async fn test_update_settings_accepts_publication_sort_and_display_fields() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let patch = serde_json::json!({
            "file_sort_key": "publication",
            "file_display_fields": ["publication", "size"],
            "file_tree_enabled": true
        });

        let updated = update_settings(&path, patch).await.unwrap();
        assert_eq!(updated.file_sort_key, FileSortKey::Publication);
        assert_eq!(
            updated.file_display_fields,
            vec![FileDisplayField::Publication, FileDisplayField::Size]
        );
        assert!(updated.file_tree_enabled);

        let loaded = get_settings(&path).await.unwrap();
        assert_eq!(loaded.file_sort_key, FileSortKey::Publication);
        assert_eq!(
            loaded.file_display_fields,
            vec![FileDisplayField::Publication, FileDisplayField::Size]
        );
        assert!(loaded.file_tree_enabled);
    }

    #[tokio::test]
    async fn dark_mode_inversion_preserves_default_and_persists_bounds() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert_eq!(get_settings(&path).await.unwrap().dark_mode_inversion, 90);

        for percent in [0, 65, 90, 100] {
            update_settings(&path, serde_json::json!({ "dark_mode_inversion": percent }))
                .await
                .unwrap();
            assert_eq!(
                get_settings(&path).await.unwrap().dark_mode_inversion,
                percent
            );
        }
        for invalid in [
            serde_json::json!(-1),
            serde_json::json!(101),
            serde_json::json!(0.5),
        ] {
            assert!(
                update_settings(&path, serde_json::json!({ "dark_mode_inversion": invalid }))
                    .await
                    .is_err()
            );
            assert_eq!(get_settings(&path).await.unwrap().dark_mode_inversion, 100);
        }

        let mut legacy = serde_json::to_value(Settings::default()).unwrap();
        legacy
            .as_object_mut()
            .unwrap()
            .remove("dark_mode_inversion");
        tokio::fs::write(&path, serde_json::to_vec(&legacy).unwrap())
            .await
            .unwrap();
        assert_eq!(get_settings(&path).await.unwrap().dark_mode_inversion, 90);
    }

    #[tokio::test]
    async fn dark_mode_dimming_is_an_alternative_to_inversion_with_its_own_bounds() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let loaded = get_settings(&path).await.unwrap();
        assert_eq!(loaded.dark_mode_reading, DarkModeReading::Invert);
        assert_eq!(loaded.dark_mode_dimming, 50);

        update_settings(
            &path,
            serde_json::json!({ "dark_mode_reading": "Dim", "dark_mode_dimming": 35 }),
        )
        .await
        .unwrap();
        let loaded = get_settings(&path).await.unwrap();
        assert_eq!(loaded.dark_mode_reading, DarkModeReading::Dim);
        assert_eq!(loaded.dark_mode_dimming, 35);
        // Each mode keeps its own strength.
        assert_eq!(loaded.dark_mode_inversion, 90);

        for invalid in [
            serde_json::json!({ "dark_mode_dimming": 101 }),
            serde_json::json!({ "dark_mode_dimming": -1 }),
            serde_json::json!({ "dark_mode_reading": "Sepia" }),
        ] {
            assert!(update_settings(&path, invalid).await.is_err());
            let loaded = get_settings(&path).await.unwrap();
            assert_eq!(loaded.dark_mode_reading, DarkModeReading::Dim);
            assert_eq!(loaded.dark_mode_dimming, 35);
        }

        let mut legacy = serde_json::to_value(Settings::default()).unwrap();
        let object = legacy.as_object_mut().unwrap();
        object.remove("dark_mode_reading");
        object.remove("dark_mode_dimming");
        tokio::fs::write(&path, serde_json::to_vec(&legacy).unwrap())
            .await
            .unwrap();
        let loaded = get_settings(&path).await.unwrap();
        assert_eq!(loaded.dark_mode_reading, DarkModeReading::Invert);
        assert_eq!(loaded.dark_mode_dimming, 50);
    }

    #[tokio::test]
    async fn test_update_settings() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let patch = serde_json::json!({
            "context_lines": 5,
            "respect_gitignore": false,
            "file_sort_key": "modified",
            "file_sort_direction": "desc"
        });

        let updated = update_settings(&path, patch).await.unwrap();
        assert_eq!(updated.context_lines, 5);
        assert!(!updated.respect_gitignore);
        assert_eq!(updated.file_sort_key, FileSortKey::Modified);
        assert_eq!(updated.file_sort_direction, FileSortDirection::Desc);

        // Verify it was persisted
        let loaded = get_settings(&path).await.unwrap();
        assert_eq!(loaded.context_lines, 5);
        assert!(!loaded.respect_gitignore);
        assert_eq!(loaded.file_sort_key, FileSortKey::Modified);
        assert_eq!(loaded.file_sort_direction, FileSortDirection::Desc);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn get_settings_canonicalizes_root_aliases_without_collapsing_nested_roots() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let parent = dir.path().join("parent");
        let child = parent.join("child");
        let alias = dir.path().join("alias");
        std::fs::create_dir_all(&child).unwrap();
        symlink(&parent, &alias).unwrap();

        let path = dir.path().join("settings.json");
        let settings = Settings {
            last_directory: Some(parent.clone()),
            favorites: vec![alias.join("child"), child.clone()],
            ..Default::default()
        };
        tokio::fs::write(&path, serde_json::to_string(&settings).unwrap())
            .await
            .unwrap();

        let loaded = get_settings(&path).await.unwrap();

        assert_eq!(loaded.last_directory, Some(parent.canonicalize().unwrap()));
        assert_eq!(loaded.favorites, vec![child.canonicalize().unwrap()]);
    }

    #[tokio::test]
    async fn test_update_semantic_settings() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let patch = serde_json::json!({
            "semantic": {
                "enabled": true,
                "chunk_size": 1000
            }
        });

        let updated = update_settings(&path, patch).await.unwrap();
        assert!(updated.semantic.enabled);
        assert_eq!(updated.semantic.chunk_size, 1000);
    }

    #[tokio::test]
    async fn test_update_chat_custom_instructions_persists() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let instructions = "Use concise answers and cite document pages.";

        let updated = update_settings(
            &path,
            serde_json::json!({ "chat_custom_instructions": instructions }),
        )
        .await
        .unwrap();

        assert_eq!(updated.chat_custom_instructions, instructions);
        assert_eq!(
            get_settings(&path).await.unwrap().chat_custom_instructions,
            instructions
        );
    }

    #[tokio::test]
    async fn scoped_settings_keep_roots_and_semantic_state_out_of_global_preferences() {
        let dir = tempdir().unwrap();
        let global = dir.path().join("settings.json");
        let active = crate::workspace::initialize_workspace_registry(dir.path(), &global).unwrap();
        let manifest = crate::workspace::workspace_manifest_path(dir.path(), &active);
        let root = dir.path().join("library");
        std::fs::create_dir_all(&root).unwrap();
        let mut semantic = serde_json::to_value(Settings::default().semantic).unwrap();
        semantic["chunk_size"] = serde_json::json!(500);

        let updated = update_scoped_settings(
            &global,
            &manifest,
            serde_json::json!({
                "theme": "Dark",
                "favorites": [root.clone()],
                "last_directory": root.clone(),
                "semantic": semantic,
            }),
        )
        .await
        .unwrap();

        assert_eq!(updated.last_directory, Some(root.canonicalize().unwrap()));
        assert_eq!(updated.semantic.chunk_size, 500);
        let global_json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(global).unwrap()).unwrap();
        assert_eq!(global_json["theme"], "Dark");
        assert!(global_json.get("favorites").is_none());
        assert!(global_json.get("last_directory").is_none());
        assert!(global_json.get("semantic").is_none());
    }
}

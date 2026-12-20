//! Which Python environment a Hugging Face model runs in.
//!
//! What a model needs is declared in its `config.json` and only known for sure
//! by trying, so finding out is a probe in a worker. Every role served by the
//! Python worker settles it here.

use std::future::Future;
use std::path::Path;

use super::ipc::UnmetNeeds;
use super::manager::WorkerManager;
use super::{
    base_transformers, record_model_env, recorded_model_env, EnvNeeds, ModelEnv, TransformersSeries,
};
use crate::models::hf_hub::fetch_model_config;

/// What a model's `config.json` says about Transformers.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ModelManifest {
    /// The version it was saved with.
    pub(crate) declared: Option<TransformersSeries>,
    /// It ships its own code, which is written against that version. Without
    /// any, its architecture ships with Transformers, which keeps it working
    /// from one release to the next, so the version says nothing it needs.
    pub(crate) custom_code: bool,
}

pub(crate) fn read_manifest(config: &str) -> Result<ModelManifest, String> {
    #[derive(serde::Deserialize)]
    struct ModelConfig {
        auto_map: Option<serde_json::Value>,
        transformers_version: Option<String>,
    }

    let config: ModelConfig =
        serde_json::from_str(config).map_err(|e| format!("Unreadable config.json: {e}"))?;
    Ok(ModelManifest {
        declared: config
            .transformers_version
            .as_deref()
            .map(TransformersSeries::parse)
            .transpose()?,
        custom_code: config.auto_map.is_some(),
    })
}

/// The environment a manifest calls for, `None` being the base one. Custom code
/// gets the series it was written for, on either side of the base one; whether
/// that series can be had here is for the resolver to say, not this.
pub(crate) fn needs_for(manifest: ModelManifest, base: TransformersSeries) -> Option<EnvNeeds> {
    let series = manifest.declared.filter(|_| manifest.custom_code)?;
    (series != base).then(|| EnvNeeds {
        transformers: Some(series),
        ..EnvNeeds::default()
    })
}

/// `needs` with what a failed load asked for added, or `None` if that adds
/// nothing and the failure stands. Asking for an unknown architecture means a
/// newer Transformers; an older one could not know it either.
pub(crate) fn refined_needs(
    needs: Option<&EnvNeeds>,
    unmet: &UnmetNeeds,
    declared: Option<TransformersSeries>,
    base: TransformersSeries,
) -> Option<EnvNeeds> {
    let mut refined = needs.cloned().unwrap_or_default();
    refined.packages.extend(unmet.packages.iter().cloned());
    if unmet.architecture {
        let current = refined.transformers.unwrap_or(base);
        refined.transformers = declared.filter(|d| *d > current).or(refined.transformers);
    }
    (refined != needs.cloned().unwrap_or_default()).then_some(refined)
}

/// The model's `config.json`, from wherever a load would find it. Waiting on
/// the network is no process a cancel could kill, so the wait watches the seal.
pub(crate) async fn model_config(manager: &WorkerManager, model_id: &str) -> anyhow::Result<Option<String>> {
    let local = Path::new(model_id);
    if local.is_dir() {
        let path = local.join("config.json");
        return match std::fs::read_to_string(&path) {
            Ok(config) => Ok(Some(config)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(anyhow::anyhow!("Reading {} failed: {e}", path.display())),
        };
    }

    let cache = hf_hub::Cache::new(manager.paths().hub_cache());
    if let Some(path) = cache
        .repo(hf_hub::Repo::model(model_id.to_string()))
        .get("config.json")
    {
        return std::fs::read_to_string(&path)
            .map(Some)
            .map_err(|e| anyhow::anyhow!("Reading {} failed: {e}", path.display()));
    }

    let id = model_id.to_string();
    let fetch = tokio::task::spawn_blocking(move || fetch_model_config(&id));
    tokio::select! {
        fetched = fetch => fetched?,
        () = manager.until_sealed() => Err(crate::worker::fault::WorkerFault::gone(
            "the user cancelled while reading the model's config",
        )),
    }
}

/// Find the environment `model_id` runs in by running `probe` there, and record
/// it. A probe that fails for want of something gets one more attempt with it.
/// One: a model that is still missing something after that is told so, rather
/// than an environment being built per guess.
///
/// `packages` are what the engine itself needs beside the model, whatever the
/// model declares.
pub(crate) async fn settle_model_env<T, P, F>(
    manager: &WorkerManager,
    model_id: &str,
    packages: &[&str],
    probe: P,
) -> anyhow::Result<(T, Option<EnvNeeds>)>
where
    P: Fn(Option<EnvNeeds>) -> F,
    F: Future<Output = anyhow::Result<T>>,
{
    let paths = manager.paths();
    let base = base_transformers(paths).map_err(|e| anyhow::anyhow!(e))?;
    let manifest = match model_config(manager, model_id).await? {
        Some(config) => read_manifest(&config)
            .map_err(|e| anyhow::anyhow!("Cannot read what '{model_id}' requires: {e}"))?,
        None => ModelManifest::default(),
    };
    let recorded = recorded_model_env(paths, model_id)
        .map_err(|e| anyhow::anyhow!(e))?
        .filter(|record| record.declared == manifest.declared);
    let mut python_env = match recorded {
        Some(record) => record.needs,
        None => needs_for(manifest, base),
    };
    if !packages.is_empty() {
        python_env
            .get_or_insert_with(EnvNeeds::default)
            .packages
            .extend(packages.iter().map(|p| p.to_string()));
    }

    let found = match probe(python_env.clone()).await {
        Ok(found) => found,
        Err(failure) => {
            let unmet = failure
                .downcast_ref::<UnmetNeeds>()
                .and_then(|unmet| {
                    refined_needs(python_env.as_ref(), unmet, manifest.declared, base)
                })
                .ok_or(failure)?;
            tracing::info!(
                "'{model_id}' needs more than its first environment had: trying {unmet:?}"
            );
            python_env = Some(unmet);
            probe(python_env.clone()).await?
        }
    };

    record_model_env(
        paths,
        model_id,
        ModelEnv {
            declared: manifest.declared,
            needs: python_env.clone(),
        },
    )
    .map_err(|e| anyhow::anyhow!(e))?;
    Ok((found, python_env))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn series(raw: &str) -> TransformersSeries {
        TransformersSeries::parse(raw).unwrap()
    }

    fn on_series(raw: &str) -> Option<EnvNeeds> {
        Some(EnvNeeds {
            transformers: Some(series(raw)),
            ..EnvNeeds::default()
        })
    }

    #[test]
    fn custom_code_gets_the_series_it_declares_on_either_side_of_the_base() {
        let base = series("4.57");
        let custom = |declared: &str| ModelManifest {
            declared: Some(series(declared)),
            custom_code: true,
        };

        assert_eq!(needs_for(custom("4.26.0"), base), on_series("4.26"));
        assert_eq!(needs_for(custom("4.47.0.dev0"), base), on_series("4.47"));
        assert_eq!(needs_for(custom("5.3.0"), base), on_series("5.3"));
        assert_eq!(needs_for(custom("4.57.1"), base), None);
    }

    #[test]
    fn a_model_with_no_custom_code_asks_for_nothing_up_front() {
        let plain = read_manifest(r#"{"transformers_version": "4.30.0"}"#).unwrap();
        assert_eq!(plain.declared, Some(series("4.30")));
        assert_eq!(needs_for(plain, series("5.22")), None);

        let undeclared = read_manifest(r#"{"auto_map": {"AutoModel": "m.M"}}"#).unwrap();
        assert!(undeclared.custom_code);
        assert_eq!(needs_for(undeclared, series("5.22")), None);
    }

    #[test]
    fn a_config_that_cannot_be_read_is_an_error_rather_than_no_requirement() {
        assert!(read_manifest("not json").is_err());
        assert!(read_manifest(r#"{"transformers_version": "recent"}"#).is_err());
    }

    fn unmet(packages: &[&str], architecture: bool) -> UnmetNeeds {
        UnmetNeeds {
            packages: packages.iter().map(|p| p.to_string()).collect(),
            architecture,
            detail: "failed".to_string(),
        }
    }

    #[test]
    fn a_missing_package_is_added_to_whatever_environment_it_was_missing_from() {
        let base = series("5.22");

        let on_base = refined_needs(None, &unmet(&["timm"], false), None, base).unwrap();
        assert_eq!(on_base.transformers, None);
        assert!(on_base.packages.contains("timm"));

        let current = on_series("4.47");
        let refined =
            refined_needs(current.as_ref(), &unmet(&["timm"], false), None, base).unwrap();
        assert_eq!(refined.transformers, Some(series("4.47")));
        assert!(refined.packages.contains("timm"));
    }

    #[test]
    fn an_unknown_architecture_is_answered_by_the_newer_transformers_it_declares() {
        let base = series("4.57");

        let newer = refined_needs(None, &unmet(&[], true), Some(series("5.3")), base);
        assert_eq!(newer.unwrap().transformers, Some(series("5.3")));

        // Nothing newer to offer, so the failure stands.
        assert_eq!(
            refined_needs(None, &unmet(&[], true), Some(series("4.30")), base),
            None
        );
        assert_eq!(refined_needs(None, &unmet(&[], true), None, base), None);
    }
}

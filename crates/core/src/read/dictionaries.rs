//! Feature dictionaries: sparse autoencoders that decompose a reader's hidden
//! states. The catalogue, what is installed, and how well each fits the reader
//! it is used on.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::engines::dispatch::{full_precision, readers_dir};
use super::store::{read_json, write_json};
use super::{
    unexpected, DictionaryFiles, DictionaryLayout, ReadOperation, ReadResult, Reader,
    ReaderIdentity,
};
use crate::models::progress::ProgressTx;
use crate::worker::manager::WorkerPaths;

/// One dictionary Wilkes knows how to read.
pub struct Dictionary {
    pub id: &'static str,
    pub display_name: &'static str,
    /// The reader it was trained on.
    pub reader: &'static str,
    pub repository: &'static str,
    pub license: &'static str,
    pub width: usize,
    /// Features that fire at once.
    pub sparsity: usize,
    /// Every layer the repository has one for. The hook point is the residual
    /// stream after the layer, which is what the worker captures.
    pub layers_covered: usize,
    /// The layers that are downloaded. Each is half a gigabyte, and what a
    /// passage means is settled in the middle of the model: the first layers
    /// hold spelling and the last the next word.
    pub layers: &'static [usize],
    pub layer_bytes: u64,
    pub layout: DictionaryLayout,
}

const QWEN_LICENSE: &str = "Qwen (research use; see the repository)";

pub const DICTIONARIES: &[Dictionary] = &[
    Dictionary {
        id: "qwen3.5-2b-w32k-l0-50",
        display_name: "Qwen-Scope, Qwen3.5 2B, 32K features",
        reader: "Qwen/Qwen3.5-2B-Base",
        repository: "Qwen/SAE-Res-Qwen3.5-2B-Base-W32K-L0_50",
        license: QWEN_LICENSE,
        width: 32_768,
        sparsity: 50,
        layers_covered: 24,
        layers: &[9, 13, 17],
        layer_bytes: 537_012_603,
        layout: DictionaryLayout::QwenTopk,
    },
    Dictionary {
        id: "qwen3-1.7b-w32k-l0-50",
        display_name: "Qwen-Scope, Qwen3 1.7B, 32K features",
        reader: "Qwen/Qwen3-1.7B-Base",
        repository: "Qwen/SAE-Res-Qwen3-1.7B-Base-W32K-L0_50",
        license: QWEN_LICENSE,
        width: 32_768,
        sparsity: 50,
        layers_covered: 28,
        layers: &[11, 15, 20],
        layer_bytes: 537_012_603,
        layout: DictionaryLayout::QwenTopk,
    },
];

pub fn dictionary(id: &str) -> Option<&'static Dictionary> {
    DICTIONARIES.iter().find(|d| d.id == id)
}

impl Dictionary {
    /// Whether it was trained on this model, or on the one this is a quantised
    /// copy of. How well it then describes it is what [`Self::fit`] says.
    pub fn describes(&self, model_id: &str) -> bool {
        full_precision(model_id) == self.reader
    }

    pub fn files(&self) -> DictionaryFiles {
        DictionaryFiles {
            repository: self.repository.to_string(),
            files: self
                .layers
                .iter()
                .map(|layer| (layer.to_string(), self.file(*layer)))
                .collect::<BTreeMap<_, _>>(),
            top_k: self.sparsity,
            layout: self.layout,
        }
    }

    fn file(&self, layer: usize) -> String {
        match self.layout {
            DictionaryLayout::QwenTopk => format!("layer{layer}.sae.pt"),
        }
    }

    pub fn size_bytes(&self) -> u64 {
        self.layer_bytes * self.layers.len() as u64
    }

    pub fn is_installed(&self, paths: &WorkerPaths) -> bool {
        let cache = hf_hub::Cache::new(paths.hub_cache());
        let repo = cache.repo(hf_hub::Repo::model(self.repository.to_string()));
        self.layers
            .iter()
            .all(|layer| repo.get(&self.file(*layer)).is_some())
    }

    /// The share of hidden-state variance reconstructed on `reader`, when it
    /// was measured: the mean over the installed layers.
    pub fn fit(&self, paths: &WorkerPaths, reader: &ReaderIdentity) -> anyhow::Result<Option<f64>> {
        let found: Option<Fit> = read_json(&fit_path(paths, reader, self.id))?;
        Ok(found.and_then(|fit| fit.mean()))
    }

    /// Download the layers, then measure how well they fit `reader`, which may
    /// differ from the one they were trained on.
    pub fn install(
        &self,
        reader: &dyn Reader,
        paths: &WorkerPaths,
        sample: Vec<String>,
        progress: ProgressTx,
        cancel: &CancellationToken,
    ) -> anyhow::Result<f64> {
        let layers = self.layers.to_vec();
        match reader.perform_reporting(
            ReadOperation::DictionaryInstall {
                dictionary: self.files(),
                layers: layers.clone(),
            },
            Some(&progress),
            cancel,
        )? {
            ReadResult::Installed => {}
            other => return Err(unexpected(&other)),
        }
        let explained = match reader.perform(
            ReadOperation::DictionaryFit {
                dictionary: self.files(),
                texts: sample,
                layers,
            },
            cancel,
        )? {
            ReadResult::DictionaryFit { explained } => explained,
            other => return Err(unexpected(&other)),
        };
        let fit = Fit { explained };
        let mean = fit
            .mean()
            .ok_or_else(|| anyhow::anyhow!("The fit of {} measured no layer", self.id))?;
        write_json(&fit_path(paths, &reader.identity(), self.id), &fit)?;
        Ok(mean)
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct Fit {
    explained: Vec<(usize, f64)>,
}

impl Fit {
    fn mean(&self) -> Option<f64> {
        (!self.explained.is_empty()).then(|| {
            self.explained.iter().map(|(_, share)| share).sum::<f64>() / self.explained.len() as f64
        })
    }
}

fn fit_path(paths: &WorkerPaths, reader: &ReaderIdentity, id: &str) -> std::path::PathBuf {
    readers_dir(&paths.data_dir)
        .join(reader.id())
        .join(format!("fit-{id}.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dictionary_serves_quantised_copies_of_its_reader() {
        let chosen = dictionary("qwen3.5-2b-w32k-l0-50").unwrap();
        assert!(chosen.describes("Qwen/Qwen3.5-2B-Base"));
        assert!(chosen.describes("nikimoriOne/Qwen3.5-2B-Base-4bit"));
        assert!(!chosen.describes("Qwen/Qwen3.5-4B-Base"));
        assert!(!chosen.describes("somebody/else"));
    }

    #[test]
    fn every_dictionary_names_a_listed_reader_and_layers_it_covers() {
        for dictionary in DICTIONARIES {
            assert!(dictionary
                .layers
                .iter()
                .all(|l| *l < dictionary.layers_covered));
            let files = dictionary.files();
            assert_eq!(files.files.len(), dictionary.layers.len());
            assert!(files.files.values().all(|f| f.ends_with(".sae.pt")));
        }
        let mut ids: Vec<_> = DICTIONARIES.iter().map(|d| d.id).collect();
        ids.dedup();
        assert_eq!(ids.len(), DICTIONARIES.len());
    }

    #[test]
    fn a_dictionary_is_installed_once_every_layer_is_here() {
        let dir = tempfile::tempdir().unwrap();
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("r"),
            uv_bin: dir.path().join("uv"),
            worker_bin: dir.path().join("w"),
            data_dir: dir.path().to_path_buf(),
        };
        let dictionary = &DICTIONARIES[0];
        let repo = paths.hub_cache().join(format!(
            "models--{}",
            dictionary.repository.replace('/', "--")
        ));
        let snapshot = repo.join("snapshots/abc");
        std::fs::create_dir_all(&snapshot).unwrap();
        std::fs::create_dir_all(repo.join("refs")).unwrap();
        std::fs::write(repo.join("refs/main"), "abc").unwrap();
        for layer in dictionary.layers {
            assert!(!dictionary.is_installed(&paths));
            std::fs::write(snapshot.join(dictionary.file(*layer)), "x").unwrap();
        }
        assert!(dictionary.is_installed(&paths));
    }
}

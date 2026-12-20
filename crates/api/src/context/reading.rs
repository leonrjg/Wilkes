//! The reading role: attaching and detaching the reader, and the second
//! embedder slot voice is measured with.

use super::*;

impl AppContext {
    pub async fn reader_settings(&self) -> ReaderSettings {
        self.get_settings().await.reader
    }

    /// The readiness predicate everything that reads a draft is gated on, as
    /// [`Self::is_generation_ready`] is for generation.
    pub async fn is_reader_ready(&self) -> bool {
        let settings = self.reader_settings().await;
        settings.enabled && settings.model.is_some() && self.reader.lock().is_some()
    }

    pub async fn list_reader_models(&self) -> anyhow::Result<Vec<ReaderCapability>> {
        let engine = self.reader_settings().await.engine;
        let paths = self.read_manager.paths().clone();
        tokio::task::spawn_blocking(move || read_dispatch::list_models(engine, &paths)).await?
    }

    pub async fn fetch_reader_model_size(&self, model_id: &str) -> anyhow::Result<u64> {
        let engine = self.reader_settings().await.engine;
        let model_id = model_id.to_string();
        tokio::task::spawn_blocking(move || read_dispatch::fetch_model_size(engine, &model_id))
            .await?
    }

    /// Download (if needed), measure and attach the configured reader.
    ///
    /// Serialised and epoch-stamped for the reason [`Self::load_generator`]
    /// gives: a slow load for a model the user has since left must not attach.
    pub async fn load_reader(self: &Arc<Self>) -> anyhow::Result<bool> {
        let epoch = self.reader_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        let _serialized = self.reader_load_lock.lock().await;
        if self.reader_epoch.load(Ordering::SeqCst) != epoch {
            info!("reader load superseded before it started");
            return Ok(false);
        }
        let settings = self.reader_settings().await;
        let Some(model) = settings.model.clone().filter(|_| settings.enabled) else {
            *self.reader.lock() = None;
            return Ok(false);
        };
        let (progress_tx, progress_rx) = mpsc::channel::<EmbedProgress>(64);
        let forward = tokio::spawn(Self::forward_reader_progress(
            Arc::clone(&self.events),
            progress_rx,
        ));
        let attached = read_dispatch::attach_reader(
            settings.engine,
            &model,
            self.read_manager.clone(),
            settings.device.clone().unwrap_or_else(|| "auto".to_string()),
            progress_tx,
        )
        .await;
        if let Err(error) = forward.await {
            warn!("reader progress forwarding failed: {error}");
        }
        let reader = match attached {
            Ok(reader) => reader,
            Err(error) => {
                self.emit_reader_error(format!("{error:#}"));
                return Err(error);
            }
        };
        if self.reader_epoch.load(Ordering::SeqCst) != epoch {
            info!("reader '{model}' finished loading but was superseded; discarding it");
            self.emit_reader_done(&model);
            return Ok(false);
        }
        *self.reader.lock() = Some(reader);
        self.emit_reader_done(&model);
        self.lovm_configuration_changed();
        Ok(true)
    }

    pub(super) fn emit_reader_done(&self, what: &str) {
        self.events
            .emit("reader-done", serde_json::json!({ "model": what }));
    }

    pub(super) fn emit_reader_error(&self, message: String) {
        error!("Reader: {message}");
        self.events
            .emit("reader-error", serde_json::json!({ "message": message }));
    }

    pub(super) async fn forward_reader_progress(
        events: Arc<dyn EventEmitter>,
        mut progress: mpsc::Receiver<EmbedProgress>,
    ) {
        while let Some(step) = progress.recv().await {
            match serde_json::to_value(&step) {
                Ok(step) => events.emit("reader-progress", step),
                Err(error) => warn!("reader progress does not serialize: {error}"),
            }
        }
    }

    /// Detach the reader, stop what is using it and reap its process.
    pub fn unload_reader(&self) {
        self.reader_epoch.fetch_add(1, Ordering::SeqCst);
        self.cancel_lovm_work();
        *self.reader.lock() = None;
        self.read_manager.request_shutdown();
    }

    pub(super) fn on_reader_settings_maybe_changed(
        self: &Arc<Self>,
        before: &Settings,
        after: &Settings,
    ) {
        if before.reader != after.reader {
            // Detached with the settings, so that nothing is read with a model
            // the settings no longer name.
            self.unload_reader();
            if after.reader.enabled {
                let ctx = Arc::clone(self);
                tokio::spawn(async move {
                    match ctx.load_reader().await {
                        Ok(true) => info!("reader attached"),
                        Ok(false) => info!("no reader attached: none configured, or superseded"),
                        Err(error) => error!("Could not attach the reader: {error:#}"),
                    }
                });
            }
        }
        if before.lovm.style_embedder != after.lovm.style_embedder {
            *self.style_embedder.lock() = None;
            if after.lovm.style_embedder.is_some() {
                let ctx = Arc::clone(self);
                tokio::spawn(async move {
                    if let Err(error) = ctx.load_style_embedder().await {
                        ctx.emit_reader_error(format!("Style embedder: {error}"));
                    }
                });
            }
        }
        if before.lovm != after.lovm {
            self.lovm_configuration_changed();
        }
    }

    /// Attach the style embedder: a second model in the embedding worker, with
    /// its own identity, that no index ever sees.
    ///
    /// It has to run in the process the main embedder runs in. The embedding
    /// worker holds both at once, but an engine served by another executable
    /// would restart it on every alternation between the two.
    pub async fn load_style_embedder(self: &Arc<Self>) -> Result<(), String> {
        let settings = self.settings().await;
        let Some(selected) = settings.lovm.style_embedder.clone() else {
            *self.style_embedder.lock() = None;
            return Ok(());
        };
        let main = settings.semantic.selected.engine;
        let process = |engine| wilkes_core::worker::ipc::WorkerRole::Embed(engine).process_kind();
        if !settings.remote_embedding.enabled && process(main) != process(selected.engine) {
            return Err(format!(
                "{} runs in another worker than the main embedder ({}), and the two would take \
                 turns restarting it. Choose a style model on the same kind of engine.",
                selected.engine.as_str(),
                main.as_str()
            ));
        }
        let location = EmbeddingLocation::local_from_settings(&settings, selected.engine);
        let installer =
            self.embedder_installer(&location, selected.engine, selected.model.clone())?;
        let (progress_tx, progress_rx) = mpsc::channel::<EmbedProgress>(64);
        let forward = tokio::spawn(Self::forward_reader_progress(
            Arc::clone(&self.events),
            progress_rx,
        ));
        let installed = installer.install(&self.model_dir, progress_tx).await;
        if let Err(error) = forward.await {
            warn!("style embedder progress forwarding failed: {error}");
        }
        installed.map_err(|error| format!("{error:#}"))?;
        let model_dir = self.model_dir.clone();
        let embedder = tokio::task::spawn_blocking(move || installer.build(&model_dir))
            .await
            .map_err(|error| format!("Building the style embedder panicked: {error}"))?
            .map_err(|error| format!("{error:#}"))?;
        *self.style_embedder.lock() = Some(embedder);
        self.emit_reader_done(selected.model.model_id());
        self.lovm_configuration_changed();
        Ok(())
    }
}

//! Text generation: the generator, completions, steering, and document and
//! search summaries.

use super::*;

/// Outcome of `load_generator`. The three cases are distinct at every call
/// site: "no model attached" for want of configuration is the normal resting
/// state, while "superseded" means a newer load is already doing the work and
/// this one deliberately left the generator alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GeneratorLoad {
    Attached,
    NotConfigured,
    Superseded,
}

impl GeneratorLoad {
    pub fn attached(self) -> bool {
        self == GeneratorLoad::Attached
    }
}

/// The model named by a host-side generation request, as attached.
pub(super) struct ModelGenerator {
    pub(super) address: GeneratorAddress,
    /// This machine's device and Ollama server when it was attached.
    pub(super) machine: (String, String),
    pub(super) generator: Arc<dyn Generator>,
}

pub(super) struct CompletionOperation {
    pub(super) cancel: Arc<AtomicBool>,
}

impl AppContext {
    pub async fn generation_settings(&self) -> GenerationSettings {
        self.get_settings().await.generation
    }
    /// The single readiness predicate every LLM-dependent affordance is gated
    /// on. Not `settings.enabled` scattered across call sites — that is how a
    /// feature ends up half-gated, with a spinner spinning forever because the
    /// model was never installed.
    pub async fn is_generation_ready(&self) -> bool {
        let settings = self.generation_settings().await;
        settings.enabled && settings.model.is_some() && self.generator.lock().is_some()
    }
    /// Start the authoritative grounded-completion pipeline. Results are
    /// emitted on `completion://{id}` so callers can subscribe before starting
    /// and discard stale ids without a global event race.
    pub async fn request_completion(
        self: Arc<Self>,
        completion_id: String,
        request: CompletionRequest,
    ) -> Result<(), String> {
        if !self.is_generation_ready().await {
            return Err("Generation is not available".to_string());
        }
        // The index and the embedding model are named apart. Switching semantic
        // search off releases the model and leaves the index open, and saying
        // then that the index is not available sends the writer looking for a
        // fault in an index that has none.
        if !self.is_index_loaded() {
            return Err("No semantic index found. Build the index first.".to_string());
        }
        let settings = self.get_settings().await;
        let embedder = self.loaded_embedder(if settings.search_prefer_semantic {
            "The embedding model is not loaded"
        } else {
            "Completions need the embedding model, which is not loaded while semantic search is \
             switched off"
        })?;
        let index = self.index.lock().clone();
        let generator = self
            .generator
            .lock()
            .clone()
            .ok_or_else(|| "Generation model is not available".to_string())?;
        let (roots, _) = library_roots(&settings);

        let cancel = Arc::new(AtomicBool::new(false));
        if let Some(previous) = self.completion_operations.lock().insert(
            completion_id.clone(),
            CompletionOperation {
                cancel: Arc::clone(&cancel),
            },
        ) {
            previous.cancel.store(true, Ordering::Relaxed);
        }
        let ctx = Arc::clone(&self);
        tokio::task::spawn_blocking(move || {
            let dependencies = CompletionDependencies {
                embedder,
                index,
                generator,
                library_roots: roots,
            };
            let event_name = format!("completion://{completion_id}");
            let result = {
                let mut session = ctx.completion_session.lock();
                run_completion(
                    &completion_id,
                    &request,
                    &dependencies,
                    &mut session,
                    cancel.as_ref(),
                    &mut |event: CompletionEvent| {
                        ctx.events
                            .emit(&event_name, serde_json::to_value(event).unwrap_or_default());
                    },
                )
            };
            if let Err(error) = result {
                if !cancel.load(Ordering::Relaxed) {
                    error!(completion_id, "Grounded completion failed: {error:#}");
                    ctx.events.emit(
                        &event_name,
                        serde_json::to_value(CompletionEvent::Error {
                            message: format!("{error:#}"),
                        })
                        .unwrap_or_default(),
                    );
                }
            }
            let mut operations = ctx.completion_operations.lock();
            if operations
                .get(&completion_id)
                .is_some_and(|operation| Arc::ptr_eq(&operation.cancel, &cancel))
            {
                operations.remove(&completion_id);
            }
        });
        Ok(())
    }
    pub fn cancel_completion(&self, completion_id: &str) {
        if let Some(operation) = self.completion_operations.lock().remove(completion_id) {
            operation.cancel.store(true, Ordering::Relaxed);
        }
    }
    pub(super) fn cancel_all_completions(&self) {
        for (_, operation) in self.completion_operations.lock().drain() {
            operation.cancel.store(true, Ordering::Relaxed);
        }
    }
    pub async fn completion_feedback(
        self: &Arc<Self>,
        completion_id: &str,
        feedback: CompletionFeedback,
    ) -> Result<(), String> {
        let embedder = self.loaded_embedder("Embedding model is not available")?;
        let ctx = Arc::clone(self);
        let completion_id = completion_id.to_string();
        let plan = tokio::task::spawn_blocking(move || {
            ctx.completion_session
                .lock()
                .prepare_feedback(&completion_id, feedback)
        })
        .await
        .map_err(|error| format!("Feedback preparation task failed: {error}"))?
        .map_err(|error| error.to_string())?;
        let (plan, vectors) = tokio::task::spawn_blocking(move || {
            let vectors = plan.embed(embedder.as_ref())?;
            anyhow::Ok((plan, vectors))
        })
        .await
        .map_err(|error| format!("Feedback embedding task failed: {error}"))?
        .map_err(|error| error.to_string())?;
        let ctx = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            ctx.completion_session.lock().apply_feedback(plan, vectors)
        })
        .await
        .map_err(|error| format!("Feedback application task failed: {error}"))?
        .map_err(|error| error.to_string())
    }
    pub fn get_session_steering(&self) -> SessionSteering {
        self.completion_session.lock().steering()
    }
    pub fn reset_session_steering(&self) {
        self.completion_session.lock().reset();
    }
    /// Persist an editor buffer. The target must already be a non-PDF document
    /// inside the configured library; saving never becomes a path-creation or
    /// arbitrary-filesystem API.
    pub async fn save_document(&self, path: PathBuf, text: String) -> Result<(), String> {
        self.ensure_writable().map_err(|error| error.to_string())?;
        let settings = self.get_settings().await;
        let (roots, _) = library_roots(&settings);
        let path = std::fs::canonicalize(&path)
            .map_err(|error| format!("Cannot save {}: {error}", path.display()))?;
        Self::ensure_path_in_library(&path, &roots, "Editor document")?;
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default();
        if extension.eq_ignore_ascii_case("pdf") {
            return Err("PDF documents are not editable".to_string());
        }
        if !settings.supported_extensions.iter().any(|supported| {
            supported
                .trim_start_matches('.')
                .eq_ignore_ascii_case(extension)
        }) {
            return Err("Document type is not editable".to_string());
        }
        tokio::fs::write(&path, text)
            .await
            .map_err(|error| format!("Failed to save {}: {error}", path.display()))
    }
    /// Where this installation generates, as its settings say.
    fn generation_location(&self, settings: &Settings) -> anyhow::Result<GenerationLocation> {
        if !settings.remote_generation.enabled {
            return Ok(self.local_generation_location(settings));
        }
        let host = self
            .remote_host(RemoteTask::Generation, &settings.remote_generation)
            .map_err(anyhow::Error::msg)?;
        Ok(GenerationLocation::Remote {
            host: Arc::new(host),
            seal: Arc::clone(&self.remote_generation_seal),
        })
    }
    /// This machine, whatever the settings say about a remote host: what
    /// serves a request another instance sent here.
    fn local_generation_location(&self, settings: &Settings) -> GenerationLocation {
        GenerationLocation::Local {
            manager: Box::new(self.generate_manager.clone()),
            device: Self::generation_device(&settings.generation),
            ollama_url: settings.generation.ollama_url.clone(),
        }
    }
    /// The models to choose from, from wherever this installation generates.
    pub async fn list_generation_models(&self) -> anyhow::Result<Vec<GeneratorDescriptor>> {
        let settings = self.settings().await;
        let location = self.generation_location(&settings)?;
        generate_dispatch::list_models(&location, settings.generation.engine, &self.model_dir).await
    }
    /// What `engine` can generate with on this machine, whatever this
    /// instance's own generation location: the answer a host gives another
    /// instance.
    pub async fn local_generator_capabilities(
        &self,
        engine: GenerationEngine,
    ) -> anyhow::Result<Vec<GeneratorDescriptor>> {
        let location = self.local_generation_location(&self.settings().await);
        generate_dispatch::list_models(&location, engine, &self.model_dir).await
    }
    /// Attach the model `address` names on this machine, for another instance
    /// that generates here, downloading it first if it is missing. Each step
    /// is reported on `events`, which ends with `Ready` or `Error`.
    ///
    /// It does not become this workspace's generator, and this workspace's
    /// settings are not touched.
    pub async fn prepare_model_generator(
        &self,
        address: GeneratorAddress,
        events: mpsc::Sender<PrepareEvent>,
    ) {
        let (progress_tx, mut progress_rx) = mpsc::channel::<EmbedProgress>(64);
        let forward_events = events.clone();
        let forward = tokio::spawn(async move {
            while let Some(progress) = progress_rx.recv().await {
                if forward_events
                    .send(PrepareEvent::Progress(progress))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        // Outside the slot's lock: a download here must not hold up a request
        // for a model that is already present.
        let attached = self.attach_model_generator(&address, progress_tx).await;
        if let Err(error) = forward.await {
            warn!("prepare_model_generator: progress forwarding failed: {error}");
        }
        let last = match attached {
            Ok(attached) => {
                let context_tokens = attached.generator.context_tokens();
                *self.model_generator.lock().await = Some(attached);
                PrepareEvent::Ready { context_tokens }
            }
            Err(error) => {
                error!("prepare_model_generator: {error:#}");
                PrepareEvent::Error(HostFailure::of(&error))
            }
        };
        if events.send(last).await.is_err() {
            info!("prepare_model_generator: the caller left before the generator was ready");
        }
    }
    /// Generate with the model `address` names, on this machine, for another
    /// instance. The events end with `Done` or `Error`; dropping the receiver
    /// stops the decode.
    ///
    /// Nothing is downloaded: a model this machine does not have is refused
    /// with `MODEL_NOT_INSTALLED`, and [`Self::prepare_model_generator`]
    /// fetches it with progress. Always this machine's own worker or Ollama,
    /// whatever this instance's own generation location is, for the reason
    /// [`Self::embed_texts_with_model`] gives.
    pub async fn generate_with_model(
        &self,
        address: GeneratorAddress,
        request: GenerationRequest,
    ) -> Result<mpsc::UnboundedReceiver<GenerateEvent>, ConsumerError> {
        let generator = self.model_generator(&address).await?;
        // Unbounded because a worker's tokens are delivered from inside the
        // runtime, where waiting for room is not possible. What it can hold
        // is one generation's text.
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        tokio::task::spawn_blocking(move || {
            let generated = generator.generate_stream(request, &mut |token| match events_tx
                .send(GenerateEvent::Token(token.to_string()))
            {
                Ok(()) => std::ops::ControlFlow::Continue(()),
                Err(_) => std::ops::ControlFlow::Break(()),
            });
            let last = match generated {
                Ok(generated) => GenerateEvent::Done {
                    tokens: generated.tokens,
                    stop: generated.stop,
                    timings: generator.last_timings(),
                    runtime: generator.runtime(),
                },
                Err(error) => {
                    error!("generate_with_model: {error:#}");
                    GenerateEvent::Error(HostFailure::of(&error))
                }
            };
            if events_tx.send(last).is_err() {
                info!("generate_with_model: the caller left before the end");
            }
        });
        Ok(events_rx)
    }
    /// The generator for `address` on this machine, attached if it is not the
    /// one already held.
    async fn model_generator(
        &self,
        address: &GeneratorAddress,
    ) -> Result<Arc<dyn Generator>, ConsumerError> {
        let settings = self.settings().await;
        let machine = Self::generation_machine(&settings);
        let mut held = self.model_generator.lock().await;
        if let Some(attached) = held
            .as_ref()
            .filter(|attached| attached.address == *address && attached.machine == machine)
        {
            return Ok(Arc::clone(&attached.generator));
        }
        let location = self.local_generation_location(&settings);
        let installed = generate_dispatch::list_models(&location, address.engine, &self.model_dir)
            .await
            .map_err(|error| format!("{error:#}"))?
            .iter()
            .any(|model| model.model_id == address.model.model_id() && model.is_cached);
        if !installed {
            return Err(ConsumerError::new(
                ConsumerErrorCode::ModelNotInstalled,
                format!(
                    "{} model {} is not installed on this host",
                    address.engine.as_str(),
                    address.model.model_id()
                ),
            ));
        }
        // Present, so there is no download to report.
        let (progress, _) = mpsc::channel(1);
        let attached = self
            .attach_model_generator(address, progress)
            .await
            .map_err(|error| format!("Could not load {}: {error:#}", address.model.model_id()))?;
        let generator = Arc::clone(&attached.generator);
        *held = Some(attached);
        Ok(generator)
    }
    async fn attach_model_generator(
        &self,
        address: &GeneratorAddress,
        progress: mpsc::Sender<EmbedProgress>,
    ) -> anyhow::Result<ModelGenerator> {
        let settings = self.settings().await;
        let generator = generate_dispatch::attach_generator(
            &self.local_generation_location(&settings),
            address.clone(),
            &self.model_dir,
            progress,
        )
        .await?;
        Ok(ModelGenerator {
            address: address.clone(),
            machine: Self::generation_machine(&settings),
            generator,
        })
    }
    fn generation_machine(settings: &Settings) -> (String, String) {
        (
            Self::generation_device(&settings.generation),
            settings.generation.ollama_url.clone(),
        )
    }
    pub async fn fetch_generation_model_size(&self, model_id: &str) -> anyhow::Result<u64> {
        let settings = self.generation_settings().await;
        let engine = settings.engine;
        let model_id = model_id.to_string();
        tokio::task::spawn_blocking(move || generate_dispatch::fetch_model_size(engine, &model_id))
            .await?
    }
    pub(super) fn generation_device(settings: &GenerationSettings) -> String {
        settings
            .device
            .clone()
            .unwrap_or_else(|| "auto".to_string())
    }
    /// Download (if needed) and attach the configured generation model.
    ///
    /// Loads are serialised and epoch-stamped: every settings change spawns one,
    /// and a slow load for a model the user has since switched away from must not
    /// win the race and attach itself. The epoch is claimed before queueing, so
    /// the newest claim is the only one allowed to assign the generator.
    pub async fn load_generator(self: &Arc<Self>) -> anyhow::Result<GeneratorLoad> {
        let epoch = self.generator_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        let _serialized = self.generator_load_lock.lock().await;
        if self.generator_epoch.load(Ordering::SeqCst) != epoch {
            info!("generation model load superseded before it started");
            return Ok(GeneratorLoad::Superseded);
        }

        // Read after taking the lock: the settings that matter are the current
        // ones, not the ones in force when this load was queued.
        let all_settings = self.settings().await;
        let settings = &all_settings.generation;
        if !settings.enabled {
            *self.generator.lock() = None;
            return Ok(GeneratorLoad::NotConfigured);
        }
        let Some(model) = settings.model.clone() else {
            *self.generator.lock() = None;
            return Ok(GeneratorLoad::NotConfigured);
        };

        // Generation download progress travels on its own event stream. The
        // `embed-*` events are owned by the semantic index lifecycle: borrowing
        // them here put the UI into "indexing" with no terminal event to leave it.
        let (progress_tx, progress_rx) = mpsc::channel::<EmbedProgress>(64);
        let forward = tokio::spawn(Self::forward_generation_progress(
            Arc::clone(&self.events),
            progress_rx,
        ));
        let attach = async {
            let location = self.generation_location(&all_settings)?;
            generate_dispatch::attach_generator(
                &location,
                GeneratorAddress {
                    engine: settings.engine,
                    model: model.clone(),
                    context_tokens: settings
                        .context_tokens
                        .filter(|_| settings.engine == GenerationEngine::Ollama),
                },
                &self.model_dir,
                progress_tx,
            )
            .await
        }
        .await;
        let _ = forward.await;
        let generator = match attach {
            Ok(generator) => generator,
            Err(e) => {
                self.emit_generation_error(format!("{e:#}"));
                return Err(e);
            }
        };

        // Last check before the assignment: a newer load claimed the epoch while
        // this one was downloading, and its model is the one the user wants.
        if self.generator_epoch.load(Ordering::SeqCst) != epoch {
            info!(
                "generation model '{}' finished loading but was superseded; discarding it",
                model.model_id()
            );
            self.events.emit(
                "generation-done",
                serde_json::json!({ "model": model.model_id() }),
            );
            return Ok(GeneratorLoad::Superseded);
        }

        *self.generator.lock() = Some(wilkes_core::generate::with_request_logging(generator));

        // Generation and embedding share the worker lifecycle default. Do not
        // read a second persisted timeout here: older builds wrote 60 seconds
        // into generation settings, causing a reload every minute even though
        // the common worker residency is five minutes.
        if settings.engine == GenerationEngine::Candle && !all_settings.remote_generation.enabled {
            let _ = self
                .generate_manager
                .send(ManagerCommand::SetTimeout(
                    wilkes_core::worker::DEFAULT_IDLE_TIMEOUT_SECS,
                ))
                .await;
        }
        self.events.emit(
            "generation-done",
            serde_json::json!({ "model": model.model_id() }),
        );
        Ok(GeneratorLoad::Attached)
    }
    pub(super) fn emit_generation_error(&self, message: impl Into<String>) {
        let message = message.into();
        error!("Generation model load failed: {message}");
        self.events.emit(
            "generation-error",
            serde_json::json!({ "message": message }),
        );
    }
    pub(super) async fn forward_generation_progress(
        events: Arc<dyn EventEmitter>,
        mut progress_rx: mpsc::Receiver<EmbedProgress>,
    ) {
        while let Some(progress) = progress_rx.recv().await {
            events.emit(
                "generation-progress",
                serde_json::to_value(&progress).unwrap_or_default(),
            );
        }
    }
    /// Detach the generator and reap its process. Called when the feature is
    /// switched off or the model changes.
    pub fn unload_generator(&self) {
        // Supersede an install/probe already in flight. Merely clearing the Arc
        // would let that older load attach itself again after disable returned.
        self.generator_epoch.fetch_add(1, Ordering::SeqCst);
        self.cancel_all_completions();
        *self.generator.lock() = None;
        self.kill_generation_worker();
    }
    /// Stream a task to the interface from the language model.
    pub(super) async fn run_generation_stream<F>(
        self: Arc<Self>,
        request_id: String,
        task: GenerationTask,
        generate: F,
    ) -> Result<(), String>
    where
        F: FnOnce(
                Arc<Self>,
                Arc<dyn Generator>,
                &mut dyn FnMut(&str) -> std::ops::ControlFlow<()>,
            ) -> anyhow::Result<Generated>
            + Send
            + 'static,
    {
        let ctx = Arc::clone(&self);
        let generator = async move {
            if !ctx.is_generation_ready().await {
                return Err("Generation is not available".to_string());
            }
            let generator = ctx.generator.lock().clone();
            generator.ok_or_else(|| "Generation model unavailable".to_string())
        };
        let ctx = Arc::clone(&self);
        self.stream_text(request_id, task, generator, move |generator, say, cancel| {
            let generated = generate(ctx, generator, &mut |delta| {
                if cancel.is_cancelled() {
                    return std::ops::ControlFlow::Break(());
                }
                say(delta);
                std::ops::ControlFlow::Continue(())
            })?;
            Ok(generated.text)
        })
        .await
    }
    /// One lifecycle and event contract for every user-facing token stream,
    /// whichever model writes it. `model` is made ready first; `write` then has
    /// it write, saying each piece as it comes, and returns the whole. Task
    /// closures own input preparation, prompts, and verification.
    pub(super) async fn stream_text<M, F>(
        self: Arc<Self>,
        request_id: String,
        task: GenerationTask,
        model: impl std::future::Future<Output = Result<M, String>>,
        write: F,
    ) -> Result<(), String>
    where
        M: Send + 'static,
        F: FnOnce(M, &mut dyn FnMut(&str), &CancellationToken) -> anyhow::Result<String>
            + Send
            + 'static,
    {
        let cancel = CancellationToken::new();
        let result: Result<String, String> = async {
            if request_id.trim().is_empty() || request_id.len() > 128 {
                return Err("Invalid generation request id".to_string());
            }
            self.generation_streams
                .lock()
                .insert(request_id.clone(), cancel.clone());
            let model = model.await?;

            let events = Arc::clone(&self.events);
            let delta_request_id = request_id.clone();
            let cancel = cancel.clone();
            tokio::task::spawn_blocking(move || {
                let mut say = |delta: &str| {
                    events.emit(
                        "generation-stream",
                        serde_json::to_value(GenerationStreamEvent::Delta {
                            request_id: delta_request_id.clone(),
                            task,
                            delta: delta.to_string(),
                        })
                        .unwrap_or_default(),
                    );
                };
                write(model, &mut say, &cancel)
            })
            .await
            .map_err(|e| format!("Generation task panicked: {e}"))?
            .map_err(|e| format!("{e:#}"))
        }
        .await;
        // Ids are the interface's, and unique to a request.
        self.generation_streams.lock().remove(&request_id);

        match result {
            Ok(text) => {
                self.events.emit(
                    "generation-stream",
                    serde_json::to_value(GenerationStreamEvent::Completed {
                        request_id,
                        task,
                        text,
                    })
                    .unwrap_or_default(),
                );
                Ok(())
            }
            Err(error) if cancel.is_cancelled() => {
                info!("Generation stream {request_id} was cancelled: {error}");
                Err(error)
            }
            Err(error) => {
                warn!("Generation stream {request_id} failed: {error}");
                self.events.emit(
                    "generation-stream",
                    serde_json::to_value(GenerationStreamEvent::Failed {
                        request_id,
                        task,
                        error: error.clone(),
                    })
                    .unwrap_or_default(),
                );
                Err(error)
            }
        }
    }
    /// Stop a stream nobody is reading any more. What writes it ends at its
    /// next token, and nothing more is said of the request.
    pub fn cancel_generation_stream(&self, request_id: &str) {
        if let Some(cancel) = self.generation_streams.lock().remove(request_id) {
            cancel.cancel();
        }
    }
    /// Stream a one-sentence explanation of why `related_path` is related to
    /// `anchor_path`.
    pub async fn explain_related_document(
        self: Arc<Self>,
        request_id: String,
        anchor_path: PathBuf,
        related_path: PathBuf,
    ) -> Result<(), String> {
        self.run_generation_stream(
            request_id,
            GenerationTask::RelationExplanation,
            move |ctx, generator, sink| {
                let anchor = ctx
                    .document_summary(&anchor_path)
                    .map_err(anyhow::Error::msg)?;
                let related = ctx
                    .document_summary(&related_path)
                    .map_err(anyhow::Error::msg)?;
                explain_relation(generator.as_ref(), &anchor, &related, sink)
            },
        )
        .await
    }
    /// Stream a concise summary of the document currently shown in the viewer.
    /// Extraction is on demand and independent of the semantic index.
    pub async fn summarize_document(
        self: Arc<Self>,
        request_id: String,
        path: PathBuf,
    ) -> Result<(), String> {
        self.run_generation_stream(
            request_id,
            GenerationTask::DocumentSummary,
            move |ctx, generator, sink| {
                let input = ctx
                    .document_summary_input(&path)
                    .map_err(anyhow::Error::msg)?;
                generate_document_summary(generator.as_ref(), &input, sink)
            },
        )
        .await
    }
    /// Synthesize a cited answer from cleaned, rank-preserving search passages.
    pub async fn summarize_search_results(
        self: Arc<Self>,
        request_id: String,
        input: SearchResultsSummaryInput,
    ) -> Result<(), String> {
        self.run_generation_stream(
            request_id,
            GenerationTask::SearchResultsSummary,
            move |_ctx, generator, sink| {
                generate_search_results_summary(generator.as_ref(), &input, sink)
            },
        )
        .await
    }
    /// Title plus a leading excerpt, both from caches. Returns `Err` when there
    /// is no cached text: no fallback extraction.
    pub(super) fn document_summary(&self, path: &Path) -> Result<DocumentSummary, String> {
        let index = self.index.lock();
        let guard = index.lock().unwrap_or_else(|p| p.into_inner());
        let idx = guard
            .as_ref()
            .ok_or_else(|| "No semantic index found".to_string())?;
        let excerpt = idx
            .cached_document_excerpt(path, MAX_EXCERPT_CHARS)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("No cached text for {}", path.display()))?;

        Ok(DocumentSummary {
            title: self.document_title(path),
            excerpt,
        })
    }
    pub(super) fn document_summary_input(
        &self,
        path: &Path,
    ) -> Result<DocumentSummaryInput, String> {
        // The indexed reading first, and the file only when there is none.
        // Summarizing an indexed document used to re-extract it from disk —
        // the whole document, enriched, per press of the button — when the
        // index already held the text the summary is made of.
        let text = match self.indexed_document_text(path) {
            Some(text) => text,
            None => Self::read_document_text(path)?,
        };
        Ok(DocumentSummaryInput {
            title: self.document_title(path),
            text,
        })
    }
    /// This document's text as the index holds it, or `None` when the index is
    /// absent, does not hold it, or holds a legacy row with nothing stored.
    ///
    /// The one place that asks the index this question. Both readers that can
    /// fall back to the file ask it first, so that a document the index holds
    /// is never read from disk a second time under a second recipe.
    pub(super) fn indexed_document_text(&self, path: &Path) -> Option<String> {
        let index = self.index.lock();
        let guard = index.lock().unwrap_or_else(|p| p.into_inner());
        guard.as_ref().and_then(|idx| {
            idx.indexed_document_for_path(path)
                .map_err(|error| {
                    info!(path = %path.display(), %error, "indexed text read failed");
                    error
                })
                .ok()
                .flatten()
                .map(|(text, _)| text)
                .filter(|text| !text.trim().is_empty())
        })
    }
    /// Read a document for a summary or a citation label, off the index.
    ///
    /// **Never enriches.** Both callers reach this only when the index cannot
    /// answer — an unindexed file, or a legacy row with no stored text — and
    /// neither is a place the user asked to spend a document's worth of
    /// inference: one is a summary button, the other is a citation label being
    /// filled in. Enriching here meant a recognition worker started behind a
    /// spinner that said nothing about it, for a read whose result is one
    /// paragraph of prose.
    ///
    /// The recipe therefore differs from the index's, and the previous comment
    /// here was right that this is a second answer to what the document says.
    /// The answer to that is above, in the callers: both consult the indexed
    /// reading first and only land here when there is none to consult. Where
    /// the index holds the document, the index is what is read.
    pub(super) fn read_document_text(path: &Path) -> Result<String, String> {
        // A PDF's glyphs, and an HTML file's visible text: neither file's
        // bytes are what a summary or a citation label should read.
        let text = if wilkes_core::extract::html::is_html(path)
            || path
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
        {
            wilkes_core::extract::native_text_registry()
                .find(path, None)
                .ok_or_else(|| format!("No extractor for {}", path.display()))?
                .extract(path)
                .map_err(|e| format!("Could not extract {}: {e:#}", path.display()))?
                .text
        } else {
            std::fs::read_to_string(path)
                .map_err(|e| format!("Could not read {}: {e}", path.display()))?
        };
        Ok(text)
    }
    /// Prefer the semantic index's current extracted text. If this file has no
    /// usable stored full text (including legacy empty rows), extract it once
    /// off the async runtime so citation labels still work without an index
    /// rebuild.
    pub(super) fn document_title(&self, path: &Path) -> String {
        FileIdentity::for_path(path)
            .zip(self.metadata_cache())
            .and_then(|(identity, cache)| {
                let cache = cache.lock().unwrap_or_else(|p| p.into_inner());
                cache.get_valid(path, identity).ok().flatten()
            })
            .and_then(|metadata| metadata.title.clone())
            .unwrap_or_else(|| {
                path.file_stem()
                    .map(|stem| stem.to_string_lossy().into_owned())
                    .unwrap_or_default()
            })
    }

    // ── Build index ───────────────────────────────────────────────────────────
}

//! The reading role: attaching and detaching the reader and the models beside
//! it, reading for another Wilkes, and the second embedder slot voice is
//! measured with.

use super::*;
use wilkes_core::lovm::types::LovmSettings;
use wilkes_core::read::decide::Decider;
use wilkes_core::read::explain::Explainer;
use wilkes_core::read::verify::Verifier;

/// The model named by a host-side read, as attached.
pub(super) struct ModelReader {
    address: ReaderAddress,
    /// This machine's device when it was attached.
    device: String,
    reader: Arc<dyn Reader>,
}

/// A model held beside the reader, in its worker, while drafts are read.
pub(super) struct BesideReader<T> {
    attached: PLMutex<Option<T>>,
    /// Serialised and stamped for the reason [`AppContext::load_reader`] gives.
    load_lock: tokio::sync::Mutex<()>,
    epoch: AtomicU64,
}

impl<T> Default for BesideReader<T> {
    fn default() -> Self {
        Self {
            attached: PLMutex::new(None),
            load_lock: tokio::sync::Mutex::new(()),
            epoch: AtomicU64::new(0),
        }
    }
}

impl<T: Clone> BesideReader<T> {
    pub(super) fn get(&self) -> Option<T> {
        self.attached.lock().clone()
    }

    pub(super) fn is_attached(&self) -> bool {
        self.attached.lock().is_some()
    }

    #[cfg(test)]
    pub(super) fn set(&self, attached: Option<T>) {
        *self.attached.lock() = attached;
    }

    /// Let go of it, and have a load under way let go of what it attaches.
    fn detach(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        *self.attached.lock() = None;
    }
}

/// What a model beside the reader is for.
pub(super) struct Role<T> {
    /// As a person knows it.
    name: &'static str,
    slot: fn(&AppContext) -> &BesideReader<T>,
    setting: fn(&LovmSettings) -> Option<&ReaderAddress>,
    of: fn(Arc<dyn Reader>) -> anyhow::Result<T>,
}

impl<T> Role<T> {
    /// The model the settings ask for. None while drafts are not read: it does
    /// nothing else, and takes gigabytes.
    fn chosen<'s>(&self, settings: &'s Settings) -> Option<&'s ReaderAddress> {
        (self.setting)(&settings.lovm).filter(|_| settings.lovm.enabled)
    }
}

/// Judges drafts step by step.
pub(super) static VERIFIER: Role<Verifier> = Role {
    name: "Reasoning checker",
    slot: |ctx| &ctx.verifier,
    setting: |lovm| lovm.verifier.as_ref(),
    of: Verifier::of,
};

/// Answers the decisions.
pub(super) static DECIDER: Role<Decider> = Role {
    name: "Decision model",
    slot: |ctx| &ctx.decider,
    setting: |lovm| lovm.decider.as_ref(),
    of: Decider::of,
};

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

    /// Where this installation reads, as its settings say.
    fn reading_location(&self, settings: &Settings) -> anyhow::Result<ReadingLocation> {
        if !settings.remote_reading.enabled {
            return Ok(self.local_reading_location(settings));
        }
        let host = self
            .remote_host(RemoteTask::Reading, &settings.remote_reading)
            .map_err(anyhow::Error::msg)?;
        Ok(ReadingLocation::Remote {
            host: Arc::new(host),
            seal: Arc::clone(&self.remote_reading_seal),
        })
    }

    /// This machine, whatever the settings say about a remote host: what
    /// serves a request another instance sent here.
    fn local_reading_location(&self, settings: &Settings) -> ReadingLocation {
        ReadingLocation::Local {
            manager: Box::new(self.read_manager.clone()),
            device: Self::reading_device(&settings.reader),
        }
    }

    fn reading_device(settings: &ReaderSettings) -> String {
        settings.device.clone().unwrap_or_else(|| "auto".to_string())
    }

    /// What there is to read with, from wherever this installation reads.
    pub async fn reader_catalogue(&self) -> anyhow::Result<ReaderCatalogue> {
        read_dispatch::catalogue(&self.reading_location(&self.settings().await)?).await
    }

    /// What this machine can read with, whatever this instance's own reading
    /// location: the answer a host gives another instance.
    pub async fn local_reader_catalogue(&self) -> anyhow::Result<ReaderCatalogue> {
        read_dispatch::catalogue(&self.local_reading_location(&self.settings().await)).await
    }

    /// Attach the reader `address` names on this machine, for another instance
    /// that reads here, downloading and measuring it first if it has to. Each
    /// step is reported on `events`, which ends with `Ready` or `Error`.
    ///
    /// It does not become this workspace's reader, and this workspace's
    /// settings are not touched.
    pub async fn prepare_model_reader(
        &self,
        address: ReaderAddress,
        events: mpsc::Sender<PrepareReaderEvent>,
    ) {
        let (progress_tx, mut progress_rx) = mpsc::channel::<EmbedProgress>(64);
        let forward_events = events.clone();
        let forward = tokio::spawn(async move {
            while let Some(progress) = progress_rx.recv().await {
                if forward_events
                    .send(PrepareReaderEvent::Progress(progress))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        // Outside the slot's lock: a download here must not hold up a read
        // with a model that is already present.
        let attached = self.attach_model_reader(&address, progress_tx).await;
        if let Err(error) = forward.await {
            warn!("prepare_model_reader: progress forwarding failed: {error}");
        }
        let last = match attached {
            Ok(attached) => {
                let report = attached.reader.report().clone();
                Self::hold(&mut *self.model_readers.lock().await, attached);
                PrepareReaderEvent::Ready(report)
            }
            Err(error) => {
                error!("prepare_model_reader: {error:#}");
                PrepareReaderEvent::Error(HostFailure::of(&error))
            }
        };
        if events.send(last).await.is_err() {
            info!("prepare_model_reader: the caller left before the reader was ready");
        }
    }

    /// Perform `read` on this machine for another instance. The events end
    /// with `Answer` or `Error`; dropping the receiver withdraws the read.
    ///
    /// Nothing is downloaded on the way but what the read itself is for, a
    /// feature dictionary: a model this machine does not have is refused with
    /// `MODEL_NOT_INSTALLED`, and one that is no longer the reader the caller
    /// was given with `READER_CHANGED`. Always this machine's own worker, for
    /// the reason [`Self::embed_texts_with_model`] gives.
    pub async fn read_with_model(
        &self,
        read: HostRead,
    ) -> Result<mpsc::Receiver<ReadEvent>, ConsumerError> {
        let reader = self.model_reader(&read.reader).await?;
        if reader.identity().id() != read.identity {
            return Err(ConsumerError::new(
                ConsumerErrorCode::ReaderChanged,
                format!(
                    "{} on this host is not the reader it was when it was attached; reload it",
                    read.reader.model
                ),
            ));
        }
        let (events_tx, events_rx) = mpsc::channel(64);
        tokio::spawn(async move {
            let (progress_tx, mut progress_rx) = mpsc::channel::<EmbedProgress>(64);
            let cancel = CancellationToken::new();
            let withdrawn = cancel.clone();
            let mut reading = tokio::task::spawn_blocking(move || {
                reader.perform_reporting(read.operation, Some(&progress_tx), &withdrawn)
            });
            let outcome = loop {
                tokio::select! {
                    biased;
                    () = events_tx.closed() => {
                        // The worker is told, and is free for the next read.
                        cancel.cancel();
                        return;
                    }
                    outcome = &mut reading => break outcome,
                    Some(step) = progress_rx.recv() => {
                        // A notification the next one supersedes.
                        if let Err(error) = events_tx.try_send(ReadEvent::Progress(step)) {
                            tracing::trace!("dropping reader progress: {error}");
                        }
                    }
                }
            };
            let last = match outcome {
                Ok(Ok(result)) => ReadEvent::Answer(result),
                Ok(Err(error)) => {
                    error!("read_with_model: {error:#}");
                    ReadEvent::Error(HostFailure::of(&error))
                }
                Err(error) => {
                    error!("read_with_model: the read panicked: {error}");
                    ReadEvent::Error(HostFailure {
                        message: format!("The read panicked: {error}"),
                        worker_gone: false,
                    })
                }
            };
            if events_tx.send(last).await.is_err() {
                info!("read_with_model: the caller left before the answer");
            }
        });
        Ok(events_rx)
    }

    /// The reader for `address` on this machine, attached if it is not the one
    /// already held.
    async fn model_reader(
        &self,
        address: &ReaderAddress,
    ) -> Result<Arc<dyn Reader>, ConsumerError> {
        let device = Self::reading_device(&self.reader_settings().await);
        let mut held = self.model_readers.lock().await;
        if let Some(attached) = held
            .iter()
            .find(|attached| attached.address == *address && attached.device == device)
        {
            return Ok(Arc::clone(&attached.reader));
        }
        let offered = self
            .offered_reader(address)
            .await
            .map_err(|error| format!("{error:#}"))?;
        if !offered.is_cached {
            return Err(ConsumerError::new(
                ConsumerErrorCode::ModelNotInstalled,
                format!(
                    "{} model {} is not installed on this host",
                    address.engine.as_str(),
                    address.model
                ),
            ));
        }
        // Present, so there is no download to report.
        let (progress, _) = mpsc::channel(1);
        let attached = self
            .attach_model_reader(address, progress)
            .await
            .map_err(|error| format!("Could not load {}: {error:#}", address.model))?;
        let reader = Arc::clone(&attached.reader);
        Self::hold(&mut held, attached);
        Ok(reader)
    }

    /// Keep `attached` in place of what was held for the same model.
    fn hold(held: &mut Vec<ModelReader>, attached: ModelReader) {
        held.retain(|other| other.address != attached.address);
        held.push(attached);
    }

    async fn attach_model_reader(
        &self,
        address: &ReaderAddress,
        progress: mpsc::Sender<EmbedProgress>,
    ) -> anyhow::Result<ModelReader> {
        self.offered_reader(address).await?;
        let settings = self.settings().await;
        let reader = read_dispatch::attach_reader(
            &self.local_reading_location(&settings),
            address.clone(),
            progress,
        )
        .await?;
        Ok(ModelReader {
            address: address.clone(),
            device: Self::reading_device(&settings.reader),
            reader,
        })
    }

    /// `address` in this machine's own catalogue. A caller chose it from a
    /// catalogue this machine sent, so one that is not in it is an engine that
    /// does not run here or a model another version of Wilkes reads with.
    async fn offered_reader(&self, address: &ReaderAddress) -> anyhow::Result<ReaderCapability> {
        let catalogue = self.local_reader_catalogue().await?;
        catalogue
            .models
            .into_iter()
            .chain(catalogue.verifiers)
            .chain(catalogue.explainers)
            .chain(catalogue.deciders)
            .find(|model| model.engine == address.engine && model.model_id == address.model)
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "This host does not read with {} model {}",
                    address.engine.as_str(),
                    address.model
                )
            })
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
        let all_settings = self.settings().await;
        let settings = &all_settings.reader;
        let Some(model) = settings.model.clone().filter(|_| settings.enabled) else {
            *self.reader.lock() = None;
            return Ok(false);
        };
        let (progress_tx, progress_rx) = mpsc::channel::<EmbedProgress>(64);
        let forward = tokio::spawn(Self::forward_reader_progress(
            Arc::clone(&self.events),
            progress_rx,
        ));
        let attached = async {
            read_dispatch::attach_reader(
                &self.reading_location(&all_settings)?,
                ReaderAddress {
                    engine: settings.engine,
                    model: model.clone(),
                },
                progress_tx,
            )
            .await
        }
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

    /// Attach the model `role` asks for: one more in the reading worker,
    /// downloaded and measured first if it has to be.
    pub(super) async fn load_beside<T: Clone + Send>(
        self: &Arc<Self>,
        role: &'static Role<T>,
    ) -> anyhow::Result<bool> {
        let slot = (role.slot)(self);
        let epoch = slot.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        let _serialized = slot.load_lock.lock().await;
        let superseded = || slot.epoch.load(Ordering::SeqCst) != epoch;
        if superseded() {
            info!("{}: load superseded before it started", role.name);
            return Ok(false);
        }
        let settings = self.settings().await;
        let Some(address) = role.chosen(&settings).cloned() else {
            *slot.attached.lock() = None;
            return Ok(false);
        };
        Self::ensure_beside_the_reader(&settings, &address)?;
        let (progress_tx, progress_rx) = mpsc::channel::<EmbedProgress>(64);
        let forward = tokio::spawn(Self::forward_reader_progress(
            Arc::clone(&self.events),
            progress_rx,
        ));
        let attached = async {
            let location = self.reading_location(&settings)?;
            let reader =
                read_dispatch::attach_reader(&location, address.clone(), progress_tx).await?;
            (role.of)(reader)
        }
        .await;
        if let Err(error) = forward.await {
            warn!("{}: progress forwarding failed: {error}", role.name);
        }
        if superseded() {
            // Its worker may have been stopped under it, which is no failure.
            info!("{} '{}' was superseded: {:?}", role.name, address.model, attached.err());
            return Ok(false);
        }
        *slot.attached.lock() = Some(attached?);
        self.emit_reader_done(&address.model);
        self.lovm_configuration_changed();
        Ok(true)
    }

    fn spawn_load_beside<T: Clone + Send + 'static>(self: &Arc<Self>, role: &'static Role<T>) {
        let ctx = Arc::clone(self);
        tokio::spawn(async move {
            match ctx.load_beside(role).await {
                Ok(true) => info!("{} attached", role.name),
                Ok(false) => info!("no {} attached: none configured, or superseded", role.name),
                Err(error) => ctx.emit_reader_error(format!("{}: {error:#}", role.name)),
            }
        });
    }

    /// Load the models the settings ask for beside the reader.
    pub(super) fn spawn_loads_beside_the_reader(self: &Arc<Self>, settings: &Settings) {
        if VERIFIER.chosen(settings).is_some() {
            self.spawn_load_beside(&VERIFIER);
        }
        if DECIDER.chosen(settings).is_some() {
            self.spawn_load_beside(&DECIDER);
        }
    }

    /// Follow a change of the model `role` asks for.
    fn follow_choice<T: Clone + Send + 'static>(
        self: &Arc<Self>,
        role: &'static Role<T>,
        before: &Settings,
        after: &Settings,
    ) {
        if role.chosen(before) == role.chosen(after) {
            return;
        }
        if role.chosen(before).is_some() {
            // Its weights leave memory with the process they share with the
            // reader's, which comes back when it is next read with.
            (role.slot)(self).detach();
            self.cancel_lovm_work();
            self.read_manager.request_shutdown();
        }
        self.spawn_load_beside(role);
    }

    /// The explainer the settings ask for. None while drafts are not read.
    pub(super) fn chosen_explainer(settings: &Settings) -> Option<&ReaderAddress> {
        settings
            .lovm
            .explainer
            .as_ref()
            .filter(|_| settings.lovm.enabled)
    }

    /// The explainer, attached for one question. That loads nothing: the
    /// reading worker does, when it is first asked.
    pub(super) async fn explainer(&self) -> anyhow::Result<Explainer> {
        let settings = self.settings().await;
        let address = Self::chosen_explainer(&settings)
            .ok_or_else(|| anyhow::anyhow!("No explainer is chosen"))?;
        let there = self.reader_catalogue().await?.explainers;
        // Downloading it is for the settings, which show how far it is.
        anyhow::ensure!(
            there.iter().any(|model| {
                model.engine == address.engine && model.model_id == address.model && model.is_cached
            }),
            "{} is not downloaded. Choose it again in Settings, under LOVM.",
            address.model
        );
        let (progress, _) = mpsc::channel(1);
        self.attach_explainer(&settings, progress).await
    }

    /// A third model in the reading worker, so on the reader's engine for the
    /// reason [`Self::ensure_beside_the_reader`] gives.
    async fn attach_explainer(
        &self,
        settings: &Settings,
        progress: mpsc::Sender<EmbedProgress>,
    ) -> anyhow::Result<Explainer> {
        let address = Self::chosen_explainer(settings)
            .ok_or_else(|| anyhow::anyhow!("No explainer is chosen"))?;
        Self::ensure_beside_the_reader(settings, address)?;
        let location = self.reading_location(settings)?;
        let reader = read_dispatch::attach_reader(&location, address.clone(), progress).await?;
        Explainer::of(reader)
    }

    /// Download and measure the explainer the settings name. Nothing is kept:
    /// it is attached again when it is asked something.
    fn spawn_explainer_install(self: &Arc<Self>) {
        let ctx = Arc::clone(self);
        tokio::spawn(async move {
            let settings = ctx.settings().await;
            let Some(model) = Self::chosen_explainer(&settings).map(|a| a.model.clone()) else {
                return;
            };
            let (progress_tx, progress_rx) = mpsc::channel::<EmbedProgress>(64);
            let forward = tokio::spawn(Self::forward_reader_progress(
                Arc::clone(&ctx.events),
                progress_rx,
            ));
            let attached = ctx.attach_explainer(&settings, progress_tx).await;
            if let Err(error) = forward.await {
                warn!("explainer progress forwarding failed: {error}");
            }
            match attached {
                Ok(_) => ctx.emit_reader_done(&model),
                Err(error) => ctx.emit_reader_error(format!("Explainer: {error:#}")),
            }
        });
    }

    /// The models that read a draft share a process, and an engine with
    /// another environment would restart it on every alternation between them.
    fn ensure_beside_the_reader(settings: &Settings, address: &ReaderAddress) -> anyhow::Result<()> {
        anyhow::ensure!(
            !settings.reader.enabled || settings.reader.engine == address.engine,
            "{} runs on another engine than the reader ({}), and the two would take turns \
             restarting its worker. Choose one on the reader's engine.",
            address.model,
            settings.reader.engine.as_str()
        );
        Ok(())
    }

    /// Detach the reader and the models beside it, stop what is using them and
    /// reap their process, or let go of the host they run on.
    pub fn unload_reader(&self) {
        self.reader_epoch.fetch_add(1, Ordering::SeqCst);
        self.cancel_lovm_work();
        *self.reader.lock() = None;
        self.verifier.detach();
        self.decider.detach();
        self.read_manager.request_shutdown();
        self.remote_reading_seal.interrupt();
    }

    /// Detach the reader and the models beside it after the place they run has
    /// changed, and load them again from there.
    pub fn reading_location_changed(self: &Arc<Self>) {
        self.unload_reader();
        self.spawn_reader_load();
        self.spawn_load_beside(&VERIFIER);
        self.spawn_load_beside(&DECIDER);
    }

    fn spawn_reader_load(self: &Arc<Self>) {
        let ctx = Arc::clone(self);
        tokio::spawn(async move {
            match ctx.load_reader().await {
                Ok(true) => info!("reader attached"),
                Ok(false) => info!("no reader attached: none configured, or superseded"),
                Err(error) => error!("Could not attach the reader: {error:#}"),
            }
        });
    }

    /// Detach the style embedder and attach the one the settings name, from
    /// wherever this installation embeds.
    pub(super) fn reload_style_embedder(self: &Arc<Self>) {
        *self.style_embedder.lock() = None;
        let ctx = Arc::clone(self);
        tokio::spawn(async move {
            if let Err(error) = ctx.load_style_embedder().await {
                ctx.emit_reader_error(format!("Style embedder: {error}"));
            }
        });
    }

    pub(super) fn on_reader_settings_maybe_changed(
        self: &Arc<Self>,
        before: &Settings,
        after: &Settings,
    ) {
        if before.reader != after.reader || before.remote_reading != after.remote_reading {
            // Detached with the settings, so that nothing is read with a model
            // the settings no longer name.
            self.reading_location_changed();
        } else {
            self.follow_choice(&VERIFIER, before, after);
            self.follow_choice(&DECIDER, before, after);
        }
        if Self::chosen_explainer(before) != Self::chosen_explainer(after)
            || before.remote_reading != after.remote_reading
        {
            self.spawn_explainer_install();
        }
        if before.lovm.style_embedder != after.lovm.style_embedder {
            self.reload_style_embedder();
        }
        if before.lovm != after.lovm {
            self.lovm_configuration_changed();
        }
    }

    /// Attach the style embedder: a second model in the embedding worker, with
    /// its own identity, that no index ever sees.
    ///
    /// It runs where the main embedder runs, here or on another Wilkes, and
    /// has to run in the same process there. The embedding worker holds both
    /// at once, but an engine served by another executable would restart it on
    /// every alternation between the two.
    pub async fn load_style_embedder(self: &Arc<Self>) -> Result<(), String> {
        let settings = self.settings().await;
        let Some(selected) = settings.lovm.style_embedder.clone() else {
            *self.style_embedder.lock() = None;
            return Ok(());
        };
        let main = settings.semantic.selected.engine;
        let process = |engine| wilkes_core::worker::ipc::WorkerRole::Embed(engine).process_kind();
        if process(main) != process(selected.engine) {
            return Err(format!(
                "{} runs in another worker than the main embedder ({}), and the two would take \
                 turns restarting it. Choose a style model on the same kind of engine.",
                selected.engine.as_str(),
                main.as_str()
            ));
        }
        let location = EmbeddingLocation::from_settings(&settings, selected.engine);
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
        // A load from a place the settings have since left must not attach over
        // the one that replaced it.
        let now = self.settings().await;
        if now.lovm.style_embedder.as_ref() != Some(&selected)
            || now.remote_embedding != settings.remote_embedding
        {
            info!("style embedder finished loading but was superseded; discarding it");
            return Ok(());
        }
        *self.style_embedder.lock() = Some(embedder);
        self.emit_reader_done(selected.model.model_id());
        self.lovm_configuration_changed();
        Ok(())
    }
}

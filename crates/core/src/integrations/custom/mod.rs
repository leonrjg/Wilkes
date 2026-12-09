//! A literature provider, described rather than compiled.
//!
//! [`CustomSource`] implements [`LiteratureSource`] by reading a [`Manifest`]:
//! it builds a URL from a template, sends the identification the manifest
//! declares, and projects JSON (by JMESPath expression) or HTML (by CSS
//! selection) through [`expr`]. It is the *only* implementation: OpenAlex and
//! Semantic Scholar are manifests embedded in the binary
//! ([`super::builtin`]), loaded through the same door as a manifest a user
//! pasted in this morning, and no caller can tell them apart.
//!
//! # Every origin is pinned
//!
//! Every request is a declared literal `base_url` plus a capability's path,
//! and the assembled URL is checked to still have that base's origin before it
//! is sent. Resolver steps may name another base, but a template cannot. Global
//! headers and query parameters do not cross that origin boundary, and the HTTP
//! client refuses cross-origin redirects. A manifest therefore cannot send a
//! request or a credential anywhere the user did not see when importing it.

pub mod expr;
pub mod legacy;
pub mod manifest;

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use async_trait::async_trait;
use dom_query::{Document, Matcher, Selection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use self::expr::{Evaluator, Projected};
use self::manifest::{
    lookup_field_type, placeholders, query_parts, reference_field_type, search_field_type, Bases,
    BrowseCapability, FieldSpec, FieldType, FilterSpec, LookupCapability, Manifest, Missing,
    ParamValue, ReferencesCapability, ReferencesResolve, RequestRef, ResolverStep, ResponseFormat,
    RunArg, RunSpec, SearchCapability, SecretSlot, Transport, UrlTemplate, ValueRule,
    BROWSE_FILTERS, BROWSE_QUERY, BROWSE_SORT, MAX_FILTER_VALUES, MAX_SUGGESTIONS,
    MIN_SUGGEST_CHARS,
};
use crate::browser::{AgentBrowser, BROWSER_UNAVAILABLE};
use crate::integrations::{LiteratureSource, ProviderCapabilities};
use crate::metadata::doi::normalize_doi;
use crate::network::{ProviderHttpClient, ProviderHttpError, ProviderHttpErrorKind};
use crate::types::{
    BrowsePage, BrowseRequest, CitationReference, CustomIntegrationConfig, DownloadPlan,
    FilterSuggestion, IntegrationState, IntegrationStatus, LiteratureAcquisition,
    LiteratureSearchResult, ProgramArg, ProgramRun, ProviderWork, ResolvedLiteratureDownload,
};

/// How much of a probe's raw response is shown back to the user. Enough to see
/// the shape of a record and the key names around it; not the whole page.
const PROBE_BODY_CHARS: usize = 8_000;

const PROBE_LIMIT: usize = 3;

/// Most any one request is asked for. The same ceiling the MCP tool clamps to.
const MAX_LIMIT: usize = 100;

/// Whether a source was shipped with Wilkes or written by the user. It decides
/// the id and nothing else: a built-in is `openalex`, a custom provider is
/// `custom:<id>`, so a manifest can never shadow a built-in and no log line is
/// ambiguous about which kind it names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing {
    BuiltIn,
    Custom,
}

pub struct CustomSource {
    id: String,
    /// What to call this provider: the name the user gave it, otherwise the
    /// one the manifest declares. Resolved once here so that every caller —
    /// the pane's heading, a status line, the text of a failed request — says
    /// the same thing without each deciding for itself.
    display_name: String,
    manifest: Manifest,
    /// The base with any trailing slash removed, for concatenating a
    /// capability's path onto. Kept separately from `base_url` because a
    /// `Url` re-adds the slash when it is printed, and `base + "/works"` would
    /// then request `//works` — a different path that a server is entitled to
    /// treat as a different resource. None for a manifest with no `[http]`,
    /// whose every request is a run.
    base: Option<String>,
    /// The same base as a parsed URL, for the origin check and for
    /// `absolute_url` to resolve against.
    base_url: Option<Url>,
    /// The programs this installation allows a manifest to run.
    allowed_programs: Vec<String>,
    secrets: HashMap<String, String>,
    /// The secrets this provider asks its own settings for. For one that
    /// extends another, the manifest names more than these: the rest are set
    /// on the provider it extends.
    secret_slots: Vec<SecretSlot>,
    /// Who asks the service: every request this source makes goes through it.
    browsing: Browsing,
}

/// The one door a source's requests go through, whichever way the manifest
/// says they reach the service: Wilkes's HTTP client, or the app's browser.
/// Behind it both are a GET of an address the manifest assembled, answered
/// with a document or refused with a [`ProviderHttpError`], so nothing that
/// reads a response can tell, or needs to know, which one asked.
enum Browsing {
    Http(ProviderHttpClient),
    /// The installation's browser, looked up when a request is made: it is
    /// the desktop app's, installed once that app has started, and there is
    /// none anywhere else.
    Browser {
        provider: Arc<str>,
    },
}

impl Browsing {
    fn new(transport: Transport, provider: String) -> Self {
        match transport {
            Transport::Http => Self::Http(ProviderHttpClient::new_origin_pinned(provider)),
            Transport::Browser => Self::Browser {
                provider: provider.into(),
            },
        }
    }

    fn browser(provider: &Arc<str>) -> Result<Arc<dyn AgentBrowser>, ProviderHttpError> {
        crate::browser::installed().ok_or_else(|| browser_error(provider, BROWSER_UNAVAILABLE))
    }

    /// The body `url` answers with. In the browser that is the page once its
    /// scripts have drawn it: given a little longer to draw something `ready`
    /// matches, where that is the selector of the records it lists. A
    /// manifest read through the browser declares no headers, so there are
    /// none to send.
    async fn get(
        &self,
        url: String,
        headers: &[(&str, String)],
        ready: Option<&str>,
    ) -> Result<Vec<u8>, ProviderHttpError> {
        match self {
            Self::Http(client) => client.get_bytes(url, headers).await,
            Self::Browser { provider } => Self::browser(provider)?
                .render(&url, ready)
                .await
                .map(|page| page.html.into_bytes())
                .map_err(|message| browser_error(provider, &message)),
        }
    }

    /// Whether `url` answers at all.
    async fn reachable(
        &self,
        url: String,
        headers: &[(&str, String)],
    ) -> Result<(), ProviderHttpError> {
        match self {
            Self::Http(client) => client.get_status(url, headers).await.map(|_| ()),
            Self::Browser { provider } => Self::browser(provider)?
                .render(&url, None)
                .await
                .map(|_| ())
                .map_err(|message| browser_error(provider, &message)),
        }
    }

    /// How a file found at `download` is fetched: by the same one that read
    /// the page it was found on, so a site that lets only the browser in
    /// lets its files out to the browser too.
    fn plan(&self, download: ResolvedLiteratureDownload) -> DownloadPlan {
        match self {
            Self::Http(_) => DownloadPlan::Fetch(download),
            Self::Browser { .. } => DownloadPlan::Browser(download),
        }
    }
}

/// A browser's refusal, in the shape a refused request has.
fn browser_error(provider: &Arc<str>, message: &str) -> ProviderHttpError {
    ProviderHttpError {
        provider: Arc::clone(provider),
        kind: ProviderHttpErrorKind::Request,
        status: None,
        message: message.to_string(),
        retry_after: None,
    }
}

impl CustomSource {
    pub fn from_config(
        config: &CustomIntegrationConfig,
        bases: &dyn Bases,
    ) -> anyhow::Result<Self> {
        let source = Self::from_draft(
            &config.manifest,
            config.secrets.clone(),
            config.name.clone(),
            bases,
        )?;
        anyhow::ensure!(
            source.manifest.id == config.id,
            "stored id '{}' does not match the manifest's id '{}'",
            config.id,
            source.manifest.id
        );
        Ok(source)
    }

    /// A provider from a manifest as the user wrote it, saved or not.
    ///
    /// One that extends another provider is asked with that provider's secrets
    /// beside its own, since it sends them to the same origin for the same
    /// reason; a name the base uses is the base's, which reading the manifest
    /// has already enforced.
    pub fn from_draft(
        manifest: &str,
        mut secrets: HashMap<String, String>,
        name: Option<String>,
        bases: &dyn Bases,
    ) -> anyhow::Result<Self> {
        let resolved = Manifest::resolve(manifest, bases)?;
        let own = resolved.own_secret_slots();
        if let Some(inherited) = resolved.inherited {
            secrets.retain(|name, _| !inherited.secrets_named.contains(name));
            secrets.extend(inherited.secrets);
        }
        let mut source = Self::build(resolved.manifest, secrets, name, Standing::Custom)?;
        source.secret_slots = own;
        Ok(source)
    }

    pub fn new(manifest: Manifest, secrets: HashMap<String, String>) -> anyhow::Result<Self> {
        Self::build(manifest, secrets, None, Standing::Custom)
    }

    /// The same source under a name the user chose. A blank override is no
    /// override: a cleared rename box restores the manifest's own name rather
    /// than leaving a provider with nothing to be called.
    pub fn named(
        manifest: Manifest,
        secrets: HashMap<String, String>,
        name: Option<String>,
    ) -> anyhow::Result<Self> {
        Self::build(manifest, secrets, name, Standing::Custom)
    }

    pub fn build(
        manifest: Manifest,
        secrets: HashMap<String, String>,
        name: Option<String>,
        standing: Standing,
    ) -> anyhow::Result<Self> {
        manifest.validate()?;
        let base = manifest
            .http
            .as_ref()
            .map(|http| http.base_url.trim_end_matches('/').to_string());
        let base_url = base.as_deref().map(Url::parse).transpose()?;
        let display_name = name
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| manifest.name.clone());
        Ok(Self {
            id: match standing {
                Standing::BuiltIn => manifest.id.clone(),
                Standing::Custom => format!("custom:{}", manifest.id),
            },
            browsing: Browsing::new(manifest.transport(), display_name.clone()),
            secret_slots: manifest.secret_slots(),
            display_name,
            manifest,
            base,
            base_url,
            allowed_programs: Vec::new(),
            secrets,
        })
    }

    /// The same source, allowed to run these programs. A source runs none
    /// until told which it may: the list is the installation's, from
    /// [`crate::integrations::allowed_programs`].
    pub fn with_allowed_programs(mut self, programs: Vec<String>) -> Self {
        self.allowed_programs = programs;
        self
    }

    pub fn declares_search(&self) -> bool {
        self.manifest.capabilities.search.is_some()
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    /// Nothing derived from an external failure reaches the interface before
    /// every configured credential has been removed. The network layer hides
    /// request URLs, but response bodies and nested transport errors are not
    /// required to be as disciplined.
    fn redact_error(&self, mut message: String) -> String {
        let mut secrets: Vec<&str> = self
            .secrets
            .values()
            .map(String::as_str)
            .filter(|value| !value.is_empty())
            .collect();
        secrets.sort_unstable_by(|left, right| {
            right.len().cmp(&left.len()).then_with(|| left.cmp(right))
        });
        secrets.dedup();
        for secret in secrets {
            message = message.replace(secret, "***");
        }
        message
    }

    /// Run the search capability once against the caller's example query and
    /// report what happened at every stage.
    ///
    /// The probe exists because a manifest cannot be checked by reading it: a
    /// selector is only right about a response that has arrived. It reports
    /// every unresolved field by name — a mapping tool that silently nulled
    /// them would be a guessing tool.
    ///
    /// It is evidence and not a gate (see `custom-integrations.md` §6): a
    /// service that is down, rate-limiting or holding nothing for the chosen
    /// example query fails a probe without saying anything about whether the
    /// manifest is right, so what this finds is shown to the user rather than
    /// standing between them and saving their work.
    pub async fn probe(&self, query: &str) -> ProbeReport {
        let query = query.trim();
        if query.is_empty() {
            return ProbeReport::failed(
                &self.id,
                "search",
                String::new(),
                "probe query cannot be empty".to_string(),
            );
        }
        let Some(search) = &self.manifest.capabilities.search else {
            return ProbeReport::failed(
                &self.id,
                "search",
                String::new(),
                "manifest declares no search capability".to_string(),
            );
        };

        let values = search_values(query, PROBE_LIMIT, 1);
        let (redacted, body) = match search.request() {
            RequestRef::Path(path) => {
                let request = match self.request(&substitute(path, &pairs(&values))) {
                    Ok(request) => request,
                    Err(error) => {
                        return ProbeReport::failed(
                            &self.id,
                            "search",
                            String::new(),
                            self.redact_error(error.to_string()),
                        )
                    }
                };
                let redacted = request.redacted_url.clone();
                let body = self
                    .browsing
                    .get(request.url, &request.headers, search.items.as_deref())
                    .await
                    .map_err(|error| error.to_string());
                (redacted, body)
            }
            // A probe of a search that is a run runs it: what it prints is
            // the evidence. It runs only once its program is allowed.
            RequestRef::Run(run) => (
                self.shown(run, &values),
                self.output(run, &values, Unset::Refused)
                    .await
                    .map_err(|error| error.to_string()),
            ),
        };
        let body = match body {
            Ok(body) => body,
            Err(error) => {
                return ProbeReport::failed(&self.id, "search", redacted, self.redact_error(error))
            }
        };
        let raw = String::from_utf8_lossy(&body);
        let raw_preview: String = raw.chars().take(PROBE_BODY_CHARS).collect();

        match self.project_response(search, &body, query, PROBE_LIMIT, Some(PROBE_LIMIT)) {
            Ok(projection) => {
                let records_seen = projection.records_seen;
                let issues_empty = projection.issues.is_empty();
                let resolver_error = if self.manifest.capabilities.resolve_download.is_some() {
                    match projection.results.first() {
                        Some(result) => match self.resolve_manifest_download(result).await {
                            // A program is not run to probe it: a draft's
                            // program is not yet one the user has allowed.
                            // That its arguments can be written is the check.
                            Ok(Some(_)) => None,
                            // Not a fault in the manifest, and not evidence
                            // for it either: no step was seen through to a URL.
                            Ok(None) => Some(format!(
                                "resolve_download was not checked: the service has no file for the first result ('{}'). Choose an example query whose first result has one.",
                                result.id
                            )),
                            Err(error) => Some(self.redact_error(format!(
                                "resolve_download probe failed: {error:#}"
                            ))),
                        },
                        None => Some(
                            "resolve_download probe needs one successfully projected result"
                                .to_string(),
                        ),
                    }
                } else {
                    None
                };
                ProbeReport {
                    id: self.id.clone(),
                    capability: match self.manifest.capabilities.resolve_download.is_some() {
                        true => "search + resolve_download".to_string(),
                        false => "search".to_string(),
                    },
                    request_url: redacted,
                    raw_response: raw_preview,
                    results: projection.results,
                    issues: projection.issues,
                    unfound: projection.unfound,
                    // Clean means: records arrived, and every value that was
                    // present was usable. A probe that maps nothing, or that maps
                    // some fields and reports the rest, is a failed probe even
                    // though every request succeeded — the manifest is not yet
                    // usable, and calling that "ok" is what would let a broken
                    // provider be enabled.
                    ok: records_seen > 0 && issues_empty && resolver_error.is_none(),
                    error: resolver_error,
                }
            }
            Err(error) => ProbeReport::failed(
                &self.id,
                "search",
                redacted,
                self.redact_error(error.to_string()),
            ),
        }
    }

    // ── Projection ───────────────────────────────────────────────────────────

    fn project_response(
        &self,
        search: &SearchCapability,
        body: &[u8],
        query: &str,
        limit: usize,
        record_limit: Option<usize>,
    ) -> anyhow::Result<Projection> {
        match search.response_format {
            ResponseFormat::Json => {
                let value: Value = serde_json::from_slice(body)
                    .map_err(|error| anyhow::anyhow!("response is not JSON: {error}"))?;
                self.project_json(search, &value, query, limit, record_limit)
            }
            ResponseFormat::Html => {
                let html = std::str::from_utf8(body)
                    .map_err(|error| anyhow::anyhow!("response is not UTF-8 HTML: {error}"))?;
                self.project_html(search, html, query, limit, record_limit)
            }
        }
    }

    fn project_json(
        &self,
        search: &SearchCapability,
        body: &Value,
        query: &str,
        limit: usize,
        record_limit: Option<usize>,
    ) -> anyhow::Result<Projection> {
        let evaluator = Evaluator::new(self.base_url.as_ref());
        let items = records_in(&evaluator, search.items.as_deref(), body, "items")?;

        let records_seen = record_limit.map_or(items.len(), |cap| items.len().min(cap));
        let mut results = Vec::with_capacity(records_seen);
        let mut issues = Vec::new();
        let mut found = Found::default();
        for (index, item) in items.iter().take(records_seen).enumerate() {
            let fields = self.project_fields(
                &search.fields,
                search_field_type,
                Some((query, limit)),
                index,
                &mut issues,
                &evaluator,
                |spec, field_type| self.select_json(spec, item, field_type, &evaluator),
            );
            found.note(&fields);
            match self.search_result(fields, &search.fields, index, &mut issues) {
                Some(result) => results.push(result),
                None => note_missing_id(index, &mut issues),
            }
        }

        Ok(Projection {
            records_seen,
            results,
            issues,
            unfound: found.unfound(&search.fields, records_seen),
        })
    }

    fn project_html(
        &self,
        search: &SearchCapability,
        html: &str,
        query: &str,
        limit: usize,
        record_limit: Option<usize>,
    ) -> anyhow::Result<Projection> {
        let items_path = search
            .items
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("items is required for an HTML response"))?;
        let matcher = Matcher::new(items_path)
            .map_err(|error| anyhow::anyhow!("items CSS selector is invalid: {error:?}"))?;
        let document = Document::from(html);
        let items = document.select_matcher(&matcher);
        if items.is_empty() {
            anyhow::bail!("items selector '{items_path}' matched nothing in the response");
        }
        let evaluator = Evaluator::new(self.base_url.as_ref());
        let records_seen = record_limit.map_or(items.length(), |cap| items.length().min(cap));
        let mut results = Vec::with_capacity(records_seen);
        let mut issues = Vec::new();
        let mut found = Found::default();
        for (index, item) in items.iter().take(records_seen).enumerate() {
            let fields = self.project_fields(
                &search.fields,
                search_field_type,
                Some((query, limit)),
                index,
                &mut issues,
                &evaluator,
                |spec, field_type| self.select_html(spec, &item, field_type, &evaluator),
            );
            found.note(&fields);
            match self.search_result(fields, &search.fields, index, &mut issues) {
                Some(result) => results.push(result),
                None => note_missing_id(index, &mut issues),
            }
        }
        Ok(Projection {
            records_seen,
            results,
            issues,
            unfound: found.unfound(&search.fields, records_seen),
        })
    }

    /// Project every declared field of one record, recording what could not be
    /// mapped. Typed inputs (`query`, `limit`) are answered here, whatever the
    /// response format; everything else is the format's own `select`.
    #[allow(clippy::too_many_arguments)]
    fn project_fields<F>(
        &self,
        fields: &BTreeMap<String, FieldSpec>,
        type_of: fn(&str) -> Option<FieldType>,
        inputs: Option<(&str, usize)>,
        index: usize,
        issues: &mut Vec<ProjectionIssue>,
        evaluator: &Evaluator,
        mut select: F,
    ) -> Fields
    where
        F: FnMut(&FieldSpec, FieldType) -> Result<Option<Projected>, String>,
    {
        let mut out = HashMap::new();
        for (field, spec) in fields {
            // Unknown field names are refused when the manifest is saved, so
            // one here means a manifest that reached storage another way.
            let Some(field_type) = type_of(field) else {
                continue;
            };
            let selected = match (spec.input(), inputs) {
                (Some(input), Some((query, limit))) => {
                    self.select_input(spec, input, query, limit, field_type, evaluator)
                }
                (Some(input), None) => Err(format!("input '{input}' is not available here")),
                (None, _) => select(spec, field_type),
            };
            match selected {
                Ok(Some(value)) => {
                    out.insert(field.clone(), value);
                }
                Ok(None) => {}
                Err(problem) => issues.push(ProjectionIssue {
                    record: index,
                    field: field.clone(),
                    selector: spec.paths().join(" | "),
                    problem,
                }),
            }
        }
        Fields(out)
    }

    fn search_result(
        &self,
        mut fields: Fields,
        specs: &BTreeMap<String, FieldSpec>,
        index: usize,
        issues: &mut Vec<ProjectionIssue>,
    ) -> Option<LiteratureSearchResult> {
        let id = fields.text("id").filter(|value| !value.trim().is_empty())?;
        let title = fields.text("title");
        if title.is_none() {
            issues.push(ProjectionIssue {
                record: index,
                field: "title".to_string(),
                selector: specs
                    .get("title")
                    .map(|spec| spec.paths().join(" | "))
                    .unwrap_or_default(),
                problem: "required field matched nothing".to_string(),
            });
        }
        let pdf_url = fields.text("pdf_url");
        let acquisition = if self.manifest.capabilities.resolve_download.is_some() {
            LiteratureAcquisition::Provider
        } else if pdf_url.is_some() {
            LiteratureAcquisition::Direct
        } else {
            LiteratureAcquisition::None
        };
        Some(LiteratureSearchResult {
            id,
            doi: fields.text("doi"),
            title,
            year: fields.int("year"),
            publication_date: fields.text("publication_date"),
            venue: fields.text("venue"),
            citation_count: fields.int("citation_count"),
            is_open_access: fields.boolean("is_open_access").unwrap_or(false),
            pdf_url,
            landing_page_url: fields.text("landing_page_url"),
            image_url: fields.text("image_url"),
            open_access_status: fields.text("open_access_status"),
            license: fields.text("license"),
            authors: fields.text("authors"),
            publisher: fields.text("publisher"),
            language: fields.text("language"),
            file_format: fields.text("file_format"),
            file_size: fields.text("file_size"),
            summary: fields.text("description"),
            subject: None,
            kind: None,
            pages: None,
            recall_score: None,
            acquisition,
        })
    }

    fn select_json(
        &self,
        spec: &FieldSpec,
        item: &Value,
        field_type: FieldType,
        evaluator: &Evaluator,
    ) -> Result<Option<Projected>, String> {
        self.select_projected(spec, field_type, evaluator, |path| {
            evaluator.eval(path, item)
        })
    }

    fn select_input(
        &self,
        spec: &FieldSpec,
        input: &str,
        query: &str,
        limit: usize,
        field_type: FieldType,
        evaluator: &Evaluator,
    ) -> Result<Option<Projected>, String> {
        let raw = match input {
            "query" => Value::String(query.to_string()),
            "limit" => Value::Number(limit.into()),
            // Refused during manifest validation.
            _ => return Err(format!("unknown search input '{input}'")),
        };
        self.finish(spec, raw, field_type, evaluator)
    }

    fn select_html(
        &self,
        spec: &FieldSpec,
        item: &Selection<'_>,
        field_type: FieldType,
        evaluator: &Evaluator,
    ) -> Result<Option<Projected>, String> {
        self.select_projected(spec, field_type, evaluator, |path| {
            let selected = if path == ":scope" {
                item.clone()
            } else {
                let matcher = Matcher::new(path)
                    .map_err(|error| format!("invalid CSS selector: {error:?}"))?;
                item.select_matcher(&matcher)
            };
            if selected.is_empty() {
                return Ok(None);
            }
            if spec.all() {
                let values: Vec<Value> = selected
                    .iter()
                    .filter_map(|element| match spec.attribute() {
                        Some(attribute) => element
                            .attr(attribute)
                            .map(|value| Value::String(value.to_string())),
                        None => {
                            let value = normalize_html_text(&element.text());
                            (!value.is_empty()).then_some(Value::String(value))
                        }
                    })
                    .collect();
                return Ok((!values.is_empty()).then_some(Value::Array(values)));
            }
            let value = match spec.attribute() {
                Some(attribute) => selected.attr(attribute).map(|value| value.to_string()),
                None => {
                    let value = normalize_html_text(&selected.text());
                    (!value.is_empty()).then_some(value)
                }
            };
            Ok(value.map(Value::String))
        })
    }

    /// Try each of the field's selectors in order until one yields a value that
    /// survives the field's own post-processing.
    fn select_projected<F>(
        &self,
        spec: &FieldSpec,
        field_type: FieldType,
        evaluator: &Evaluator,
        mut raw_for_path: F,
    ) -> Result<Option<Projected>, String>
    where
        F: FnMut(&str) -> Result<Option<Value>, String>,
    {
        let mut last_error = None;
        for path in spec.paths() {
            let raw = match raw_for_path(path) {
                Ok(Some(raw)) => raw,
                Ok(None) => continue,
                // A selector that cannot be evaluated is this selector's
                // failure; a later alternative may still resolve.
                Err(problem) => {
                    last_error = Some(format!("{path}: {problem}"));
                    continue;
                }
            };
            match self.finish(spec, raw, field_type, evaluator) {
                Ok(Some(value)) => return Ok(Some(value)),
                Ok(None) => {}
                Err(problem) => last_error = Some(format!("{path}: {problem}")),
            }
        }
        last_error.map_or(Ok(None), Err)
    }

    /// What happens to a value once it has been found: a regular-expression
    /// capture, the field's `then` expression, and the strict type check.
    fn finish(
        &self,
        spec: &FieldSpec,
        mut raw: Value,
        field_type: FieldType,
        evaluator: &Evaluator,
    ) -> Result<Option<Projected>, String> {
        if let Some((pattern, group)) = spec.capture() {
            raw = capture_value(pattern, group, &raw)?;
        }
        if let Some(then) = spec.then() {
            raw = match evaluator.eval(then, &raw)? {
                Some(value) => value,
                None => return Ok(None),
            };
        }
        expr::project(field_type, &raw, self.base_url.as_ref())
            .map(Some)
            .map_err(|error| error.to_string())
    }

    // ── Search, browse ───────────────────────────────────────────────────────

    async fn fetch(
        &self,
        request: PreparedRequest<'_>,
        ready: Option<&str>,
    ) -> anyhow::Result<Vec<u8>> {
        match self
            .browsing
            .get(request.url, &request.headers, ready)
            .await
        {
            Ok(body) => Ok(body),
            Err(error) if error.kind == ProviderHttpErrorKind::RateLimited => {
                anyhow::bail!("{} rate limit reached", self.manifest.name)
            }
            Err(error) => Err(error.into()),
        }
    }

    /// A selector that stopped matching is the service having changed shape
    /// under a manifest that was probed against the old one. It is not fatal —
    /// the other fields are still right — but it is never silent.
    fn warn_unmapped(&self, projection: &Projection) {
        if projection.issues.is_empty() {
            return;
        }
        let mut fields: Vec<&str> = projection
            .issues
            .iter()
            .map(|issue| issue.field.as_str())
            .collect();
        fields.sort_unstable();
        fields.dedup();
        tracing::warn!(
            integration = %self.id,
            records = projection.records_seen,
            unmapped = projection.issues.len(),
            "custom integration could not map fields: {}",
            fields.join(", ")
        );
    }

    async fn run_search(
        &self,
        query: &str,
        limit: usize,
        page: usize,
    ) -> anyhow::Result<Vec<LiteratureSearchResult>> {
        let query = query.trim();
        anyhow::ensure!(
            !query.is_empty(),
            "{} search query cannot be empty",
            self.manifest.name
        );
        let search = self
            .manifest
            .capabilities
            .search
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("{} cannot search", self.manifest.name))?;
        // A service that sizes its own pages is asked in pages of its size.
        let limit = search
            .page_size
            .unwrap_or_else(|| limit.clamp(1, MAX_LIMIT));
        let page = page.max(1);
        anyhow::ensure!(
            page == 1 || search.paged(),
            "{} search has one page: its path names neither {{page}} nor {{offset}}",
            self.manifest.name
        );
        let values = search_values(query, limit, page);
        let body = match search.request() {
            RequestRef::Path(path) => {
                self.fetch(
                    self.request(&substitute(path, &pairs(&values)))?,
                    search.items.as_deref(),
                )
                .await?
            }
            RequestRef::Run(run) => self.output(run, &values, Unset::Refused).await?,
        };
        // A non-paginated response is the only chance to read these records.
        // Keep the request limit for URL substitution and mapped input fields,
        // but only truncate records when another page can be requested. A
        // page the service sized is one page, every record of which is kept.
        let record_limit = (search.paged() && search.page_size.is_none()).then_some(limit);
        let projection = self.project_response(search, &body, query, limit, record_limit)?;
        self.warn_unmapped(&projection);
        Ok(projection.results)
    }

    async fn run_browse(&self, request: &BrowseRequest) -> anyhow::Result<BrowsePage> {
        let name = &self.manifest.name;
        let browse = self
            .manifest
            .capabilities
            .browse
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("{name} does not offer browse"))?;
        let search = self
            .manifest
            .capabilities
            .search
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("{name} cannot search"))?;
        // A service that sizes its own pages is asked in pages of its size.
        let limit = browse
            .page_size
            .unwrap_or_else(|| request.limit.unwrap_or(10).clamp(1, MAX_LIMIT));
        let page = request.page.unwrap_or(1).max(1);
        anyhow::ensure!(
            page == 1 || browse.paged(),
            "{name} listing has one page: its request names neither {{page}} nor {{offset}}"
        );
        let query = request
            .query
            .as_deref()
            .map(str::trim)
            .filter(|query| !query.is_empty());

        let written = browse_parameters(browse, request, query)
            .map_err(|problem| anyhow::anyhow!("{name} browse: {problem}"))?;
        let body = match browse.request() {
            RequestRef::Path(path) => {
                self.fetch(
                    self.request(&browse_path(path, limit, page, &written))?,
                    search.items.as_deref(),
                )
                .await?
            }
            RequestRef::Run(run) => {
                let mut values = search_values(query.unwrap_or(""), limit, page);
                // The keyword is one of what a caller may leave unset.
                if query.is_none() {
                    values.remove(BROWSE_QUERY);
                }
                values.extend(written);
                self.output(run, &values, Unset::LeftOff).await?
            }
        };
        // As for search: an unpaged response is the only chance to read its
        // records, so none is cut at the limit, nor is a page the service sized.
        let record_limit = (browse.paged() && browse.page_size.is_none()).then_some(limit);
        let projection =
            self.project_response(search, &body, query.unwrap_or(""), limit, record_limit)?;
        self.warn_unmapped(&projection);
        let total = match &browse.total {
            Some(expression) => self.total_in(expression, &body)?,
            None => None,
        };
        Ok(BrowsePage {
            results: projection.results,
            total,
        })
    }

    /// How many records match in all, by the manifest's expression. A count
    /// the response does not carry is absent, and logged: the page is still
    /// right. One that is there and is not a count is the service having
    /// changed shape, and is an error rather than a number made up.
    fn total_in(&self, expression: &str, body: &[u8]) -> anyhow::Result<Option<u64>> {
        let value: Value = serde_json::from_slice(body)
            .map_err(|error| anyhow::anyhow!("response is not JSON: {error}"))?;
        let evaluator = Evaluator::new(self.base_url.as_ref());
        match evaluator
            .eval(expression, &value)
            .map_err(|error| anyhow::anyhow!("browse.total: {error}"))?
        {
            None | Some(Value::Null) => {
                tracing::warn!(
                    provider = %self.id,
                    "the listing carried no total where browse.total looks for one"
                );
                Ok(None)
            }
            Some(Value::Number(number)) => number.as_u64().map(Some).ok_or_else(|| {
                anyhow::anyhow!("browse.total yielded {number}, which is not a count")
            }),
            Some(other) => anyhow::bail!(
                "browse.total yielded {}, which is not a count",
                describe_kind(&other)
            ),
        }
    }

    /// One request for what the service suggests, read as `browse.suggest`
    /// says. A suggestion whose value the filter would refuse is left out and
    /// logged: offering it would be offering a choice that then fails.
    async fn run_suggest(&self, filter: &str, text: &str) -> anyhow::Result<Vec<FilterSuggestion>> {
        let name = &self.manifest.name;
        let browse = self
            .manifest
            .capabilities
            .browse
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("{name} does not offer browse"))?;
        let spec = browse
            .filters
            .get(filter)
            .ok_or_else(|| anyhow::anyhow!("'{filter}' is not a filter {name} offers"))?;
        let (Some(request), Some(reading)) = (&spec.suggest, &browse.suggest) else {
            anyhow::bail!("{name}'s filter '{filter}' has no suggestions");
        };
        let text = text.trim();
        anyhow::ensure!(
            text.chars().count() >= MIN_SUGGEST_CHARS,
            "a suggestion needs at least {MIN_SUGGEST_CHARS} characters"
        );

        let values = HashMap::from([
            ("query".to_string(), text.to_string()),
            ("limit".to_string(), MAX_SUGGESTIONS.to_string()),
        ]);
        let body = match request.as_ref() {
            RequestRef::Path(path) => {
                self.fetch(self.request(&substitute(path, &pairs(&values)))?, None)
                    .await?
            }
            RequestRef::Run(run) => self.output(run, &values, Unset::Refused).await?,
        };
        let value: Value = serde_json::from_slice(&body)
            .map_err(|error| anyhow::anyhow!("response is not JSON: {error}"))?;
        let evaluator = Evaluator::new(self.base_url.as_ref());
        let items = records_in(
            &evaluator,
            reading.items.as_deref(),
            &value,
            "suggest.items",
        )?;

        let reserved = browse.reserved(filter);
        let text_of = |expression: &str, item: &Value| -> anyhow::Result<Option<String>> {
            Ok(
                match evaluator
                    .eval(expression, item)
                    .map_err(|error| anyhow::anyhow!("browse.suggest: {error}"))?
                {
                    None | Some(Value::Null) => None,
                    Some(Value::String(text)) => Some(text),
                    Some(Value::Number(number)) => Some(number.to_string()),
                    Some(other) => anyhow::bail!(
                        "browse.suggest yielded {}, where text was expected",
                        describe_kind(&other)
                    ),
                },
            )
        };
        let mut suggestions = Vec::new();
        let mut refused = 0usize;
        for item in items.iter().take(MAX_SUGGESTIONS) {
            let (Some(value), Some(label)) = (
                text_of(&reading.value, item)?,
                text_of(&reading.label, item)?,
            ) else {
                refused += 1;
                continue;
            };
            let Ok(value) = spec.rule().admit(&value, &reserved) else {
                refused += 1;
                continue;
            };
            let hint = match &reading.hint {
                Some(expression) => text_of(expression, item)?,
                None => None,
            };
            suggestions.push(FilterSuggestion { value, label, hint });
        }
        if refused > 0 {
            tracing::warn!(
                provider = %self.id,
                filter,
                refused,
                "suggestions left out: no value or label, or a value the filter would refuse"
            );
        }
        Ok(suggestions)
    }

    // ── Lookup, references ───────────────────────────────────────────────────

    async fn run_lookup(&self, doi: &str) -> anyhow::Result<ProviderWork> {
        let doi = normalize_doi(doi).ok_or_else(|| anyhow::anyhow!("Invalid DOI: {doi}"))?;
        let lookup = self.lookup_capability()?;
        let evaluator = Evaluator::new(self.base_url.as_ref());

        for request in &lookup.paths {
            let body = match request.as_ref() {
                RequestRef::Path(path) => {
                    let request = self.request(&substitute(path, &[("doi", &doi)]))?;
                    match self.browsing.get(request.url, &request.headers, None).await {
                        Ok(body) => body,
                        // "No record under this key" — the next request may
                        // know the work under another.
                        Err(error) if error.kind == ProviderHttpErrorKind::NotFound => continue,
                        Err(error) if error.kind == ProviderHttpErrorKind::RateLimited => {
                            anyhow::bail!("{} rate limit reached", self.manifest.name)
                        }
                        Err(error) => return Err(error.into()),
                    }
                }
                RequestRef::Run(run) => {
                    let values = HashMap::from([("doi".to_string(), doi.clone())]);
                    let printed = self.output(run, &values, Unset::Refused).await?;
                    // A program that prints nothing has no record: its 404.
                    if printed.iter().all(u8::is_ascii_whitespace) {
                        continue;
                    }
                    printed
                }
            };
            let value: Value = serde_json::from_slice(&body)
                .map_err(|error| anyhow::anyhow!("response is not JSON: {error}"))?;
            let record = match &lookup.record {
                Some(expression) => evaluator
                    .eval(expression, &value)
                    .map_err(|error| anyhow::anyhow!("lookup.record: {error}"))?,
                None => Some(value),
            };
            let Some(record) = record else { continue };
            return self.work_from_record(lookup, &record, &evaluator, doi);
        }
        anyhow::bail!("{} has no record for DOI {doi}", self.manifest.name)
    }

    fn work_from_record(
        &self,
        lookup: &LookupCapability,
        record: &Value,
        evaluator: &Evaluator,
        doi: String,
    ) -> anyhow::Result<ProviderWork> {
        let mut issues = Vec::new();
        let mut fields = self.project_fields(
            &lookup.fields,
            lookup_field_type,
            None,
            0,
            &mut issues,
            evaluator,
            |spec, field_type| self.select_json(spec, record, field_type, evaluator),
        );
        // A lookup is one record, and a field that is present but unusable is
        // a record the cache must not store half of.
        if let Some(issue) = issues.first() {
            anyhow::bail!(
                "{} lookup could not read '{}': {}",
                self.manifest.name,
                issue.field,
                issue.problem
            );
        }
        let work_id = fields
            .text("id")
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("{} lookup record has no id", self.manifest.name))?;
        Ok(ProviderWork {
            doi,
            work_id,
            title: fields.text("title"),
            year: fields.int("year"),
            publication_date: fields.text("publication_date"),
            venue: fields.text("venue"),
            citation_count: fields.int("citation_count"),
            external_ids: fields
                .object("external_ids")
                .unwrap_or_default()
                .into_iter()
                .collect(),
            cached_at_ms: now_ms(),
        })
    }

    fn lookup_capability(&self) -> anyhow::Result<&LookupCapability> {
        self.manifest
            .capabilities
            .lookup
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("{} does not offer lookup", self.manifest.name))
    }

    fn references_capability(&self) -> anyhow::Result<&ReferencesCapability> {
        self.manifest
            .capabilities
            .references
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("{} does not offer references", self.manifest.name))
    }

    async fn run_references(&self, doi: &str) -> anyhow::Result<Vec<CitationReference>> {
        let doi = normalize_doi(doi).ok_or_else(|| anyhow::anyhow!("Invalid DOI: {doi}"))?;
        let references = self.references_capability()?;
        let evaluator = Evaluator::new(self.base_url.as_ref());

        let body = match references.request() {
            RequestRef::Path(path) => {
                let work = self
                    .request(&substitute(path, &[("doi", &doi)]))
                    .map(|request| (request.url, request.headers))?;
                self.fetch_raw(work.0, &work.1).await?
            }
            RequestRef::Run(run) => {
                let values = HashMap::from([("doi".to_string(), doi.clone())]);
                self.output(run, &values, Unset::Refused).await?
            }
        };
        let value: Value = serde_json::from_slice(&body)
            .map_err(|error| anyhow::anyhow!("response is not JSON: {error}"))?;
        let identifiers = match evaluator
            .eval(&references.ids, &value)
            .map_err(|error| anyhow::anyhow!("references.ids: {error}"))?
        {
            None => return Ok(Vec::new()),
            Some(Value::Array(items)) => items
                .into_iter()
                .map(|item| match item {
                    Value::String(id) => Ok(id),
                    other => Err(anyhow::anyhow!(
                        "references.ids must yield strings; found {other}"
                    )),
                })
                .collect::<anyhow::Result<Vec<String>>>()?,
            Some(other) => anyhow::bail!("references.ids must yield an array; found {other}"),
        };
        if identifiers.is_empty() {
            return Ok(Vec::new());
        }

        let resolve = &references.resolve;
        let mut cited = Vec::new();
        let mut without_doi = 0usize;
        for chunk in identifiers.chunks(resolve.chunk) {
            let body = match resolve.request() {
                RequestRef::Path(path) => {
                    // Each identifier is encoded; the separator is the
                    // service's OR operator and stays literal.
                    let joined = chunk
                        .iter()
                        .map(|id| urlencoding::encode(id).into_owned())
                        .collect::<Vec<_>>()
                        .join(&resolve.join);
                    let path = path
                        .replace("{ids}", &joined)
                        .replace("{count}", &chunk.len().to_string());
                    let request = self.request(&path).map(|r| (r.url, r.headers))?;
                    self.fetch_raw(request.0, &request.1).await?
                }
                // A program takes the identifiers as they are.
                RequestRef::Run(run) => {
                    let values = HashMap::from([
                        ("ids".to_string(), chunk.join(&resolve.join)),
                        ("count".to_string(), chunk.len().to_string()),
                    ]);
                    self.output(run, &values, Unset::Refused).await?
                }
            };
            let value: Value = serde_json::from_slice(&body)
                .map_err(|error| anyhow::anyhow!("response is not JSON: {error}"))?;
            let records = records_in(
                &evaluator,
                resolve.items.as_deref(),
                &value,
                "references.resolve.items",
            )?;
            for record in &records {
                let found = evaluator
                    .eval(&resolve.doi, record)
                    .map_err(|error| anyhow::anyhow!("references.resolve.doi: {error}"))?;
                match found
                    .as_ref()
                    .and_then(Value::as_str)
                    .and_then(normalize_doi)
                {
                    Some(doi) => {
                        cited.push(self.reference_from_record(resolve, record, &evaluator, doi)?)
                    }
                    None => without_doi += 1,
                }
            }
        }
        if without_doi > 0 {
            // References the provider cannot resolve to a DOI (books, datasets,
            // works without a registered one) can never join a DOI-keyed
            // library, so they are not edges. Counted, not silent.
            tracing::debug!(
                integration = %self.id,
                without_doi,
                "references without a usable DOI left out of the citation graph"
            );
        }
        cited.sort_by(|a, b| a.doi.cmp(&b.doi));
        cited.dedup_by(|a, b| a.doi == b.doi);
        Ok(cited)
    }

    /// One cited work from a resolve record. A field the manifest maps that is
    /// present but unusable is a manifest that does not match the service, and
    /// the cache must not store half a record, so it fails the whole call as a
    /// lookup does; a field that matches nothing is one the service did not
    /// report for this work.
    fn reference_from_record(
        &self,
        resolve: &ReferencesResolve,
        record: &Value,
        evaluator: &Evaluator,
        doi: String,
    ) -> anyhow::Result<CitationReference> {
        let mut issues = Vec::new();
        let mut fields = self.project_fields(
            &resolve.fields,
            reference_field_type,
            None,
            0,
            &mut issues,
            evaluator,
            |spec, field_type| self.select_json(spec, record, field_type, evaluator),
        );
        if let Some(issue) = issues.first() {
            anyhow::bail!(
                "{} references could not read '{}' of {doi}: {}",
                self.manifest.name,
                issue.field,
                issue.problem
            );
        }
        Ok(CitationReference {
            title: fields.text("title"),
            authors: fields.text("authors"),
            year: fields.int("year"),
            venue: fields.text("venue"),
            doi,
        })
    }

    async fn fetch_raw(&self, url: String, headers: &[(&str, String)]) -> anyhow::Result<Vec<u8>> {
        match self.browsing.get(url, headers, None).await {
            Ok(body) => Ok(body),
            Err(error) if error.kind == ProviderHttpErrorKind::RateLimited => {
                anyhow::bail!("{} rate limit reached", self.manifest.name)
            }
            Err(error) => Err(error.into()),
        }
    }

    // ── Download resolution ──────────────────────────────────────────────────

    async fn resolve_manifest_download(
        &self,
        result: &LiteratureSearchResult,
    ) -> anyhow::Result<Option<DownloadPlan>> {
        let Some(resolve) = &self.manifest.capabilities.resolve_download else {
            return Ok(result.pdf_url.as_ref().map(|url| {
                self.browsing.plan(ResolvedLiteratureDownload {
                    url: url.clone(),
                    filename: None,
                })
            }));
        };

        let mut values = result_values(result);
        // Validation holds exactly one of `url` and `run`; a list of URLs is
        // the only output that can be known before every step has run.
        let alternatives = resolve
            .url
            .as_ref()
            .map_or(&[][..], UrlTemplate::alternatives);
        let chooses = resolve.url.as_ref().is_some_and(UrlTemplate::chooses);
        for (index, step) in resolve.steps.iter().enumerate() {
            // A manifest that lists where the file may be needs no more
            // requests once one of those places is known.
            if chooses && writable(alternatives, &values).is_some() {
                break;
            }
            let (body, step_base_url) = match step.request() {
                RequestRef::Path(path) => {
                    let path = substitute_values(path, &values, Substitution::UrlComponent)
                        .map_err(|error| anyhow::anyhow!("resolver step {}: {error}", index + 1))?;
                    let step_base_url = self.resolver_step_base_url(step).map_err(|error| {
                        anyhow::anyhow!("resolver step {} base_url: {error}", index + 1)
                    })?;
                    let step_base = step_base_url.as_str().trim_end_matches('/');
                    let inherit_global = self
                        .base_url
                        .as_ref()
                        .is_some_and(|base_url| step_base_url.origin() == base_url.origin());
                    let request = self.request_against(
                        step_base,
                        &step_base_url,
                        inherit_global,
                        &path,
                        &step.headers,
                        &step.query,
                    )?;
                    let body = self
                        .browsing
                        .get(request.url, &request.headers, None)
                        .await?;
                    (body, Some(step_base_url))
                }
                // A program's relative URLs mean the primary origin's, as a
                // field of a search result's do.
                RequestRef::Run(run) => (
                    self.output(run, &values, Unset::Refused)
                        .await
                        .map_err(|error| anyhow::anyhow!("resolver step {}: {error}", index + 1))?,
                    self.base_url.clone(),
                ),
            };
            let extracted = self
                .extract_step(step, &body, step_base_url.as_ref())
                .map_err(|error| {
                    anyhow::anyhow!("resolver step {} response: {error}", index + 1)
                })?;
            match extracted {
                Extracted::Values(extracted) => values.extend(extracted),
                // The manifest said this absence is the service holding no
                // file, so it is the answer and not a failure to read one.
                Extracted::Unavailable { field } => {
                    tracing::info!(
                        integration = %self.id,
                        result = %result.id,
                        step = index + 1,
                        field = %field,
                        "no file for this result: the field matched nothing and its manifest calls that unavailable"
                    );
                    return Ok(None);
                }
            }
        }

        let filename = resolve
            .filename
            .as_ref()
            .map(|template| substitute_values(template, &values, Substitution::Raw))
            .transpose()
            .map_err(|error| anyhow::anyhow!("resolve_download.filename: {error}"))?
            // The same answer the downloader gives: a name a manifest
            // rendered is written by the same filesystem as any other, and two
            // ideas of what one may contain would differ exactly where a
            // template is long.
            .map(|name| {
                crate::path::sanitize_file_name(&name)
                    .map_err(|error| anyhow::anyhow!("resolve_download.filename: {error}"))
            })
            .transpose()?;
        if let Some(run) = &resolve.run {
            if let Some(filename) = filename {
                values.insert(manifest::RUN_FILENAME.to_string(), filename);
            }
            return self
                .run_plan(run, &values, Unset::Refused)
                .map(|run| Some(DownloadPlan::Run(run)));
        }
        let template = match writable(alternatives, &values) {
            Some(template) => template,
            // One template names the value it lacks when it is written below;
            // several have no single value to name.
            None if !chooses => &alternatives[0],
            None => anyhow::bail!(
                "resolve_download.url: none of its templates can be written from what is known: {}",
                alternatives.join(", ")
            ),
        };
        let rendered = substitute_values(template, &values, Substitution::ExactRawOtherwiseUrl)
            .map_err(|error| anyhow::anyhow!("resolve_download.url: {error}"))?;
        let url = match Url::parse(&rendered) {
            Ok(url) => url,
            Err(_) => self
                .base_url
                .as_ref()
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "resolve_download.url '{rendered}' is relative, and the manifest declares no [http] origin to resolve it against"
                    )
                })?
                .join(&rendered)?,
        };
        anyhow::ensure!(
            matches!(url.scheme(), "http" | "https"),
            "resolved download URL uses unsupported scheme '{}'",
            url.scheme()
        );
        Ok(Some(self.browsing.plan(ResolvedLiteratureDownload {
            url: url.to_string(),
            filename,
        })))
    }

    /// A manifest's run with every value it names written in, but the
    /// directory it writes to, which only the runner knows.
    ///
    /// Each argument is written alone: a value fills the argument its
    /// placeholder is in and cannot become a second one, since no shell ever
    /// splits them. A value that would begin an argument with `-` is refused
    /// rather than passed, because the program would read it as an option the
    /// author never wrote. A secret is the user's own value, so it is passed
    /// as it is.
    fn run_plan(
        &self,
        run: &RunSpec,
        values: &HashMap<String, String>,
        unset: Unset,
    ) -> anyhow::Result<ProgramRun> {
        let mut secrets = Vec::new();
        let mut args = Vec::with_capacity(run.args.len());
        for (index, arg) in run.args.iter().enumerate() {
            let label = format!("run.args[{index}]");
            match arg {
                RunArg::Template(template) => {
                    if unset == Unset::LeftOff && says_nothing(&[template], values) {
                        continue;
                    }
                    args.push(write_arg(&label, template, values, unset, &run.program)?);
                }
                RunArg::Group(group) => {
                    let members: Vec<&String> = group.iter().collect();
                    if unset == Unset::LeftOff && says_nothing(&members, values) {
                        continue;
                    }
                    for (member, template) in group.iter().enumerate() {
                        let label = format!("{label}[{member}]");
                        args.push(write_arg(&label, template, values, unset, &run.program)?);
                    }
                }
                RunArg::Secret(secret) => {
                    let value = self
                        .param_value(&ParamValue::Secret(secret.clone()))
                        .map_err(|error| anyhow::anyhow!("{label}: {error}"))?
                        .map(|(value, _)| value)
                        .ok_or_else(|| {
                            anyhow::anyhow!("{label}: secret '{}' has no value", secret.secret)
                        })?;
                    secrets.push(value.clone());
                    args.push(ProgramArg(vec![value]));
                }
            }
        }
        let mut env = Vec::with_capacity(run.env.len());
        for (name, value) in &run.env {
            let Some((value, secret)) = self
                .param_value(value)
                .map_err(|error| anyhow::anyhow!("run.env.{name}: {error}"))?
            else {
                continue;
            };
            if secret {
                secrets.push(value.clone());
            }
            env.push((name.clone(), value));
        }
        Ok(ProgramRun {
            program: run.program.clone(),
            args,
            env,
            secrets,
        })
    }

    fn extract_step(
        &self,
        step: &ResolverStep,
        body: &[u8],
        base_url: Option<&Url>,
    ) -> anyhow::Result<Extracted> {
        // `absolute_url` resolves against the step's own base: a relative URL
        // in a response from another origin means *that* origin.
        let evaluator = Evaluator::new(base_url);
        match step.response_format {
            ResponseFormat::Json => {
                let value: Value = serde_json::from_slice(body)
                    .map_err(|error| anyhow::anyhow!("response is not JSON: {error}"))?;
                step_values(step, |spec| {
                    self.select_json(spec, &value, FieldType::Text, &evaluator)
                })
            }
            ResponseFormat::Html => {
                let html = std::str::from_utf8(body)
                    .map_err(|error| anyhow::anyhow!("response is not UTF-8 HTML: {error}"))?;
                let document = Document::from(html);
                let root = Selection::from(document.root());
                step_values(step, |spec| {
                    self.select_html(spec, &root, FieldType::Text, &evaluator)
                })
            }
        }
    }

    // ── Requests ─────────────────────────────────────────────────────────────

    /// Assemble one request against the primary origin: the URL with its
    /// declared query parameters, the headers, and a copy of the URL with
    /// secrets removed for display.
    fn request<'a>(&'a self, path: &str) -> anyhow::Result<PreparedRequest<'a>> {
        let (Some(base), Some(base_url)) = (&self.base, &self.base_url) else {
            anyhow::bail!("path '{path}' has no origin to go to: the manifest declares no [http]");
        };
        self.request_against(base, base_url, true, path, &EMPTY_PARAMS, &EMPTY_PARAMS)
    }

    fn resolver_step_base_url(&self, step: &ResolverStep) -> anyhow::Result<Url> {
        let base = step
            .base_url
            .as_deref()
            .or(self
                .manifest
                .http
                .as_ref()
                .map(|http| http.base_url.as_str()))
            .ok_or_else(|| {
                anyhow::anyhow!("the step names no base_url and the manifest declares no [http]")
            })?;
        Url::parse(base).map_err(Into::into)
    }

    /// The value of one declared parameter, and whether it is a secret.
    /// `None` is an optional secret nobody has set: the parameter is left off
    /// the request rather than sent empty.
    fn param_value(&self, value: &ParamValue) -> anyhow::Result<Option<(String, bool)>> {
        match value {
            ParamValue::Literal(value) => Ok(Some((value.clone(), false))),
            ParamValue::Secret(secret) => {
                match self
                    .secrets
                    .get(&secret.secret)
                    .filter(|value| !value.trim().is_empty())
                {
                    Some(value) => Ok(Some((value.trim().to_string(), true))),
                    None if secret.optional => Ok(None),
                    None => anyhow::bail!(
                        "secret '{}' has no value; set it in Integrations",
                        secret.secret
                    ),
                }
            }
        }
    }

    /// What a request declared as a run prints, as the response a path
    /// would answer: held to the same size and time a response is.
    async fn output(
        &self,
        run: &RunSpec,
        values: &HashMap<String, String>,
        unset: Unset,
    ) -> anyhow::Result<Vec<u8>> {
        let plan = self.run_plan(run, values, unset)?;
        // Its own working directory, so a program that leaves files behind
        // leaves them nowhere anyone looks.
        let directory = tempfile::tempdir()?;
        crate::program::run(
            &plan,
            directory.path(),
            &self.allowed_programs,
            crate::program::Stdout::Keep {
                max_bytes: crate::network::MAX_RESPONSE_BYTES,
            },
            Some(crate::network::REQUEST_TIMEOUT),
        )
        .await
        .map_err(|error| anyhow::anyhow!(self.redact_error(error)))
    }

    /// A run as a probe shows it in place of a URL: its program and its
    /// arguments, with every secret removed.
    fn shown(&self, run: &RunSpec, values: &HashMap<String, String>) -> String {
        match self.run_plan(run, values, Unset::Refused) {
            Ok(plan) => {
                let mut shown = plan.program.clone();
                for arg in &plan.args {
                    shown.push(' ');
                    shown.push_str(&arg.write("{output_dir}"));
                }
                self.redact_error(shown)
            }
            Err(_) => run.program.clone(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn request_against<'a>(
        &'a self,
        base: &str,
        base_url: &Url,
        inherit_global: bool,
        path: &str,
        step_headers: &'a BTreeMap<String, ParamValue>,
        step_query: &'a BTreeMap<String, ParamValue>,
    ) -> anyhow::Result<PreparedRequest<'a>> {
        let mut url = Url::parse(&format!("{base}{path}"))?;
        anyhow::ensure!(
            url.origin() == base_url.origin(),
            "path '{path}' would send the request to {} instead of {}",
            url.origin().ascii_serialization(),
            base_url.origin().ascii_serialization()
        );

        let (global_headers, global_query) = match (inherit_global, &self.manifest.http) {
            (true, Some(http)) => (&http.headers, &http.query),
            _ => (&EMPTY_PARAMS, &EMPTY_PARAMS),
        };

        // A step's header or parameter of the same name replaces the primary
        // one rather than being sent beside it.
        let mut header_params: Vec<(&'a str, &'a ParamValue)> = Vec::new();
        for (name, value) in global_headers.iter().chain(step_headers) {
            match header_params
                .iter_mut()
                .find(|(existing, _)| existing.eq_ignore_ascii_case(name))
            {
                Some(slot) => *slot = (name.as_str(), value),
                None => header_params.push((name.as_str(), value)),
            }
        }
        let mut headers: Vec<(&'a str, String)> = Vec::new();
        for (name, value) in header_params {
            if let Some((value, _)) = self.param_value(value)? {
                headers.push((name, value));
            }
        }

        let mut query_params: Vec<(&'a str, &'a ParamValue)> = Vec::new();
        for (name, value) in global_query.iter().chain(step_query) {
            match query_params
                .iter_mut()
                .find(|(existing, _)| *existing == name.as_str())
            {
                Some(slot) => slot.1 = value,
                None => query_params.push((name.as_str(), value)),
            }
        }
        let mut secret_names: Vec<&str> = Vec::new();
        for (name, value) in query_params {
            if let Some((value, secret)) = self.param_value(value)? {
                url.query_pairs_mut().append_pair(name, &value);
                if secret {
                    secret_names.push(name);
                }
            }
        }

        let mut redacted = url.clone();
        if !secret_names.is_empty() {
            let pairs: Vec<(String, String)> = url
                .query_pairs()
                .map(|(name, value)| {
                    let value = match secret_names.contains(&name.as_ref()) {
                        true => "***".to_string(),
                        false => value.into_owned(),
                    };
                    (name.into_owned(), value)
                })
                .collect();
            redacted.query_pairs_mut().clear().extend_pairs(pairs);
        }

        Ok(PreparedRequest {
            url: url.to_string(),
            redacted_url: redacted.to_string(),
            headers,
        })
    }
}

static EMPTY_PARAMS: BTreeMap<String, ParamValue> = BTreeMap::new();

/// What one resolver step's response came to.
enum Extracted {
    Values(HashMap<String, String>),
    /// A field the manifest marks `missing = "unavailable"` matched nothing:
    /// the service has no file for this result.
    Unavailable {
        field: String,
    },
}

/// Every field of a step, read by `select`. Each must match. One that does not
/// is an error naming it — unless the manifest says its absence means the
/// result has no file, which only a selector finding nothing can mean: a value
/// that is found and does not fit has already failed in `select`.
///
/// Every field is read before an absence is believed, so a response that is
/// also wrong about another field is reported as wrong rather than as empty.
fn step_values(
    step: &ResolverStep,
    mut select: impl FnMut(&FieldSpec) -> Result<Option<Projected>, String>,
) -> anyhow::Result<Extracted> {
    let mut values = HashMap::new();
    let mut unavailable = None;
    for (name, spec) in &step.fields {
        match select(spec).map_err(|error| anyhow::anyhow!("field '{name}': {error}"))? {
            Some(projected) => {
                values.insert(name.clone(), projected_string(projected));
            }
            None if spec.missing() == Missing::Unavailable => {
                unavailable.get_or_insert_with(|| name.clone());
            }
            None => anyhow::bail!("field '{name}' matched nothing"),
        }
    }
    Ok(match unavailable {
        Some(field) => Extracted::Unavailable { field },
        None => Extracted::Values(values),
    })
}

/// The records a response holds: the array `expression` selects, or the body
/// itself when it is the array.
fn records_in(
    evaluator: &Evaluator,
    expression: Option<&str>,
    body: &Value,
    label: &str,
) -> anyhow::Result<Vec<Value>> {
    let found = match expression {
        Some(expression) => evaluator
            .eval(expression, body)
            .map_err(|error| anyhow::anyhow!("{label}: {error}"))?
            .ok_or_else(|| {
                anyhow::anyhow!("{label} expression '{expression}' matched nothing in the response")
            })?,
        None => body.clone(),
    };
    match found {
        Value::Array(items) => Ok(items),
        other => anyhow::bail!(
            "{label} must select an array; found {}",
            describe_kind(&other)
        ),
    }
}

/// What a browse request writes into its path: each placeholder that has a
/// value, and that value. A filter the path names is written under its own
/// name; the rest are joined under `{filters}`.
///
/// Everything a caller may vary was declared by the manifest, so everything
/// else is refused by name — a filter that is not declared, an option that is
/// not one of the declared ones, a bound the filter does not offer.
fn browse_parameters(
    browse: &BrowseCapability,
    request: &BrowseRequest,
    query: Option<&str>,
) -> Result<Vec<(String, String)>, String> {
    let mut written = Vec::new();

    if let Some(unknown) = request
        .filters
        .keys()
        .chain(request.modes.keys())
        .find(|name| !browse.filters.contains_key(*name))
    {
        return Err(format!("'{unknown}' is not a filter this provider offers"));
    }
    // Declaration order, so the request a set of filters makes does not depend
    // on the order they were set in.
    let mut joined = Vec::new();
    for (name, spec) in &browse.filters {
        let clauses = filter_clauses(browse, name, spec, request)?;
        if !browse.names(name) {
            joined.extend(clauses);
            continue;
        }
        if browse.spreads(name) {
            written.extend(clauses.into_iter().map(|clause| (name.clone(), clause)));
            continue;
        }
        match clauses.as_slice() {
            [] => {}
            [one] => written.push((name.clone(), one.clone())),
            // Validation refuses a repeating mode on such a filter.
            _ => return Err(format!("filter '{name}' is written as one value")),
        }
    }
    if browse.spreads(BROWSE_FILTERS) {
        written.extend(
            joined
                .into_iter()
                .map(|clause| (BROWSE_FILTERS.to_string(), clause)),
        );
    } else if !joined.is_empty() {
        written.push((
            BROWSE_FILTERS.to_string(),
            joined.join(&browse.filter_separator),
        ));
    }

    match (
        &browse.sort,
        request.sort.as_deref().filter(|s| !s.is_empty()),
    ) {
        (Some(sort), chosen) => {
            let fallback = match (query, &sort.keyword_default) {
                (Some(_), Some(keyword_default)) => keyword_default,
                _ => &sort.default,
            };
            let chosen = chosen.unwrap_or(fallback);
            if !sort.options.iter().any(|(value, _)| value == chosen) {
                return Err(format!("'{chosen}' is not a sort option"));
            }
            written.push((BROWSE_SORT.to_string(), chosen.to_string()));
        }
        (None, Some(_)) => return Err("this provider does not offer a sort".to_string()),
        (None, None) => {}
    }

    match query {
        Some(_) if !browse.names(BROWSE_QUERY) => {
            return Err("this provider's listing takes no keyword".to_string())
        }
        Some(query) => written.push((BROWSE_QUERY.to_string(), query.to_string())),
        None if browse.query_required => {
            return Err("this provider's listing needs a keyword".to_string())
        }
        None => {}
    }
    Ok(written)
}

/// The clauses one filter writes for a request: none when it is not set.
///
/// One path for every filter: admit each value by the filter's rule, combine
/// them as its mode says, write the clause. Filters differ only in
/// `ValueRule::admit`.
fn filter_clauses(
    browse: &BrowseCapability,
    name: &str,
    spec: &FilterSpec,
    request: &BrowseRequest,
) -> Result<Vec<String>, String> {
    let Some(value) = request.filters.get(name) else {
        return Ok(Vec::new());
    };
    let reserved = browse.reserved(name);
    let rule = spec.rule();
    let raw = value.values();
    if rule == ValueRule::Toggle {
        return match raw.as_slice() {
            [] | ["false"] => Ok(Vec::new()),
            [one] => {
                rule.admit(one, &reserved)
                    .map_err(|problem| format!("filter '{name}' {problem}"))?;
                Ok(vec![spec.clause.clone()])
            }
            _ => Err(format!("filter '{name}' is on or off")),
        };
    }
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    if raw.len() > MAX_FILTER_VALUES {
        return Err(format!(
            "filter '{name}' takes at most {MAX_FILTER_VALUES} values; got {}",
            raw.len()
        ));
    }
    let admitted = raw
        .iter()
        .map(|one| rule.admit(one, &reserved))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|problem| format!("filter '{name}' {problem}"))?;

    let chosen = request.modes.get(name).or_else(|| spec.modes.first());
    let Some(chosen) = chosen else {
        // No modes: the filter takes one value, written as it is.
        if admitted.len() > 1 {
            return Err(format!("filter '{name}' takes one value"));
        }
        return Ok(vec![spec.clause.replace("{value}", &admitted[0])]);
    };
    if !spec.modes.contains(chosen) {
        return Err(format!("'{chosen}' is not a mode of filter '{name}'"));
    }
    let mode = browse
        .modes
        .get(chosen)
        .ok_or_else(|| format!("mode '{chosen}' is not declared"))?;
    let values: Vec<String> = admitted.iter().map(|one| mode.write(one)).collect();
    Ok(match &mode.join {
        Some(join) => vec![spec.clause.replace("{value}", &values.join(join))],
        None => values
            .iter()
            .map(|one| spec.clause.replace("{value}", one))
            .collect(),
    })
}

/// The path of one listing request: the template with what the request set.
///
/// A query parameter none of whose placeholders has a value is left off, so a
/// filter that is not set sends nothing; one where some have a value is
/// written with the others empty, which is how a range in one parameter reads
/// when only one end is given (`year=2016-`). Values are percent-encoded here,
/// as in [`substitute`].
///
/// A parameter that is a placeholder by itself (`&{filters}`) is written as
/// parameters: each value written to that placeholder is one, its name and
/// value split at its first `=` and each encoded, so `contentRating[]=safe`
/// stays a parameter named `contentRating[]` rather than becoming a word.
fn browse_path(template: &str, limit: usize, page: usize, written: &[(String, String)]) -> String {
    let paging = [
        ("limit", limit.to_string()),
        ("page", page.to_string()),
        ("offset", ((page - 1) * limit).to_string()),
    ];
    let value_of = |name: &str| {
        paging
            .iter()
            .find(|(known, _)| *known == name)
            .map(|(_, value)| value.as_str())
            .or_else(|| {
                written
                    .iter()
                    .find(|(known, _)| known == name)
                    .map(|(_, value)| value.as_str())
            })
    };
    let fill = |part: &str| {
        let mut out = String::new();
        let mut rest = part;
        while let Some((before, after)) = rest.split_once('{') {
            out.push_str(before);
            let Some((name, tail)) = after.split_once('}') else {
                // Validation refuses an unclosed brace; write it as it is.
                out.push('{');
                rest = after;
                continue;
            };
            out.push_str(&urlencoding::encode(value_of(name).unwrap_or_default()));
            rest = tail;
        }
        out.push_str(rest);
        out
    };

    let spread = |name: &str| {
        written
            .iter()
            .filter(|(known, _)| known == name)
            .map(|(_, clause)| match clause.split_once('=') {
                Some((key, value)) => format!(
                    "{}={}",
                    urlencoding::encode(key),
                    urlencoding::encode(value)
                ),
                None => urlencoding::encode(clause).into_owned(),
            })
            .collect::<Vec<_>>()
            .join("&")
    };

    let (before_query, parameters) = query_parts(template);
    let kept: Vec<String> = parameters
        .into_iter()
        .filter(|parameter| {
            let names = placeholders(parameter);
            names.is_empty() || names.iter().any(|name| value_of(name).is_some())
        })
        .map(|parameter| match placeholders(parameter).as_slice() {
            [name] if parameter == format!("{{{name}}}") => spread(name),
            _ => fill(parameter),
        })
        .collect();
    let mut path = fill(before_query);
    if !kept.is_empty() {
        path.push('?');
        path.push_str(&kept.join("&"));
    }
    path
}

fn note_missing_id(index: usize, issues: &mut Vec<ProjectionIssue>) {
    issues.push(ProjectionIssue {
        record: index,
        field: "id".to_string(),
        selector: String::new(),
        problem: "record skipped: without an id it cannot be identified or downloaded".to_string(),
    });
}

fn normalize_html_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn capture_value(pattern: &str, group: usize, raw: &Value) -> Result<Value, String> {
    let text = raw
        .as_str()
        .ok_or_else(|| "regular-expression capture requires text".to_string())?;
    let regex = regex::Regex::new(pattern)
        .map_err(|error| format!("invalid regular expression: {error}"))?;
    let captured = regex
        .captures(text)
        .and_then(|captures| captures.get(group))
        .map(|capture| capture.as_str().trim().to_string())
        .filter(|capture| !capture.is_empty())
        .ok_or_else(|| format!("capture group {group} matched nothing"))?;
    Ok(Value::String(captured))
}

fn projected_string(value: Projected) -> String {
    match value {
        Projected::Text(value) => value,
        Projected::Integer(value) => value.to_string(),
        Projected::Boolean(value) => value.to_string(),
        Projected::Object(value) => Value::Object(value).to_string(),
    }
}

fn result_values(result: &LiteratureSearchResult) -> HashMap<String, String> {
    let mut values = HashMap::from([
        ("id".to_string(), result.id.clone()),
        (
            "is_open_access".to_string(),
            result.is_open_access.to_string(),
        ),
    ]);
    for (name, value) in [
        ("doi", &result.doi),
        ("title", &result.title),
        ("publication_date", &result.publication_date),
        ("venue", &result.venue),
        ("pdf_url", &result.pdf_url),
        ("landing_page_url", &result.landing_page_url),
        ("description", &result.summary),
        ("image_url", &result.image_url),
        ("open_access_status", &result.open_access_status),
        ("license", &result.license),
        ("authors", &result.authors),
        ("publisher", &result.publisher),
        ("language", &result.language),
        ("file_format", &result.file_format),
        ("file_size", &result.file_size),
    ] {
        if let Some(value) = value {
            values.insert(name.to_string(), value.clone());
        }
    }
    if let Some(year) = result.year {
        values.insert("year".to_string(), year.to_string());
    }
    // A count the provider did not report is left out, so a step that asks
    // for it is told it is missing rather than that it is zero.
    if let Some(count) = result.citation_count {
        values.insert("citation_count".to_string(), count.to_string());
    }
    values
}

/// The first template every placeholder of which has a value.
fn writable<'a>(templates: &'a [String], values: &HashMap<String, String>) -> Option<&'a String> {
    templates.iter().find(|template| {
        template
            .split('{')
            .skip(1)
            .filter_map(|after| after.split_once('}'))
            .all(|(name, _)| values.contains_key(name))
    })
}

#[derive(Clone, Copy)]
enum Substitution {
    UrlComponent,
    Raw,
    ExactRawOtherwiseUrl,
}

fn substitute_values(
    template: &str,
    values: &HashMap<String, String>,
    mode: Substitution,
) -> Result<String, String> {
    if let Some(name) = matches!(mode, Substitution::ExactRawOtherwiseUrl)
        .then(|| {
            template
                .strip_prefix('{')
                .and_then(|value| value.strip_suffix('}'))
        })
        .flatten()
        .filter(|_| template.chars().filter(|c| *c == '{').count() == 1)
        .filter(|_| template.chars().filter(|c| *c == '}').count() == 1)
    {
        return values
            .get(name)
            .cloned()
            .ok_or_else(|| format!("required value '{name}' is missing"));
    }

    let encode = matches!(
        mode,
        Substitution::UrlComponent | Substitution::ExactRawOtherwiseUrl
    );
    let mut out = String::new();
    let mut rest = template;
    while let Some((prefix, after)) = rest.split_once('{') {
        out.push_str(prefix);
        let (name, tail) = after
            .split_once('}')
            .ok_or_else(|| "unclosed '{' in template".to_string())?;
        let value = values
            .get(name)
            .ok_or_else(|| format!("required value '{name}' is missing"))?;
        if encode {
            out.push_str(&urlencoding::encode(value));
        } else {
            out.push_str(value);
        }
        rest = tail;
    }
    out.push_str(rest);
    Ok(out)
}

/// Header names borrow from the manifest rather than being cloned: the
/// manifest outlives every request built from it, and `ProviderHttpClient`
/// takes its header names by reference.
struct PreparedRequest<'a> {
    url: String,
    redacted_url: String,
    headers: Vec<(&'a str, String)>,
}

struct Projection {
    records_seen: usize,
    results: Vec<LiteratureSearchResult>,
    issues: Vec<ProjectionIssue>,
    /// Fields read from the response that no record had.
    unfound: Vec<String>,
}

/// How many records each field was found in.
#[derive(Default)]
struct Found(HashMap<String, usize>);

impl Found {
    fn note(&mut self, fields: &Fields) {
        for field in fields.0.keys() {
            *self.0.entry(field.clone()).or_default() += 1;
        }
    }

    /// The fields read from the response (not a search input) that none of
    /// `records` had. Not a fault, since a field may be one most records
    /// lack, but where a page shows a field the response does not hold, this
    /// is how it is told.
    fn unfound(&self, specs: &BTreeMap<String, FieldSpec>, records: usize) -> Vec<String> {
        if records == 0 {
            return Vec::new();
        }
        specs
            .iter()
            .filter(|(field, spec)| spec.input().is_none() && !self.0.contains_key(*field))
            .map(|(field, _)| field.clone())
            .collect()
    }
}

/// The projected values of one record, by field name, taken out as they are
/// used.
struct Fields(HashMap<String, Projected>);

impl Fields {
    fn text(&mut self, field: &str) -> Option<String> {
        match self.0.remove(field) {
            Some(Projected::Text(value)) => Some(value),
            _ => None,
        }
    }

    fn int(&mut self, field: &str) -> Option<i64> {
        match self.0.remove(field) {
            Some(Projected::Integer(value)) => Some(value),
            _ => None,
        }
    }

    fn boolean(&mut self, field: &str) -> Option<bool> {
        match self.0.remove(field) {
            Some(Projected::Boolean(value)) => Some(value),
            _ => None,
        }
    }

    fn object(&mut self, field: &str) -> Option<serde_json::Map<String, Value>> {
        match self.0.remove(field) {
            Some(Projected::Object(value)) => Some(value),
            _ => None,
        }
    }
}

/// One field of one record that could not be mapped.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectionIssue {
    /// Index of the record in the response, so a user can find it in the raw
    /// body shown beside the report.
    pub record: usize,
    pub field: String,
    pub selector: String,
    pub problem: String,
}

/// What one run of a capability produced, for the user to check before
/// enabling the integration.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProbeReport {
    pub id: String,
    pub capability: String,
    /// The URL that was requested, with secret parameter values replaced.
    pub request_url: String,
    /// The first [`PROBE_BODY_CHARS`] characters of the response.
    pub raw_response: String,
    pub results: Vec<LiteratureSearchResult>,
    pub issues: Vec<ProjectionIssue>,
    /// Fields the manifest reads that no result had: evidence, not a fault,
    /// as a field most records lack may be absent from a few.
    #[serde(default)]
    pub unfound: Vec<String>,
    pub ok: bool,
    pub error: Option<String>,
}

impl ProbeReport {
    fn failed(id: &str, capability: &str, request_url: String, error: String) -> Self {
        Self {
            id: id.to_string(),
            capability: capability.to_string(),
            request_url,
            raw_response: String::new(),
            results: Vec::new(),
            issues: Vec::new(),
            unfound: Vec::new(),
            ok: false,
            error: Some(error),
        }
    }
}

#[async_trait]
impl LiteratureSource for CustomSource {
    fn id(&self) -> &str {
        &self.id
    }

    fn name(&self) -> &str {
        &self.display_name
    }

    fn manifest(&self) -> Option<&Manifest> {
        Some(&self.manifest)
    }

    fn secret_slots(&self) -> Vec<SecretSlot> {
        self.secret_slots.clone()
    }

    fn base_url(&self) -> &str {
        self.manifest
            .http
            .as_ref()
            .map_or("", |http| http.base_url.as_str())
    }

    fn capabilities(&self) -> ProviderCapabilities {
        let capabilities = &self.manifest.capabilities;
        ProviderCapabilities {
            paged_search: capabilities
                .search
                .as_ref()
                .is_some_and(SearchCapability::paged),
            browse: capabilities.browse.as_ref().map(BrowseCapability::controls),
            lookup: capabilities.lookup.is_some(),
            references: capabilities.references.is_some(),
            resolve_download: capabilities.resolve_download.is_some(),
            mirrored: false,
            search_page_size: capabilities
                .search
                .as_ref()
                .and_then(|search| search.page_size),
            browse_page_size: capabilities
                .browse
                .as_ref()
                .and_then(|browse| browse.page_size),
            feed_reads_all_pages_first: self.manifest.feed.read_all_pages_on_first_use,
            through_browser: self.manifest.transport() == Transport::Browser,
        }
    }

    async fn search(
        &self,
        query: &str,
        limit: usize,
        page: usize,
    ) -> anyhow::Result<Vec<LiteratureSearchResult>> {
        self.run_search(query, limit, page).await
    }

    async fn browse(&self, request: &BrowseRequest) -> anyhow::Result<BrowsePage> {
        self.run_browse(request).await
    }

    fn check_browse(&self, request: &BrowseRequest) -> anyhow::Result<()> {
        let name = &self.manifest.name;
        let browse = self
            .manifest
            .capabilities
            .browse
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("{name} does not offer browse"))?;
        let query = request
            .query
            .as_deref()
            .map(str::trim)
            .filter(|query| !query.is_empty());
        browse_parameters(browse, request, query)
            .map(|_| ())
            .map_err(|problem| anyhow::anyhow!("{name} browse: {problem}"))
    }

    async fn suggest(&self, filter: &str, text: &str) -> anyhow::Result<Vec<FilterSuggestion>> {
        self.run_suggest(filter, text).await
    }

    async fn lookup(&self, doi: &str) -> anyhow::Result<ProviderWork> {
        self.run_lookup(doi).await
    }

    /// The works the work identified by `doi` references. **DOI in, DOI-keyed
    /// works out**: callers identify a work by its DOI and receive each cited
    /// work under its normalized DOI, so no provider-specific identifier ever
    /// crosses this boundary and the citation-graph storage stays decoupled
    /// from whichever provider supplies the edges. References the provider
    /// cannot resolve to a DOI are omitted: they can never participate in a
    /// DOI-keyed library join.
    async fn references(&self, doi: &str) -> anyhow::Result<Vec<CitationReference>> {
        self.run_references(doi).await
    }

    async fn resolve_download(
        &self,
        result: &LiteratureSearchResult,
    ) -> anyhow::Result<Option<DownloadPlan>> {
        self.resolve_manifest_download(result).await
    }

    async fn status(&self, enabled: bool) -> anyhow::Result<IntegrationStatus> {
        let status_of = |state: IntegrationState, message: String| IntegrationStatus {
            id: self.id.clone(),
            enabled,
            state,
            message,
            version: None,
        };

        let Some(health) = &self.manifest.capabilities.health else {
            return Ok(status_of(
                IntegrationState::Ready,
                format!(
                    "{} declares no health check, so it is used without probing.",
                    self.manifest.name
                ),
            ));
        };

        // Probed whether or not the integration is enabled: the settings form
        // asks this *before* enabling, so a short-circuit on `enabled` would
        // answer "disabled" and the integration could never be switched on.
        let path = match health.request() {
            RequestRef::Path(path) => path,
            // A program that runs to success is a service that answers; what
            // it printed is not read.
            RequestRef::Run(run) => {
                return Ok(
                    match self.output(run, &HashMap::new(), Unset::Refused).await {
                        Ok(_) => status_of(
                            IntegrationState::Ready,
                            format!("{} answers.", self.manifest.name),
                        ),
                        Err(error) => status_of(IntegrationState::RemoteApiDown, error.to_string()),
                    },
                )
            }
        };
        let request = self.request(path)?;
        match self.browsing.reachable(request.url, &request.headers).await {
            Ok(_) => Ok(status_of(
                IntegrationState::Ready,
                format!("{} is reachable.", self.manifest.name),
            )),
            Err(error) if error.kind == ProviderHttpErrorKind::RateLimited => Ok(status_of(
                IntegrationState::RateLimited,
                format!(
                    "{} is reachable, but the rate limit is currently reached.",
                    self.manifest.name
                ),
            )),
            Err(error) => Ok(status_of(
                IntegrationState::RemoteApiDown,
                self.redact_error(error.to_string()),
            )),
        }
    }
}

/// What a run does with an argument whose placeholder has no value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Unset {
    /// Every value is known, so one that is not is the manifest asking for
    /// something no result has: an error.
    Refused,
    /// Browse, where a caller may leave a value unset: an argument, or a group
    /// of them, none of whose placeholders has a value is left off whole, and
    /// one where some have a value is written with the others empty, as a
    /// query parameter is.
    LeftOff,
}

/// Whether every placeholder in these arguments is one with no value. An
/// argument with no placeholder at all says something: itself.
fn says_nothing(templates: &[&String], values: &HashMap<String, String>) -> bool {
    let names: Vec<&str> = templates
        .iter()
        .flat_map(|template| placeholders(template))
        .collect();
    !names.is_empty() && names.iter().all(|name| !values.contains_key(*name))
}

/// One template argument, written in the pieces around its `{output_dir}`s.
fn write_arg(
    label: &str,
    template: &str,
    values: &HashMap<String, String>,
    unset: Unset,
    program: &str,
) -> anyhow::Result<ProgramArg> {
    let marker = format!("{{{}}}", manifest::RUN_OUTPUT_DIR);
    let pieces = template
        .split(marker.as_str())
        .map(|piece| match unset {
            Unset::Refused => substitute_values(piece, values, Substitution::Raw),
            Unset::LeftOff => Ok(substitute_known(piece, values)),
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| anyhow::anyhow!("{label}: {error}"))?;
    let starts_with_value = template.starts_with('{') && !template.starts_with(&marker);
    if starts_with_value && pieces[0].starts_with('-') {
        anyhow::bail!(
            "{label}: the value written there starts with '-', which {program} would read as an option"
        );
    }
    Ok(ProgramArg(pieces))
}

/// `template` with each known placeholder written in and each unknown one
/// written empty.
fn substitute_known(template: &str, values: &HashMap<String, String>) -> String {
    let mut out = String::new();
    let mut rest = template;
    while let Some((before, after)) = rest.split_once('{') {
        out.push_str(before);
        let Some((name, tail)) = after.split_once('}') else {
            // Validation refuses an unclosed brace; write it as it is.
            out.push('{');
            rest = after;
            continue;
        };
        out.push_str(values.get(name).map(String::as_str).unwrap_or_default());
        rest = tail;
    }
    out.push_str(rest);
    out
}

/// What a search request's placeholders stand for.
fn search_values(query: &str, limit: usize, page: usize) -> HashMap<String, String> {
    HashMap::from([
        ("query".to_string(), query.to_string()),
        ("limit".to_string(), limit.to_string()),
        ("page".to_string(), page.to_string()),
        ("offset".to_string(), ((page - 1) * limit).to_string()),
    ])
}

/// Values as the pairs [`substitute`] takes.
fn pairs(values: &HashMap<String, String>) -> Vec<(&str, &str)> {
    values
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect()
}

/// Replace `{name}` placeholders with percent-encoded values.
///
/// The engine encodes, never the manifest author: a template says *where* a
/// value goes and the substitution decides *how*, so no manifest can produce a
/// malformed or injected query by forgetting to escape one. Placeholders the
/// capability does not supply are refused when the manifest is validated, so
/// anything left unreplaced here is a literal brace the service asked for.
fn substitute(template: &str, values: &[(&str, &str)]) -> String {
    let mut out = template.to_string();
    for (name, value) in values {
        out = out.replace(&format!("{{{name}}}"), &urlencoding::encode(value));
    }
    out
}

fn describe_kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "a boolean",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "an array",
        Value::Object(_) => "an object",
    }
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests;

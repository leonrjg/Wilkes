//! Fetching a file named by a URL into a library root, and running a program
//! a manifest names into a directory of its own.
//!
//! Lives in core rather than in the MCP server because there are now two
//! callers — the `download` tool an agent drives, and the HTTP route Underdog
//! drives when a learner admits a catalogue candidate — and a second
//! downloader would be a second set of answers to *may this URL be fetched*,
//! *where may it land*, and *is this already here*.

use crate::http_history::LoggedRequest;
use crate::types::{DownloadPlan, ProgramRun};
use std::path::{Path, PathBuf};

use crate::path as wilkes_path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

#[derive(Clone, Debug, Deserialize)]
pub struct DownloadParams {
    pub url: String,
    #[serde(default)]
    pub filename: Option<String>,
}

/// How far a download has got.
///
/// `total_bytes` is what the server said it was sending, and its absence is
/// ordinary rather than exceptional — a chunked response has no length until
/// it ends. A consumer that assumed a total would show a progress bar that
/// never fills for exactly the downloads that take longest.
#[derive(Clone, Debug, Serialize)]
pub struct DownloadProgress {
    pub url: String,
    /// The name the bytes are being saved under, once it is known.
    pub filename: String,
    pub received_bytes: u64,
    pub total_bytes: Option<u64>,
    /// True on the last report, whatever the total turned out to be.
    pub done: bool,
}

/// One progress report per this many bytes. A 40 MB textbook is then about
/// 160 reports: enough for a bar that moves, few enough that the reporting is
/// not itself the work.
const PROGRESS_STRIDE: u64 = 256 * 1024;

/// Reports without waiting to be heard.
///
/// `try_send` rather than `send().await`: progress is lossy by nature, and a
/// consumer that stopped draining must slow nothing down — least of all a
/// download it is no longer watching. The caller learns the outcome from the
/// return value, so a dropped report costs nothing that matters.
fn report(progress: Option<&mpsc::Sender<DownloadProgress>>, update: DownloadProgress) {
    if let Some(tx) = progress {
        let _ = tx.try_send(update);
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct DownloadResponse {
    pub path: String,
    pub bytes: usize,
    /// True when the exact content was already in the root under some other
    /// name. Nothing is written in that case; the existing path is returned.
    pub already_present: bool,
}

fn display_path(path: &Path) -> String {
    path.display().to_string()
}

/// The extension for a content type, for the cases a library actually serves.
///
/// Deliberately a short closed list rather than a mime database: an unknown
/// type is reported, not guessed at, because a wrong extension produces a file
/// that fails later and further away.
fn extension_for_mime(mime: &str) -> Option<&'static str> {
    match mime {
        "application/pdf" => Some("pdf"),
        "application/epub+zip" => Some("epub"),
        "text/plain" => Some("txt"),
        "text/markdown" => Some("md"),
        "text/html" => Some("html"),
        "application/json" => Some("json"),
        "application/zip" => Some("zip"),
        "application/msword" => Some("doc"),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => Some("docx"),
        _ => None,
    }
}

/// Provenance the shadow-library mirrors stamp into the names they serve.
///
/// These are not part of the work: they name the site the bytes came through,
/// and they follow the file into the library, into the index, and into every
/// citation made of it. They come off where the name is chosen — which is also
/// where the name is measured, and the longest of these is a fifth of what a
/// filesystem allows.
///
/// Written in the form comparison sees: lowercase, and with the typographic
/// apostrophe folded to the ASCII one, because a name carries whichever of the
/// two the mirror happened to use.
const STRIPPED_NAME_MARKERS: [&str; 4] = ["anna's archive", "z-library.sk", "1lib.sk", "z-lib.sk"];

/// The comparison form of a character: one character in, one character out, so
/// an offset into the normalized name is an offset into the name itself.
fn folded(character: char) -> char {
    match character {
        '\u{2019}' => '\'',
        other => other.to_ascii_lowercase(),
    }
}

/// Removes [`STRIPPED_NAME_MARKERS`] from a name, extension untouched.
///
/// Only the stem is searched and rewritten: a marker sits in the title, and
/// tidying the separators it leaves behind would eat the `.pdf` if the
/// extension were part of what is being trimmed.
///
/// A stem that *is* nothing but a marker is left alone. Stripping it would
/// leave the file named by its extension alone, which is less use than the
/// name it came with — there is nothing else here to call it.
fn strip_source_markers(name: &str) -> String {
    let suffix = Path::new(name)
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| format!(".{extension}"))
        .unwrap_or_default();
    let stem: Vec<char> = name
        .strip_suffix(suffix.as_str())
        .unwrap_or(name)
        .chars()
        .collect();
    let normalized: Vec<char> = stem.iter().copied().map(folded).collect();
    let mut keep = vec![true; stem.len()];
    for marker in STRIPPED_NAME_MARKERS {
        let needle: Vec<char> = marker.chars().collect();
        if needle.len() > normalized.len() {
            continue;
        }
        for start in 0..=normalized.len() - needle.len() {
            if normalized[start..start + needle.len()] == needle[..] {
                keep[start..start + needle.len()].fill(false);
            }
        }
    }
    if keep.iter().all(|kept| *kept) {
        return name.to_string();
    }
    let stripped: String = stem
        .iter()
        .zip(&keep)
        .filter(|(_, kept)| **kept)
        .map(|(character, _)| *character)
        .collect();
    let tidied = tidy_separators(&stripped);
    if tidied.is_empty() {
        return name.to_string();
    }
    format!("{tidied}{suffix}")
}

/// Closes the gap a removed marker leaves: the run of spaces and dashes that
/// used to join it to the rest of the name, at either end and in the middle.
fn tidy_separators(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|character: char| {
            character.is_whitespace()
                || matches!(
                    character,
                    '-' | '_' | '\u{2013}' | '\u{2014}' | ',' | ';' | '.'
                )
        })
        .to_string()
}

/// The name a download is saved under, once the server has said what it sent.
///
/// A URL whose last path segment carries no extension leaves a file that
/// nothing downstream can type: LibreTexts serves whole books from
/// `.../download/<id>/pdf`, which yields a file literally named `pdf`, and an
/// importer that reads the kind off the name then refuses it. When the name
/// has no extension, one is taken from what the server said it was sending.
///
/// A name taken from the URL can also carry something that only *looks* like
/// an extension: arXiv serves `.../pdf/2101.00001`, whose "extension" is
/// `00001`. So for a URL-derived name, an extension that disagrees with a
/// content type we can name is kept as part of the stem and the real one is
/// appended — `2101.00001.pdf`. A name the caller chose is theirs and is only
/// completed when it has no extension at all.
fn name_from_content_type(
    target: PathBuf,
    named_by_caller: bool,
    content_type: Option<&str>,
    disposition_extension: Option<&str>,
) -> Result<PathBuf, String> {
    if target.extension().is_none() {
        if let Some(extension) = disposition_extension {
            return Ok(target.with_extension(extension));
        }
    }
    let Some(mime) = content_type else {
        return Ok(target);
    };
    match target.extension() {
        None => {
            let Some(extension) = extension_for_mime(mime) else {
                return Err(format!(
                    "Download has no file extension and its content type {mime:?} is not one \
                     we can name; pass an explicit filename."
                ));
            };
            Ok(target.with_extension(extension))
        }
        Some(_) if named_by_caller => Ok(target),
        Some(current) => match extension_for_mime(mime) {
            Some(extension) if !current.to_string_lossy().eq_ignore_ascii_case(extension) => {
                let mut name = target.as_os_str().to_owned();
                name.push(".");
                name.push(extension);
                Ok(PathBuf::from(name))
            }
            _ => Ok(target),
        },
    }
}

fn content_disposition_extension(value: &str) -> Option<String> {
    let parameters: Vec<(&str, &str)> = value
        .split(';')
        .skip(1)
        .filter_map(|part| part.trim().split_once('='))
        .collect();
    let encoded = parameters
        .iter()
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("filename*"))
        .and_then(|(_, raw)| {
            let (charset, rest) = raw.trim().trim_matches('"').split_once('\'')?;
            let (_, encoded) = rest.split_once('\'')?;
            charset.eq_ignore_ascii_case("utf-8").then_some(encoded)
        })
        .and_then(|encoded| urlencoding::decode(encoded).ok())
        .map(|value| value.into_owned());
    let plain = parameters
        .iter()
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("filename"))
        .map(|(_, raw)| raw.trim().trim_matches('"').to_string());
    let filename = encoded.or(plain).filter(|value| !value.is_empty())?;
    let extension = Path::new(&filename).extension()?.to_str()?;
    (!extension.is_empty()
        && extension.chars().count() <= 16
        && extension
            .chars()
            .all(|character| character.is_ascii_alphanumeric()))
    .then(|| extension.to_ascii_lowercase())
}

/// Why a download failed, with the HTTP status the server refused it with
/// when that is why: a caller can tell a site that will not let this client
/// in from everything else without reading the message.
#[derive(Clone, Debug, PartialEq)]
pub struct DownloadError {
    pub message: String,
    pub status: Option<u16>,
}

impl DownloadError {
    /// The server refused this client access (HTTP 401 or 403), as a site does
    /// that serves the same address to a signed-in browser.
    pub fn access_refused(&self) -> bool {
        matches!(self.status, Some(401 | 403))
    }
}

impl std::fmt::Display for DownloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<String> for DownloadError {
    fn from(message: String) -> Self {
        Self {
            message,
            status: None,
        }
    }
}

impl From<&str> for DownloadError {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

impl From<DownloadError> for String {
    fn from(error: DownloadError) -> Self {
        error.message
    }
}

/// Download with the caller's per-file size limit, checked against both the
/// advertised Content-Length and the actual bytes received.
pub async fn download_to_root(
    root: &Path,
    params: DownloadParams,
    progress: Option<mpsc::Sender<DownloadProgress>>,
    max_download_bytes: u64,
) -> Result<DownloadResponse, DownloadError> {
    if max_download_bytes == 0 {
        return Err(DownloadError::from(
            "Maximum download size must be greater than zero.",
        ));
    }
    if !root.is_dir() {
        let message = format!("Current Wilkes root does not exist: {}", root.display());
        tracing::warn!("download refused: {message}");
        return Err(DownloadError::from(message));
    }
    let requested_url = params.url.trim().to_string();
    let url = reqwest::Url::parse(&requested_url).map_err(|error| {
        tracing::warn!(url = %requested_url, "download refused: invalid URL: {error}");
        format!("Invalid download URL: {error}")
    })?;
    if !matches!(url.scheme(), "http" | "https") {
        tracing::warn!(url = %url, scheme = url.scheme(), "download refused: unsupported scheme");
        return Err(DownloadError::from(
            "Download URL must use HTTP or HTTPS.".to_string(),
        ));
    }
    let named_by_caller = params.filename.is_some();
    if let Some(name) = params.filename.as_deref() {
        // A caller that passed a path did not mean a name, and guessing which
        // part of it they meant is worse than saying so.
        let path = Path::new(name);
        if path.components().count() != 1
            || !matches!(
                path.components().next(),
                Some(std::path::Component::Normal(_))
            )
        {
            tracing::warn!(
                filename = name,
                "download refused: filename is not a single name"
            );
            return Err(DownloadError::from(
                "filename must be a single file name without directories.".to_string(),
            ));
        }
    }
    let filename = params
        .filename
        .or_else(|| {
            url.path_segments()
                .and_then(|mut segments| segments.next_back())
                .filter(|name| !name.is_empty())
                // The escapes belong to the URL, not to the name. Kept, they
                // triple the length of a long title against a limit counted in
                // bytes, and they hide a marker inside its own `%20`s.
                .map(|name| match urlencoding::decode(name) {
                    Ok(decoded) => decoded.into_owned(),
                    Err(error) => {
                        tracing::warn!(
                            segment = name,
                            "download filename is not valid percent-encoded UTF-8, \
                             using it as it stands: {error}"
                        );
                        name.to_string()
                    }
                })
        })
        // Leave an origin URL unnamed until the response says what it sent.
        // Inventing PDF here would misname an EPUB whose final URL has no path.
        .unwrap_or_else(|| "download".to_string());
    // Sanitized before the join, not after: a name decoded out of a URL can
    // hold a separator of its own (`%2F` in a doi), and joining that to the
    // root would make the last component the whole name Wilkes thinks it saved.
    let named =
        wilkes_path::sanitize_file_name(&strip_source_markers(&filename)).map_err(|error| {
            tracing::warn!(filename, "download refused: {error}");
            format!("Download filename is unusable: {error}")
        })?;
    let target = root.join(&named);

    tracing::info!(url = %url, root = %root.display(), "download started");
    let response = reqwest::Client::new()
        .get(url.clone())
        .logged_send("Download")
        .await
        .map_err(|error| {
            tracing::warn!(url = %url, "download failed before any bytes: {error}");
            format!(
                "Download failed: {}",
                crate::network::request_error_message(&error)
            )
        })?
        .error_for_status()
        .map_err(|error| {
            tracing::warn!(url = %url, "download refused by the server: {error}");
            DownloadError {
                message: format!(
                    "Download failed: {}",
                    crate::network::request_error_message(&error)
                ),
                status: error.status().map(|status| status.as_u16()),
            }
        })?;
    let total_bytes = response.content_length();
    if total_bytes.is_some_and(|length| length > max_download_bytes) {
        tracing::warn!(
            url = %url,
            advertised = total_bytes,
            "download refused: over the size limit before reading"
        );
        return Err(DownloadError::from(format!(
            "Download exceeds the {} MB limit.",
            max_download_bytes as f64 / 1_000_000.0
        )));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(';').next().unwrap_or(value).trim().to_string());
    let disposition_extension = response
        .headers()
        .get(reqwest::header::CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())
        .and_then(content_disposition_extension);
    let target = name_from_content_type(
        target,
        named_by_caller,
        content_type.as_deref(),
        disposition_extension.as_deref(),
    )?;
    // Again, because the extension settled above was appended to a name that
    // may already have been at the limit. Idempotent on everything else.
    let chosen = target
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or(named);
    let safe = wilkes_path::sanitize_file_name(&chosen).map_err(|error| {
        tracing::warn!(filename = chosen, "download refused: {error}");
        format!("Download filename is unusable: {error}")
    })?;
    if safe != filename {
        tracing::info!(from = filename, to = safe, "download filename sanitized");
    }
    // The sanitizer leaves no separator and no `..`, so anything still not a
    // single plain name is one of the few that survive it whole — `.` among
    // them — and is refused rather than joined to the root.
    let safe_path = Path::new(&safe);
    if safe_path.components().count() != 1
        || !matches!(
            safe_path.components().next(),
            Some(std::path::Component::Normal(_))
        )
    {
        tracing::warn!(
            filename = safe,
            "download refused: filename is not a single name"
        );
        return Err(DownloadError::from(
            "filename must be a single file name without directories.".to_string(),
        ));
    }
    let target = root.join(safe_path);

    // Read the body a chunk at a time rather than in one `bytes()` call. Two
    // reasons, and only one of them is the progress bar: a body that lied about
    // its length, or never declared one, is now refused at the moment it
    // crosses the limit instead of after it has all arrived. Each chunk goes
    // to a file of its own outside the root, so no download is ever held
    // whole in memory; the file is gone however this ends.
    let saved_as = safe;
    let mut response = response;
    let staged = tempfile::NamedTempFile::new().map_err(|error| {
        tracing::warn!(url = %url, "download could not be staged: {error}");
        format!("Cannot prepare a file for the download: {error}")
    })?;
    let mut staged_file = staged.as_file();
    let mut received: u64 = 0;
    let mut next_report: u64 = PROGRESS_STRIDE;
    report(
        progress.as_ref(),
        DownloadProgress {
            url: requested_url.clone(),
            filename: saved_as.clone(),
            received_bytes: 0,
            total_bytes,
            done: false,
        },
    );
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(error) => {
                tracing::warn!(
                    url = %url,
                    received,
                    "download failed after {received} bytes: {error}"
                );
                return Err(DownloadError::from(format!(
                    "Failed to read download: {}",
                    crate::network::request_error_message(&error)
                )));
            }
        };
        received += chunk.len() as u64;
        if received > max_download_bytes {
            tracing::warn!(url = %url, received, "download refused: over the size limit while reading");
            return Err(DownloadError::from(format!(
                "Download exceeds the {} MB limit.",
                max_download_bytes as f64 / 1_000_000.0
            )));
        }
        std::io::Write::write_all(&mut staged_file, &chunk).map_err(|error| {
            tracing::warn!(url = %url, received, "download could not be staged: {error}");
            format!("Failed to write the download: {error}")
        })?;
        if received >= next_report {
            report(
                progress.as_ref(),
                DownloadProgress {
                    url: requested_url.clone(),
                    filename: saved_as.clone(),
                    received_bytes: received,
                    total_bytes,
                    done: false,
                },
            );
            next_report = received + PROGRESS_STRIDE;
        }
    }
    report(
        progress.as_ref(),
        DownloadProgress {
            url: requested_url.clone(),
            filename: saved_as,
            received_bytes: received,
            // Whatever the server claimed, this is what arrived, and the last
            // report is the one a bar settles on.
            total_bytes: Some(received),
            done: true,
        },
    );
    store_in_root(root, &target, staged.path(), url.as_str())
        .await
        .map_err(DownloadError::from)
}

/// Copy the file at `file` to `target` under `root`, unless its content is
/// already there.
///
/// The rules every file that reaches a root keeps, fetched, written by a
/// program, or downloaded in the browser: the user's file is never
/// overwritten, and content already in the root under any name is reported
/// where it is rather than written twice. A different file already holding
/// the name leaves this one to the first free numbered name beside it —
/// `paper (2).pdf` — as a browser does. `source` says in the log where the
/// bytes came from.
///
/// The file is read a buffer at a time, never whole: what reaches a root can
/// be larger than there is memory to hold it. Every buffer is awaited, so
/// dropping the returned future stops a copy within one buffer, and a copy
/// stopped partway leaves nothing behind.
pub async fn store_in_root(
    root: &Path,
    target: &Path,
    file: &Path,
    source: &str,
) -> Result<DownloadResponse, String> {
    let mut content = Content::of(file).await?;
    let bytes = usize::try_from(content.len)
        .map_err(|_| format!("{} is too large to store", file.display()))?;
    // Same content under the same name is a no-op, not a clash: a caller that
    // fetches the same record twice — an acquisition retried after the import
    // failed, say — would otherwise leave a numbered copy per attempt.
    let existing_len = match tokio::fs::metadata(target).await {
        Ok(metadata) => Some(metadata.len()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("Failed to inspect {}: {error}", target.display())),
    };
    if let Some(existing_len) = existing_len {
        if content.is_in(target, existing_len).await? {
            tracing::info!(
                source = %source,
                path = %target.display(),
                bytes,
                "download already present under the same name; nothing written"
            );
            return Ok(DownloadResponse {
                path: display_path(target),
                bytes,
                already_present: true,
            });
        }
    }
    if let Some(existing) = find_file_with_content(root, target, &mut content).await? {
        tracing::info!(
            source = %source,
            path = %existing.display(),
            bytes,
            "download already present under another name; nothing written"
        );
        return Ok(DownloadResponse {
            path: display_path(&existing),
            bytes,
            already_present: true,
        });
    }
    let target = write_new(target, file).await?;
    tracing::info!(
        source = %source,
        path = %target.display(),
        bytes,
        "download saved"
    );
    Ok(DownloadResponse {
        path: display_path(&target),
        bytes,
        already_present: false,
    })
}

/// How much of a file is read at a time to hash it or copy it.
const BUFFER_BYTES: usize = 1024 * 1024;

/// A file on its way into a root. Its size is known at once; its SHA-256 is
/// computed the first time a file of the same size turns up, and then kept,
/// so a file with nothing of its size in the root is never hashed at all.
pub(crate) struct Content<'a> {
    path: &'a Path,
    len: u64,
    digest: Option<[u8; 32]>,
}

impl<'a> Content<'a> {
    pub(crate) async fn of(path: &'a Path) -> Result<Self, String> {
        let len = tokio::fs::metadata(path)
            .await
            .map_err(|error| format!("Failed to inspect {}: {error}", path.display()))?
            .len();
        Ok(Self {
            path,
            len,
            digest: None,
        })
    }

    async fn digest(&mut self) -> Result<[u8; 32], String> {
        if let Some(digest) = self.digest {
            return Ok(digest);
        }
        let digest = file_digest(self.path).await?;
        self.digest = Some(digest);
        Ok(digest)
    }

    /// Whether `other`, which is `other_len` bytes long, holds exactly this
    /// content.
    async fn is_in(&mut self, other: &Path, other_len: u64) -> Result<bool, String> {
        Ok(other_len == self.len && file_digest(other).await? == self.digest().await?)
    }
}

/// The SHA-256 of the file at `path`, read a buffer at a time.
async fn file_digest(path: &Path) -> Result<[u8; 32], String> {
    use tokio::io::AsyncReadExt;
    let read_error = |error: std::io::Error| format!("Failed to read {}: {error}", path.display());
    let mut file = tokio::fs::File::open(path).await.map_err(read_error)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; BUFFER_BYTES];
    loop {
        let read = match file.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(read_error(error)),
        };
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize().into())
}

/// The `n`th name for `target`: itself, then `name (2)`, `name (3)`…
fn numbered(target: &Path, n: u32) -> PathBuf {
    if n == 1 {
        return target.to_path_buf();
    }
    let stem = target
        .file_stem()
        .map_or_else(String::new, |stem| stem.to_string_lossy().into_owned());
    let extension = target
        .extension()
        .map(|extension| format!(".{}", extension.to_string_lossy()))
        .unwrap_or_default();
    target.with_file_name(format!("{stem} ({n}){extension}"))
}

/// A file being written into a root, removed when dropped unless it was
/// finished. A partial file is no file: it would be found by name later, and
/// its name would no longer be free. Dropping is how a cancelled copy ends,
/// so this is the one place that cleans up after one, however it stopped.
struct PartialFile {
    path: PathBuf,
    file: Option<tokio::fs::File>,
}

impl PartialFile {
    fn file(&mut self) -> &mut tokio::fs::File {
        self.file
            .as_mut()
            .expect("a partial file holds its handle until it is finished")
    }

    /// Keep the file: everything is written and flushed.
    fn finish(mut self) -> PathBuf {
        self.file = None;
        std::mem::take(&mut self.path)
    }
}

impl Drop for PartialFile {
    fn drop(&mut self) {
        // A finished file has given its handle and its path away.
        if self.file.take().is_none() {
            return;
        }
        if let Err(error) = std::fs::remove_file(&self.path) {
            tracing::warn!(
                path = %self.path.display(),
                "a partly saved download could not be removed: {error}"
            );
        }
    }
}

/// Copy the file at `file` under the first of `target`'s numbered names that
/// is free, a buffer at a time, and return the name.
///
/// Free is decided by creating the file, not by looking first: two downloads
/// finishing at once that both looked would both see the same name free, and
/// the second write would replace the first's file. Creating it exclusively
/// gives the name to exactly one of them, and the other moves on.
async fn write_new(target: &Path, file: &Path) -> Result<PathBuf, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let read_error = |error: std::io::Error| format!("Failed to read {}: {error}", file.display());
    let mut source = tokio::fs::File::open(file).await.map_err(read_error)?;
    for n in 1.. {
        let candidate = numbered(target, n);
        // Created here rather than through tokio: a cancellation between the
        // file appearing and its handle arriving would leave a file no guard
        // knows about. Creating one is a single quick call; the copy is what
        // takes time, and every buffer of it is awaited.
        let destination = match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => tokio::fs::File::from_std(file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                tracing::warn!(path = %candidate.display(), "download could not be saved: {error}");
                return Err(format!("Failed to save {}: {error}", candidate.display()));
            }
        };
        let mut partial = PartialFile {
            path: candidate,
            file: Some(destination),
        };
        let save_error = |path: &Path, error: std::io::Error| {
            tracing::warn!(path = %path.display(), "download could not be saved: {error}");
            format!("Failed to save {}: {error}", path.display())
        };
        let mut buffer = vec![0u8; BUFFER_BYTES];
        loop {
            let read = match source.read(&mut buffer).await {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(read_error(error)),
            };
            if let Err(error) = partial.file().write_all(&buffer[..read]).await {
                return Err(save_error(&partial.path, error));
            }
        }
        // A tokio file writes in the background; this is where the last
        // write either lands or reports why it did not.
        if let Err(error) = partial.file().flush().await {
            return Err(save_error(&partial.path, error));
        }
        return Ok(partial.finish());
    }
    unreachable!("some numbered name is free")
}

/// Store a file something else already downloaded — the browser, through its
/// own session — in `root` under `name`, by the rules [`store_in_root`]
/// keeps. The name is made fit for the library as a fetched one is: the
/// mirrors' provenance markers come off and it is cut to what the filesystem
/// allows. `max_bytes` is the caller's size limit, if it has one.
pub async fn store_file_in_root(
    root: &Path,
    file: &Path,
    name: &str,
    max_bytes: Option<u64>,
    source: &str,
) -> Result<DownloadResponse, String> {
    if !root.is_dir() {
        return Err(format!(
            "Current Wilkes root does not exist: {}",
            root.display()
        ));
    }
    let size = tokio::fs::metadata(file)
        .await
        .map_err(|error| format!("Failed to inspect the download: {error}"))?
        .len();
    if let Some(max) = max_bytes.filter(|max| size > *max) {
        return Err(format!(
            "Download exceeds the {} MB limit.",
            max as f64 / 1_000_000.0
        ));
    }
    let named = wilkes_path::sanitize_file_name(&strip_source_markers(name))
        .map_err(|error| format!("Download filename is unusable: {error}"))?;
    store_in_root(root, &root.join(named), file, source).await
}

/// Find an existing regular file with exactly the downloaded content. Size is
/// the cheap prefilter; SHA-256 is only computed for equal-size candidates.
/// Symlinked directories are not followed, keeping the search inside `root`.
pub(crate) async fn find_file_with_content(
    root: &Path,
    target: &Path,
    content: &mut Content<'_>,
) -> Result<Option<PathBuf>, String> {
    let mut directories = vec![root.to_path_buf()];

    while let Some(directory) = directories.pop() {
        let mut entries = tokio::fs::read_dir(&directory)
            .await
            .map_err(|error| format!("Failed to inspect {}: {error}", directory.display()))?;
        while let Some(entry) = entries.next_entry().await.map_err(|error| {
            format!(
                "Failed to inspect an entry in {}: {error}",
                directory.display()
            )
        })? {
            let file_type = entry.file_type().await.map_err(|error| {
                format!("Failed to inspect {}: {error}", entry.path().display())
            })?;
            if file_type.is_dir() {
                directories.push(entry.path());
                continue;
            }
            if !file_type.is_file() || entry.path() == target {
                continue;
            }
            let path = entry.path();
            let metadata = entry
                .metadata()
                .await
                .map_err(|error| format!("Failed to inspect {}: {error}", path.display()))?;
            if content.is_in(&path, metadata.len()).await? {
                return Ok(Some(path));
            }
        }
    }

    Ok(None)
}

/// What acquiring one result put in a root, however its files were made.
#[derive(Clone, Debug, Serialize)]
pub struct AcquiredFiles {
    /// The folder under the root the files are in, when several came back
    /// together. None for one file, which is in the root itself.
    pub folder: Option<String>,
    /// Each file as a download reports it, in path order.
    pub files: Vec<DownloadResponse>,
}

/// Put the files a plan names into `root`.
///
/// The one way a resolved result reaches a root, whichever entrypoint asked
/// and whichever root it named: a library's, or Wilkes's own uploads on the
/// way to an import. A URL is fetched by [`download_to_root`], or by the app's
/// browser for a plan that says so, and stored by [`store_file_in_root`]'s
/// rules as every download is. A program runs
/// in a directory of its own outside `root`, which is how a program's work
/// stays apart from what is already there and is gone however the run ends;
/// what it wrote is then stored in `root` under the rules a download is, one
/// file at a time. Several files go into a folder named `name`.
///
/// `saved_as` is a caller's own choice of name, which wins over the plan's:
/// the name of the one file, or the folder of several.
///
/// A program runs only when it is on `allowed` by exactly the name its
/// manifest uses. Dropping the returned future kills it.
pub(crate) async fn acquire_plan(
    root: &Path,
    plan: DownloadPlan,
    name: &str,
    saved_as: Option<String>,
    allowed: &[String],
    progress: Option<mpsc::Sender<DownloadProgress>>,
    max_download_bytes: u64,
) -> Result<AcquiredFiles, String> {
    match plan {
        DownloadPlan::Fetch(download) => {
            let file = download_to_root(
                root,
                DownloadParams {
                    url: download.url,
                    filename: saved_as.or(download.filename),
                },
                progress,
                max_download_bytes,
            )
            .await?;
            Ok(AcquiredFiles {
                folder: None,
                files: vec![file],
            })
        }
        DownloadPlan::Browser(download) => {
            let browser = crate::browser::installed()
                .ok_or_else(|| crate::browser::BROWSER_UNAVAILABLE.to_string())?;
            let staged = browser.download(&download.url).await?;
            let name = saved_as
                .or(download.filename)
                .unwrap_or_else(|| staged.suggested_name.clone());
            let file = store_file_in_root(
                root,
                staged.file(),
                &name,
                Some(max_download_bytes),
                &download.url,
            )
            .await?;
            Ok(AcquiredFiles {
                folder: None,
                files: vec![file],
            })
        }
        DownloadPlan::Run(run) => run_into_root(root, &run, name, saved_as, allowed).await,
    }
}

async fn run_into_root(
    root: &Path,
    run: &ProgramRun,
    name: &str,
    saved_as: Option<String>,
    allowed: &[String],
) -> Result<AcquiredFiles, String> {
    if !root.is_dir() {
        let message = format!("Current Wilkes root does not exist: {}", root.display());
        tracing::warn!("run refused: {message}");
        return Err(message);
    }
    let workspace = tempfile::Builder::new()
        .prefix("wilkes-run-")
        .tempdir()
        .map_err(|error| format!("Cannot prepare a directory for '{}': {error}", run.program))?;
    crate::program::run(
        run,
        workspace.path(),
        allowed,
        crate::program::Stdout::Discard,
        None,
    )
    .await?;
    let written = files_under(workspace.path())?;
    if written.is_empty() {
        return Err(format!("'{}' finished without writing a file", run.program));
    }
    // Every name is settled before anything is stored, so a run is refused
    // whole rather than after some of its files are in the root.
    let mut named = Vec::with_capacity(written.len());
    for path in &written {
        let file_name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let safe = wilkes_path::sanitize_file_name(&file_name)
            .map_err(|error| format!("'{}' wrote an unusable name: {error}", run.program))?;
        if named.iter().any(|(_, seen)| *seen == safe) {
            return Err(format!(
                "'{}' wrote two files named '{safe}', which cannot both go into one folder",
                run.program
            ));
        }
        named.push((path, safe));
    }
    let (folder, destination) = match named.len() {
        1 => {
            if let Some(saved_as) = &saved_as {
                named[0].1 = wilkes_path::sanitize_file_name(saved_as)?;
            }
            (None, root.to_path_buf())
        }
        _ => {
            let folder = wilkes_path::sanitize_file_name(saved_as.as_deref().unwrap_or(name))?;
            let destination = root.join(&folder);
            tokio::fs::create_dir_all(&destination)
                .await
                .map_err(|error| format!("Cannot create {}: {error}", destination.display()))?;
            (Some(folder), destination)
        }
    };
    let mut files = Vec::with_capacity(named.len());
    for (path, safe) in named {
        files.push(store_in_root(root, &destination.join(safe), path, &run.program).await?);
    }
    tracing::info!(program = %run.program, files = files.len(), "manifest program finished");
    Ok(AcquiredFiles { folder, files })
}

/// Every regular file under `directory`, in path order. A link is refused
/// rather than followed or left out: following it would store a file the
/// program never wrote, and leaving it out would drop part of the answer
/// without saying so.
fn files_under(directory: &Path) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    let mut directories = vec![directory.to_path_buf()];
    while let Some(current) = directories.pop() {
        let entries = std::fs::read_dir(&current)
            .map_err(|error| format!("Failed to inspect {}: {error}", current.display()))?;
        for entry in entries {
            let entry = entry.map_err(|error| {
                format!(
                    "Failed to inspect an entry in {}: {error}",
                    current.display()
                )
            })?;
            let file_type = entry.file_type().map_err(|error| {
                format!("Failed to inspect {}: {error}", entry.path().display())
            })?;
            if file_type.is_dir() {
                directories.push(entry.path());
            } else if file_type.is_file() {
                files.push(entry.path());
            } else {
                return Err(format!(
                    "the program left {}, which is not a regular file",
                    entry.path().display()
                ));
            }
        }
    }
    files.sort();
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    /// A file holding `bytes`, outside any root, as a finished download is.
    fn staged(bytes: &[u8]) -> tempfile::NamedTempFile {
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), bytes).unwrap();
        file
    }

    #[cfg(unix)]
    fn shell_run(script: &str) -> DownloadPlan {
        use crate::types::ProgramArg;
        DownloadPlan::Run(ProgramRun {
            program: "/bin/sh".to_string(),
            args: vec![
                ProgramArg(vec!["-c".to_string()]),
                ProgramArg(vec![script.to_string()]),
                ProgramArg(vec!["sh".to_string()]),
                ProgramArg(vec![String::new(), String::new()]),
            ],
            env: Vec::new(),
            secrets: Vec::new(),
        })
    }

    #[cfg(unix)]
    fn allowed() -> Vec<String> {
        vec!["/bin/sh".to_string()]
    }

    #[cfg(unix)]
    async fn acquire_run(root: &Path, script: &str) -> Result<AcquiredFiles, String> {
        acquire_plan(
            root,
            shell_run(script),
            "Book",
            None,
            &allowed(),
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn several_files_a_program_writes_reach_the_root_in_a_folder_of_their_own() {
        let root = tempdir().unwrap();
        let output = acquire_run(
            root.path(),
            r#"/bin/mkdir -p "$1/vol" && printf a > "$1/vol/1.pdf" && printf b > "$1/2.pdf""#,
        )
        .await
        .unwrap();

        assert_eq!(output.folder.as_deref(), Some("Book"));
        let folder = root.path().join("Book");
        let paths: Vec<&str> = output.files.iter().map(|file| file.path.as_str()).collect();
        // Path order of what the program wrote: "2.pdf" sorts before "vol/".
        assert_eq!(
            paths,
            [
                display_path(&folder.join("2.pdf")),
                display_path(&folder.join("1.pdf")),
            ]
        );
        assert_eq!(std::fs::read(folder.join("1.pdf")).unwrap(), b"a");
        // Nothing of the run's own directory is left in the root.
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn one_file_a_program_writes_is_stored_like_a_download() {
        let root = tempdir().unwrap();
        std::fs::write(root.path().join("old.pdf"), b"same").unwrap();
        std::fs::write(root.path().join("taken.pdf"), b"theirs").unwrap();

        // Content already in the root is reported where it is.
        let output = acquire_run(root.path(), r#"printf same > "$1/new.pdf""#)
            .await
            .unwrap();
        assert_eq!(output.folder, None);
        assert!(output.files[0].already_present);
        assert_eq!(
            output.files[0].path,
            display_path(&root.path().join("old.pdf"))
        );
        assert!(!root.path().join("new.pdf").exists());

        // And the user's file is never overwritten: the new one is numbered.
        let output = acquire_run(root.path(), r#"printf mine > "$1/taken.pdf""#)
            .await
            .unwrap();
        assert_eq!(
            output.files[0].path,
            display_path(&root.path().join("taken (2).pdf"))
        );
        assert_eq!(
            std::fs::read(root.path().join("taken.pdf")).unwrap(),
            b"theirs"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_callers_name_is_the_one_file_or_the_folder_of_several() {
        async fn named(root: &Path, script: &str) -> AcquiredFiles {
            acquire_plan(
                root,
                shell_run(script),
                "Book",
                Some("Chosen.pdf".to_string()),
                &allowed(),
                None,
                1024,
            )
            .await
            .unwrap()
        }
        let one_root = tempdir().unwrap();
        let one = named(one_root.path(), r#"printf a > "$1/x.pdf""#).await;
        assert_eq!(one.folder, None);
        assert_eq!(
            one.files[0].path,
            display_path(&one_root.path().join("Chosen.pdf"))
        );

        let several_root = tempdir().unwrap();
        let several = named(
            several_root.path(),
            r#"printf b > "$1/1.pdf" && printf c > "$1/2.pdf""#,
        )
        .await;
        assert_eq!(several.folder.as_deref(), Some("Chosen.pdf"));
        assert!(several_root
            .path()
            .join("Chosen.pdf")
            .join("2.pdf")
            .exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_run_gets_its_variables_and_its_secrets_never_reach_the_error() {
        let root = tempdir().unwrap();
        let DownloadPlan::Run(mut run) = shell_run(
            r#"printf "$TOKEN" > "$1/x.pdf"; [ "$2" = fail ] && { echo "bad key $TOKEN" >&2; exit 1; }; true"#,
        ) else {
            unreachable!()
        };
        run.env.push(("TOKEN".to_string(), "s3cret".to_string()));
        run.secrets.push("s3cret".to_string());
        let output = acquire_plan(
            root.path(),
            DownloadPlan::Run(run.clone()),
            "Book",
            None,
            &allowed(),
            None,
            1024,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&output.files[0].path).unwrap(), b"s3cret");

        run.args
            .push(crate::types::ProgramArg(vec!["fail".to_string()]));
        let other = tempdir().unwrap();
        let error = acquire_plan(
            other.path(),
            DownloadPlan::Run(run),
            "Book",
            None,
            &allowed(),
            None,
            1024,
        )
        .await
        .unwrap_err();
        assert!(error.contains("bad key ***"), "{error}");
        assert!(!error.contains("s3cret"), "{error}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_not_allowed_by_name_never_starts() {
        let root = tempdir().unwrap();
        let error = acquire_plan(
            root.path(),
            shell_run(r#"printf a > "$1/x.pdf""#),
            "Book",
            None,
            &["sh".to_string()],
            None,
            1024,
        )
        .await
        .unwrap_err();
        assert!(error.contains("'/bin/sh' is not allowed to run"), "{error}");
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_run_says_why_and_leaves_nothing() {
        let root = tempdir().unwrap();
        let error = acquire_run(
            root.path(),
            r#"printf a > "$1/x.pdf"; echo "no such work" >&2; exit 3"#,
        )
        .await
        .unwrap_err();
        assert!(error.contains("no such work"), "{error}");
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_run_is_refused_whole_before_any_file_is_stored() {
        let root = tempdir().unwrap();
        for (script, expected) in [
            ("true", "without writing a file"),
            (r#"/bin/ln -s /etc/hosts "$1/hosts""#, "not a regular file"),
            (
                r#"/bin/mkdir "$1/a" "$1/b" && printf 1 > "$1/a/x.pdf" && printf 2 > "$1/b/x.pdf""#,
                "two files named 'x.pdf'",
            ),
        ] {
            let error = acquire_run(root.path(), script).await.unwrap_err();
            assert!(error.contains(expected), "{script}: {error}");
        }
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }

    /// The download size setting limits what Wilkes fetches itself. A
    /// program has already written its file by the time Wilkes sees it, so
    /// refusing it then would only throw the finished file away.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_s_file_is_stored_whatever_its_size() {
        let root = tempdir().unwrap();
        let output = acquire_plan(
            root.path(),
            shell_run(r#"printf 0123456789 > "$1/x.pdf""#),
            "Book",
            None,
            &allowed(),
            None,
            9,
        )
        .await
        .unwrap();
        assert_eq!(output.files.len(), 1);
        assert_eq!(
            std::fs::read(root.path().join("x.pdf")).unwrap(),
            b"0123456789"
        );
    }

    /// What the server refused is reported; where the request went is not.
    /// A download URL can carry an integration's secret, and the caller
    /// already has the URL it asked for.
    #[tokio::test]
    async fn a_refused_download_does_not_repeat_its_url() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/paper.pdf")
            .match_query(mockito::Matcher::Any)
            .with_status(404)
            .create_async()
            .await;
        let url = format!("{}/paper.pdf?key=s3cret", server.url());

        let error = download_to_root(
            dir.path(),
            DownloadParams {
                url: url.clone(),
                filename: None,
            },
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .unwrap_err();
        mock.assert_async().await;
        assert_eq!(error.status, Some(404));
        assert!(!error.access_refused());
        let error = error.message;
        assert!(error.contains("404"), "{error}");
        assert!(!error.contains(&url), "{error}");
        assert!(!error.contains("s3cret"), "{error}");
        assert!(!error.contains(&server.url()), "{error}");
    }

    /// A site that will not let this client in says so by status, which is
    /// what a caller decides on, not the wording of the message.
    #[tokio::test]
    async fn a_download_refused_access_says_so_by_its_status() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        for status in [401, 403] {
            let route = format!("/{status}.pdf");
            let mock = server
                .mock("GET", route.as_str())
                .with_status(status)
                .create_async()
                .await;
            let error = download_to_root(
                dir.path(),
                DownloadParams {
                    url: format!("{}{route}", server.url()),
                    filename: None,
                },
                None,
                crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
            )
            .await
            .unwrap_err();
            mock.assert_async().await;
            assert_eq!(error.status, Some(status as u16));
            assert!(error.access_refused());
        }
        let refused_before_asking = download_to_root(
            dir.path(),
            DownloadParams {
                url: "ftp://example.test/paper.pdf".to_string(),
                filename: None,
            },
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .unwrap_err();
        assert_eq!(refused_before_asking.status, None);
    }

    #[tokio::test]
    async fn download_rejects_a_filename_with_a_path_in_it() {
        let dir = tempdir().unwrap();
        let traversal = download_to_root(
            dir.path(),
            DownloadParams {
                url: "https://example.test/paper.pdf".to_string(),
                filename: Some("../paper.pdf".to_string()),
            },
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .unwrap_err()
        .message;
        assert!(traversal.contains("single file name"));
        // Refused before anything left the machine: the name is wrong on its
        // own terms and no request could make it right.
        assert!(!dir.path().join("paper.pdf").exists());
    }

    /// A file already there under the same name and holding different content
    /// is a real collision: the existing file survives it, and the download
    /// takes the next free numbered name.
    #[tokio::test]
    async fn a_download_whose_name_is_taken_by_a_different_file_is_numbered() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/paper.pdf")
            .with_status(200)
            .with_body(b"downloaded")
            .create_async()
            .await;

        let existing = dir.path().join("paper.pdf");
        std::fs::write(&existing, b"existing").unwrap();
        let saved = download_to_root(
            dir.path(),
            DownloadParams {
                url: format!("{}/paper.pdf", server.url()),
                filename: Some("paper.pdf".to_string()),
            },
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(saved.path, display_path(&dir.path().join("paper (2).pdf")));
        assert!(!saved.already_present);
        assert_eq!(std::fs::read(&existing).unwrap(), b"existing");
        assert_eq!(
            std::fs::read(dir.path().join("paper (2).pdf")).unwrap(),
            b"downloaded"
        );
        mock.assert_async().await;
    }

    /// Fetching the same record twice is a no-op, not a refusal.
    ///
    /// The live case this comes from: an admission downloaded a book, the
    /// import after it failed, and every retry then died on the leftover file
    /// — a button that could not be pressed a second time until someone
    /// deleted a file by hand.
    #[tokio::test]
    async fn downloading_the_same_content_to_the_same_name_reports_it_as_present() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/paper.pdf")
            .with_status(200)
            .with_body(b"the same bytes")
            .expect(2)
            .create_async()
            .await;
        let params = || DownloadParams {
            url: format!("{}/paper.pdf", server.url()),
            filename: Some("paper.pdf".to_string()),
        };

        let first = download_to_root(
            dir.path(),
            params(),
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .unwrap();
        assert!(!first.already_present);
        let second = download_to_root(
            dir.path(),
            params(),
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .unwrap();
        assert!(second.already_present, "a second fetch is not a collision");
        assert_eq!(second.path, first.path);
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn a_download_reports_its_bytes_as_they_arrive() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        // Larger than one stride, so the middle of the download is reported
        // and not only its two ends.
        let body = vec![b'x'; (PROGRESS_STRIDE * 2 + 1024) as usize];
        let expected = body.len() as u64;
        let _mock = server
            .mock("GET", "/book.pdf")
            .with_status(200)
            .with_body(body)
            .create_async()
            .await;

        let (tx, mut rx) = mpsc::channel(64);
        let response = download_to_root(
            dir.path(),
            DownloadParams {
                url: format!("{}/book.pdf", server.url()),
                filename: Some("book.pdf".to_string()),
            },
            Some(tx),
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .expect("download");
        assert_eq!(response.bytes as u64, expected);

        let mut reports = Vec::new();
        while let Ok(update) = rx.try_recv() {
            reports.push(update);
        }
        assert!(reports.len() >= 3, "expected a middle, got {reports:?}");
        // The first report is sent before any byte has arrived, so a bar can
        // appear at the moment the click happens rather than a stride later.
        assert_eq!(reports[0].received_bytes, 0);
        assert!(!reports[0].done);
        assert!(
            reports
                .windows(2)
                .all(|w| w[0].received_bytes <= w[1].received_bytes),
            "progress must not go backwards: {reports:?}"
        );
        let last = reports.last().expect("a final report");
        assert!(last.done);
        assert_eq!(last.received_bytes, expected);
        // Whatever the server claimed, the last report settles on what arrived.
        assert_eq!(last.total_bytes, Some(expected));
        // The URL is echoed as it was requested, so a caller can match its own
        // request without knowing how the URL parser normalizes.
        assert_eq!(last.url, format!("{}/book.pdf", server.url()));
        assert_eq!(last.filename, "book.pdf");
    }

    #[tokio::test]
    async fn advertised_length_obeys_the_configured_limit_inclusively() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        for (length, accepted) in [(16, true), (17, false)] {
            let name = format!("book-{length}.pdf");
            let route = format!("/{name}");
            let mock = server
                .mock("GET", route.as_str())
                .with_status(200)
                .with_body(vec![b'x'; length])
                .create_async()
                .await;
            let result = download_to_root(
                dir.path(),
                DownloadParams {
                    url: format!("{}{route}", server.url()),
                    filename: Some(name.clone()),
                },
                None,
                16,
            )
            .await;
            if accepted {
                assert_eq!(result.unwrap().bytes, length);
            } else {
                assert_eq!(
                    result.unwrap_err().message,
                    "Download exceeds the 0.000016 MB limit."
                );
                assert!(!dir.path().join(name).exists());
            }
            mock.assert_async().await;
        }
    }

    #[tokio::test]
    async fn a_download_that_outgrows_the_limit_is_refused_while_it_reads() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        // No `Content-Length` to check against: the body is only known to be
        // too big once enough of it has arrived, which is the case that used
        // to be caught after buffering all of it.
        let _mock = server
            .mock("GET", "/huge.pdf")
            .with_status(200)
            .with_chunked_body(|writer| {
                let chunk = vec![b'x'; 1024 * 1024];
                for _ in 0..3 {
                    writer.write_all(&chunk)?;
                }
                Ok(())
            })
            .create_async()
            .await;

        let error = download_to_root(
            dir.path(),
            DownloadParams {
                url: format!("{}/huge.pdf", server.url()),
                filename: Some("huge.pdf".to_string()),
            },
            None,
            1_000_000,
        )
        .await
        .expect_err("a body past the limit must be refused")
        .message;
        assert!(error.contains("exceeds"), "{error}");
        assert!(
            !dir.path().join("huge.pdf").exists(),
            "a refused download must leave nothing behind"
        );
    }

    #[test]
    fn a_content_type_names_a_file_the_url_left_unnamed() {
        // The real case: LibreTexts serves a whole book from `.../<id>/pdf`.
        assert_eq!(extension_for_mime("application/pdf"), Some("pdf"));
        assert_eq!(extension_for_mime("text/markdown"), Some("md"));
        // Unknown types are refused rather than guessed: a wrong extension
        // produces a file that fails somewhere further away.
        assert_eq!(extension_for_mime("application/x-nonsense"), None);
    }

    #[test]
    fn content_disposition_can_supply_the_file_extension() {
        assert_eq!(
            content_disposition_extension("attachment; filename=paper.epub").as_deref(),
            Some("epub")
        );
        assert_eq!(
            content_disposition_extension("attachment; filename=../../paper.PDF").as_deref(),
            Some("pdf")
        );
        assert_eq!(
            content_disposition_extension(
                "attachment; filename=wrong.bin; filename*=UTF-8''research%20paper.epub"
            )
            .as_deref(),
            Some("epub")
        );
        assert_eq!(
            content_disposition_extension("attachment; filename*=utf-8'en'research%20paper.DOCX")
                .as_deref(),
            Some("docx")
        );
        assert!(
            content_disposition_extension("attachment; filename=paper.bad-extension!").is_none()
        );
        assert_eq!(
            name_from_content_type(
                PathBuf::from("download"),
                false,
                Some("application/octet-stream"),
                Some("epub"),
            )
            .unwrap(),
            PathBuf::from("download.epub")
        );
    }

    #[test]
    fn a_url_name_whose_dot_is_not_an_extension_gets_the_served_one_appended() {
        let named = |name: &str, by_caller: bool, mime: Option<&str>| {
            name_from_content_type(PathBuf::from(name), by_caller, mime, None)
                .map(|path| path.to_string_lossy().into_owned())
        };
        // arXiv: `/pdf/2101.00001` is a PDF whose name merely contains a dot.
        assert_eq!(
            named("2101.00001", false, Some("application/pdf")).unwrap(),
            "2101.00001.pdf"
        );
        assert_eq!(
            named("pdf", false, Some("application/pdf")).unwrap(),
            "pdf.pdf"
        );
        // A name that already agrees with what was served is left alone.
        assert_eq!(
            named("Book.PDF", false, Some("application/pdf")).unwrap(),
            "Book.PDF"
        );
        // A type we cannot name says nothing about the extension already there.
        assert_eq!(
            named("paper.pdf", false, Some("application/octet-stream")).unwrap(),
            "paper.pdf"
        );
        assert_eq!(named("paper.pdf", false, None).unwrap(), "paper.pdf");
        // A caller's own name is completed, never second-guessed.
        assert_eq!(
            named("notes.txt", true, Some("text/html")).unwrap(),
            "notes.txt"
        );
        assert_eq!(
            named("notes", true, Some("text/html")).unwrap(),
            "notes.html"
        );
        assert!(named("pdf", false, Some("application/x-nonsense")).is_err());
    }

    #[test]
    fn a_marker_comes_off_the_name_with_the_separator_that_joined_it() {
        assert_eq!(
            strip_source_markers("Wilkes 1992 -- doi 10_1145 -- Anna\u{2019}s Archive.pdf"),
            "Wilkes 1992 -- doi 10_1145.pdf"
        );
        // Whichever apostrophe the mirror used, and whatever it capitalized.
        assert_eq!(
            strip_source_markers("Wilkes 1992 - anna's archive.pdf"),
            "Wilkes 1992.pdf"
        );
        assert_eq!(
            strip_source_markers("Wilkes 1992 (z-library.sk).pdf"),
            "Wilkes 1992 ().pdf"
        );
        assert_eq!(
            strip_source_markers("paper 1lib.sk copy.epub"),
            "paper copy.epub"
        );
        assert_eq!(strip_source_markers("z-lib.sk - paper.pdf"), "paper.pdf");
        // Nothing to strip, nothing touched — including the separators.
        assert_eq!(
            strip_source_markers("Wilkes 1992 -- doi 10_1145 .pdf"),
            "Wilkes 1992 -- doi 10_1145 .pdf"
        );
        // A name that is only a marker keeps it: there is nothing else to
        // call the file.
        assert_eq!(
            strip_source_markers("Anna\u{2019}s Archive.pdf"),
            "Anna\u{2019}s Archive.pdf"
        );
    }

    /// The reported failure, end to end: a percent-encoded shadow-library
    /// segment far past `NAME_MAX`, which used to be fetched in full and then
    /// refused by the filesystem with errno 63.
    #[tokio::test]
    async fn a_url_name_too_long_for_the_filesystem_is_saved_under_one_that_fits() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        let encoded = "Artificial%20Intelligence%20as%20the%20year%202000%20approaches%20--%20\
                       Maurice%20V_%20Wilkes%20--%20Communications%20of%20the%20ACM%2C%20%238%2C%20\
                       35%2C%20pages%2017-23%2C%201992%20aug%2001%20--%20Association%20--%20doi%20\
                       10_1145%2F135226_135237%20--%20f77458432fe5aac0f8d21873befc224e%20--%20\
                       Anna%E2%80%99s%20Archive.pdf";
        let mock = server
            .mock("GET", format!("/{encoded}").as_str())
            .with_status(200)
            .with_header("content-type", "application/pdf")
            .with_body(b"%PDF-1.4")
            .create_async()
            .await;

        let saved = download_to_root(
            dir.path(),
            DownloadParams {
                url: format!("{}/{encoded}", server.url()),
                filename: None,
            },
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .unwrap();
        mock.assert_async().await;

        let name = Path::new(&saved.path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert!(name.len() <= wilkes_path::MAX_FILE_NAME_BYTES, "{name}");
        assert!(name.ends_with(".pdf"), "{name}");
        assert!(
            name.starts_with("Artificial Intelligence as the year 2000"),
            "{name}"
        );
        assert!(!name.to_lowercase().contains("anna"), "{name}");
        assert!(!name.contains('%'), "{name}");
        assert!(Path::new(&saved.path).exists());
    }

    /// A name the caller chose is measured too — it is written by the same
    /// filesystem — and its marker comes off as well.
    #[tokio::test]
    async fn a_caller_name_is_stripped_and_cut_to_fit() {
        let dir = tempdir().unwrap();
        let mut server = mockito::Server::new_async().await;
        let mock = server
            .mock("GET", "/fetch")
            .with_status(200)
            .with_header("content-type", "application/pdf")
            .with_body(b"%PDF-1.4")
            .create_async()
            .await;

        let saved = download_to_root(
            dir.path(),
            DownloadParams {
                url: format!("{}/fetch", server.url()),
                filename: Some(format!("{} -- Anna\u{2019}s Archive.pdf", "é".repeat(200))),
            },
            None,
            crate::types::DEFAULT_MAX_DOWNLOAD_BYTES,
        )
        .await
        .unwrap();
        mock.assert_async().await;

        let name = Path::new(&saved.path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert!(
            name.len() <= wilkes_path::MAX_FILE_NAME_BYTES,
            "{}",
            name.len()
        );
        assert!(name.ends_with(".pdf"), "{name}");
        assert!(!name.to_lowercase().contains("anna"), "{name}");
        assert!(Path::new(&saved.path).exists());
    }

    #[tokio::test]
    async fn a_taken_name_is_numbered_before_its_extension() {
        let root = tempdir().unwrap();
        let paper = root.path().join("paper.epub");
        assert_eq!(write_new(&paper, staged(b"1").path()).await.unwrap(), paper);
        assert_eq!(
            write_new(&paper, staged(b"2").path()).await.unwrap(),
            root.path().join("paper (2).epub")
        );
        assert_eq!(
            write_new(&paper, staged(b"3").path()).await.unwrap(),
            root.path().join("paper (3).epub")
        );
        assert_eq!(std::fs::read(&paper).unwrap(), b"1");
        let readme = root.path().join("README");
        std::fs::write(&readme, b"").unwrap();
        assert_eq!(
            write_new(&readme, staged(b"x").path()).await.unwrap(),
            root.path().join("README (2)")
        );
    }

    /// Different files finishing at once under one name each keep a name of
    /// their own: none replaces another.
    #[test]
    fn downloads_finishing_at_once_under_one_name_all_survive() {
        let root = tempdir().unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let handles: Vec<_> = (0..8u8)
            .map(|i| {
                let root = root.path().to_path_buf();
                let barrier = std::sync::Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    let file = staged(&[i; 64]);
                    tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap()
                        .block_on(store_in_root(
                            &root,
                            &root.join("paper.pdf"),
                            file.path(),
                            "test",
                        ))
                        .unwrap()
                })
            })
            .collect();
        let mut paths: Vec<String> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap().path)
            .collect();
        paths.sort();
        paths.dedup();
        assert_eq!(paths.len(), 8, "{paths:?}");
        let mut contents: Vec<Vec<u8>> = paths
            .iter()
            .map(|path| std::fs::read(path).unwrap())
            .collect();
        contents.sort();
        assert_eq!(contents, (0..8u8).map(|i| vec![i; 64]).collect::<Vec<_>>());
    }

    /// What the browser downloaded is stored by the same rules as a fetch:
    /// a library name, the size limit, and no second copy.
    #[tokio::test]
    async fn a_file_the_browser_downloaded_is_stored_like_a_fetch() {
        let root = tempdir().unwrap();
        let staging = tempdir().unwrap();
        let file = staging.path().join("download");
        std::fs::write(&file, b"%PDF-1.7").unwrap();

        let saved = store_file_in_root(
            root.path(),
            &file,
            "Wilkes 1992 - Anna\u{2019}s Archive.pdf",
            Some(1024),
            "test",
        )
        .await
        .unwrap();
        assert_eq!(
            saved.path,
            display_path(&root.path().join("Wilkes 1992.pdf"))
        );
        assert!(!saved.already_present);

        let again = store_file_in_root(root.path(), &file, "other.pdf", None, "test")
            .await
            .unwrap();
        assert!(again.already_present);
        assert_eq!(again.path, saved.path);

        let error = store_file_in_root(root.path(), &file, "big.pdf", Some(4), "test")
            .await
            .unwrap_err();
        assert!(error.contains("exceeds"), "{error}");
        assert!(!root.path().join("big.pdf").exists());
    }

    #[tokio::test]
    async fn download_content_check_finds_equal_file_under_a_different_name() {
        let dir = tempdir().unwrap();
        let nested = dir.path().join("papers");
        std::fs::create_dir(&nested).unwrap();
        let existing = nested.join("original.pdf");
        std::fs::write(&existing, b"same paper").unwrap();
        std::fs::write(dir.path().join("same-size.pdf"), b"other text").unwrap();

        let file = staged(b"same paper");
        let mut content = Content::of(file.path()).await.unwrap();
        let found =
            find_file_with_content(dir.path(), &dir.path().join("new-name.pdf"), &mut content)
                .await
                .unwrap();

        assert_eq!(found, Some(existing));
    }

    #[tokio::test]
    async fn download_content_check_ignores_target_and_different_content() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("new-name.pdf");
        std::fs::write(&target, b"same paper").unwrap();
        std::fs::write(dir.path().join("other.pdf"), b"other text").unwrap();

        let file = staged(b"same paper");
        let mut content = Content::of(file.path()).await.unwrap();
        let found = find_file_with_content(dir.path(), &target, &mut content)
            .await
            .unwrap();

        assert_eq!(found, None);
    }

    /// A file is hashed only once something in the root is its size: a large
    /// download with no file of its size beside it is read once, to copy it.
    #[tokio::test]
    async fn download_content_check_hashes_only_for_a_file_of_equal_size() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("shorter.pdf"), b"short").unwrap();
        let file = staged(b"same paper");
        let mut content = Content::of(file.path()).await.unwrap();

        let found = find_file_with_content(dir.path(), &dir.path().join("new.pdf"), &mut content)
            .await
            .unwrap();

        assert_eq!(found, None);
        assert_eq!(content.digest, None);
    }

    /// A copy dropped partway takes its partial file with it.
    #[tokio::test]
    async fn a_dropped_copy_leaves_no_partial_file() {
        let root = tempdir().unwrap();
        let target = root.path().join("large.cbz");
        let file = staged(&vec![7u8; BUFFER_BYTES * 4]);
        let mut copy = Box::pin(write_new(&target, file.path()));
        // Poll until the destination exists, which is mid-copy: a copy that
        // has created its file but not yet returned it.
        let mut started = false;
        for _ in 0..10_000 {
            let polled = std::future::poll_fn(|cx| {
                std::task::Poll::Ready(std::future::Future::poll(copy.as_mut(), cx))
            })
            .await;
            if polled.is_ready() {
                break;
            }
            if target.exists() {
                started = true;
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(started, "the copy finished before it could be dropped");
        drop(copy);
        assert!(!target.exists());
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }

    /// Cancelling a store of a file far larger than one buffer ends well
    /// inside the time a cancellation may take.
    #[tokio::test]
    async fn cancelling_a_large_store_ends_at_once_and_leaves_nothing() {
        let root = tempdir().unwrap();
        let target = root.path().join("large.cbz");
        let file = staged(&vec![7u8; BUFFER_BYTES * 64]);
        let path = file.path().to_path_buf();
        let store = {
            let root = root.path().to_path_buf();
            let target = target.clone();
            tokio::spawn(async move { store_in_root(&root, &target, &path, "test").await })
        };
        // The test's runtime has one thread, so the store moves only while
        // this yields: once its file exists, it is mid-copy.
        while !target.exists() {
            assert!(
                !store.is_finished(),
                "the store ended before it began copying"
            );
            tokio::task::yield_now().await;
        }
        let cancelled = std::time::Instant::now();
        store.abort();
        let outcome = store.await;
        assert!(cancelled.elapsed() < std::time::Duration::from_secs(1));
        assert!(outcome.unwrap_err().is_cancelled());
        assert!(!target.exists());
    }

    /// A file larger than one copy buffer arrives whole, byte for byte.
    #[tokio::test]
    async fn a_file_larger_than_the_buffer_is_stored_whole() {
        let root = tempdir().unwrap();
        let bytes: Vec<u8> = (0..BUFFER_BYTES * 2 + 17)
            .map(|i| (i % 251) as u8)
            .collect();
        let file = staged(&bytes);

        let saved = store_in_root(
            root.path(),
            &root.path().join("large.cbz"),
            file.path(),
            "test",
        )
        .await
        .unwrap();

        assert_eq!(saved.bytes, bytes.len());
        assert_eq!(std::fs::read(&saved.path).unwrap(), bytes);
        let again = store_in_root(
            root.path(),
            &root.path().join("large.cbz"),
            file.path(),
            "test",
        )
        .await
        .unwrap();
        assert!(again.already_present);
    }
}

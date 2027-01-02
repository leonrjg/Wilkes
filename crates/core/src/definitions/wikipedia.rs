//! English Wikipedia: each article's title, short description and introduction.
//!
//! The articles come from the set Wikimedia publishes already parsed, as
//! Parquet, of which only three columns are downloaded: a twenty-fifth of it.
//! That set has no redirects, which are what most other names of a thing are
//! in Wikipedia ("Recall (information retrieval)" leads to "Precision and
//! recall"), so those come from Wikimedia's database dumps.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::sync::Arc;

use anyhow::Context;
use async_trait::async_trait;
use bytes::Bytes;
use parquet::file::reader::{ChunkReader, FileReader, Length, SerializedFileReader};
use parquet::record::RowAccessor;
use parquet::schema::types::Type;
use serde::Deserialize;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use super::store::{cancelled, Entry};
use super::{DefinitionReporter, DefinitionSource, DefinitionStage, DefinitionWriter};
use crate::network::{ProviderHttpClient, RemoteFile};

const HUB: &str = "https://huggingface.co";
const DATASET: &str = "wikimedia/structured-wikipedia";
const DUMPS: &str = "https://dumps.wikimedia.org/enwiki/latest";
const REDIRECTS: &str = "enwiki-latest-redirect.sql.gz";
const PAGES: &str = "enwiki-latest-pages-articles-multistream-index.txt.bz2";

/// The columns read, in the order they are asked for in [`read_articles`].
/// The last is which revision of the article it is.
const COLUMNS: [&str; 5] = [
    "identifier",
    "name",
    "description",
    "abstract",
    "version.identifier",
];

/// The column at `path`, as `schema` declares it, with the groups it is in and
/// nothing else of them.
fn column(schema: &Type, path: &str) -> anyhow::Result<Arc<Type>> {
    let (name, within) = match path.split_once('.') {
        Some((group, within)) => (group, Some(within)),
        None => (path, None),
    };
    let field = schema
        .get_fields()
        .iter()
        .find(|field| field.name() == name)
        .with_context(|| format!("Wikipedia is published without its {path} column"))?;
    let Some(within) = within else {
        return Ok(Arc::clone(field));
    };
    anyhow::ensure!(
        field.is_group(),
        "{name} is not a group in what Wikipedia publishes"
    );
    let group = Type::group_type_builder(name)
        .with_repetition(field.get_basic_info().repetition())
        .with_fields(vec![column(field, within)?]);
    Ok(Arc::new(group.build()?))
}

/// The short descriptions Wikipedia's own templates give a page that is no
/// article, but lists the articles that share a name.
const LISTS: &[&str] = &[
    "Topics referred to by the same term",
    "Index of articles associated with the same name",
    "Surname list",
    "Name list",
];

/// Parts of one file asked for at once.
const PARTS_AT_ONCE: usize = 8;

/// How much of a dump is asked for at a time: little enough to arrive within
/// one request's time limit on a slow line.
const DUMP_PART: u64 = 4 * 1024 * 1024;

/// Read from the end of a Parquet file first. Where its index is longer, the
/// rest is read after.
const TAIL: u64 = 1024 * 1024;

const NAMES_AT_ONCE: usize = 50_000;

pub struct Wikipedia {
    hub: String,
    dumps: String,
}

impl Default for Wikipedia {
    fn default() -> Self {
        Self {
            hub: HUB.to_string(),
            dumps: DUMPS.to_string(),
        }
    }
}

#[derive(Deserialize)]
struct Revision {
    sha: String,
}

#[derive(Deserialize)]
struct Listed {
    path: String,
}

#[async_trait]
impl DefinitionSource for Wikipedia {
    fn id(&self) -> &'static str {
        "wikipedia"
    }

    fn name(&self) -> &'static str {
        "Wikipedia"
    }

    fn license(&self) -> (&'static str, &'static str) {
        (
            "CC BY-SA 4.0",
            "https://creativecommons.org/licenses/by-sa/4.0/",
        )
    }

    // Measured on the publication of December 2026.
    fn sizes(&self) -> (u64, u64) {
        (1_900_000_000, 3_000_000_000)
    }

    fn url(&self, title: &str) -> String {
        format!(
            "https://en.wikipedia.org/wiki/{}",
            urlencoding::encode(&title.replace(' ', "_"))
        )
    }

    async fn fetch(
        &self,
        mut writer: DefinitionWriter,
        reporter: &DefinitionReporter,
        cancel: &CancellationToken,
    ) -> anyhow::Result<DefinitionWriter> {
        let http = ProviderHttpClient::new(self.name());
        let files = wanted(cancel, self.article_files(&http)).await?;
        let total = files.len() as u64;
        reporter.report(DefinitionStage::Entries, 0, total);

        // One file is fetched while the one before it is written.
        let mut ahead = JoinSet::new();
        let mut files = files.into_iter();
        let fetch_next = |ahead: &mut JoinSet<anyhow::Result<Vec<Entry>>>, url: Option<String>| {
            if let Some(url) = url {
                let http = http.clone();
                ahead.spawn(async move { articles(&http, url).await });
            }
        };
        fetch_next(&mut ahead, files.next());
        let mut done = 0;
        while let Some(fetched) = wanted(cancel, async { Ok(ahead.join_next().await) }).await? {
            let entries = fetched??;
            fetch_next(&mut ahead, files.next());
            let token = cancel.clone();
            writer =
                tokio::task::spawn_blocking(move || writer.add(entries, &token).map(|()| writer))
                    .await??;
            done += 1;
            reporter.report(DefinitionStage::Entries, done, total);
        }

        let token = cancel.clone();
        writer = tokio::task::spawn_blocking(move || writer.index_titles(&token).map(|()| writer))
            .await??;
        self.names(&http, writer, reporter, cancel).await
    }
}

/// `work`, unless it is cancelled first.
async fn wanted<T>(
    cancel: &CancellationToken,
    work: impl std::future::Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(cancelled()),
        done = work => done,
    }
}

impl Wikipedia {
    /// Every file of articles, of one revision: what is published may be
    /// replaced while it is being fetched.
    async fn article_files(&self, http: &ProviderHttpClient) -> anyhow::Result<Vec<String>> {
        let hub = &self.hub;
        let Revision { sha } = http
            .get_json(format!("{hub}/api/datasets/{DATASET}/revision/main"), &[])
            .await?;
        let listed: Vec<Listed> = http
            .get_json(
                format!("{hub}/api/datasets/{DATASET}/tree/{sha}/enwiki/data?limit=1000"),
                &[],
            )
            .await?;
        let files: Vec<String> = listed
            .into_iter()
            .filter(|file| file.path.ends_with(".parquet"))
            .map(|file| format!("{hub}/datasets/{DATASET}/resolve/{sha}/{}", file.path))
            .collect();
        anyhow::ensure!(!files.is_empty(), "No articles are published at {DATASET}");
        Ok(files)
    }

    /// The names that lead to an article without being its title.
    async fn names(
        &self,
        http: &ProviderHttpClient,
        mut writer: DefinitionWriter,
        reporter: &DefinitionReporter,
        cancel: &CancellationToken,
    ) -> anyhow::Result<DefinitionWriter> {
        let redirects = wanted(cancel, self.dump(http, REDIRECTS)).await?;
        let pages = wanted(cancel, self.dump(http, PAGES)).await?;
        let total = redirects.length + pages.length;
        let directory = writer.directory().to_path_buf();
        let mut done = 0;
        let mut kept = Vec::new();
        for file in [&redirects, &pages] {
            let mut to = tempfile::NamedTempFile::new_in(&directory)?;
            let mut at = 0;
            while at < file.length {
                reporter.report(DefinitionStage::Names, done + at, total);
                let length = DUMP_PART.min(file.length - at);
                let part = wanted(cancel, async {
                    Ok(http.read_part(file, at, length).await?)
                })
                .await?;
                to.write_all(&part)?;
                at += length;
            }
            to.flush()?;
            done += file.length;
            kept.push(to);
        }
        reporter.report(DefinitionStage::Names, total, total);
        let token = cancel.clone();
        tokio::task::spawn_blocking(move || {
            let unnamed = match_names(kept[0].path(), kept[1].path(), |names| {
                writer.add_names(names, &token)
            })?;
            if unnamed > 0 {
                // The two dumps are made hours apart, and pages go meanwhile.
                tracing::info!("{unnamed} Wikipedia redirects are not in its list of pages");
            }
            Ok(writer)
        })
        .await?
    }

    async fn dump(&self, http: &ProviderHttpClient, file: &str) -> anyhow::Result<RemoteFile> {
        http.locate(format!("{}/{file}", self.dumps))
            .await
            .with_context(|| format!("Finding {file}"))
    }
}

/// The parts of a remote file that were read, standing in for the whole.
#[derive(Clone)]
struct Parts {
    length: u64,
    /// Where each begins.
    parts: Arc<Vec<(u64, Bytes)>>,
}

impl Length for Parts {
    fn len(&self) -> u64 {
        self.length
    }
}

impl ChunkReader for Parts {
    type T = std::io::Cursor<Bytes>;

    fn get_read(&self, start: u64) -> parquet::errors::Result<Self::T> {
        let (from, part) = self
            .parts
            .iter()
            .find(|(from, part)| (*from..from + part.len() as u64).contains(&start))
            .ok_or_else(|| {
                parquet::errors::ParquetError::General(format!("byte {start} was not fetched"))
            })?;
        Ok(std::io::Cursor::new(part.slice((start - from) as usize..)))
    }

    fn get_bytes(&self, start: u64, length: usize) -> parquet::errors::Result<Bytes> {
        let rest = self.get_read(start)?.into_inner();
        if rest.len() < length {
            return Err(parquet::errors::ParquetError::General(format!(
                "{length} bytes from {start} were not all fetched"
            )));
        }
        Ok(rest.slice(..length))
    }
}

/// The articles of one file.
async fn articles(http: &ProviderHttpClient, url: String) -> anyhow::Result<Vec<Entry>> {
    let file = http.locate(url).await?;
    let tail = TAIL.min(file.length);
    let mut end = Bytes::from(http.read_part(&file, file.length - tail, tail).await?);
    // The last eight bytes: how long the index before them is, and a mark.
    let closing = end.len().checked_sub(8).context("The file is cut short")?;
    let length: [u8; 4] = end[closing..closing + 4].try_into()?;
    let index = u64::from(u32::from_le_bytes(length)) + 8;
    anyhow::ensure!(index <= file.length, "The file's index is damaged");
    if index > tail {
        let before = http
            .read_part(&file, file.length - index, index - tail)
            .await?;
        end = [before.as_slice(), &end].concat().into();
    }
    let end = (file.length - end.len() as u64, end);
    let reader = SerializedFileReader::new(Parts {
        length: file.length,
        parts: Arc::new(vec![end.clone()]),
    })?;

    let ranges: Vec<(u64, u64)> = reader
        .metadata()
        .row_groups()
        .iter()
        .flat_map(|group| group.columns())
        .filter(|column| COLUMNS.contains(&column.column_path().string().as_str()))
        .map(|column| column.byte_range())
        .collect();
    let at_once = Arc::new(Semaphore::new(PARTS_AT_ONCE));
    let file = Arc::new(file);
    let mut reading = JoinSet::new();
    for (start, length) in ranges {
        let (http, file, at_once) = (http.clone(), Arc::clone(&file), Arc::clone(&at_once));
        reading.spawn(async move {
            let _turn = at_once.acquire_owned().await?;
            let part = http.read_part(&file, start, length).await?;
            anyhow::Ok((start, Bytes::from(part)))
        });
    }
    let mut parts = vec![end];
    while let Some(part) = reading.join_next().await {
        parts.push(part??);
    }
    let length = file.length;
    tokio::task::spawn_blocking(move || {
        read_articles(Parts {
            length,
            parts: Arc::new(parts),
        })
    })
    .await?
}

fn read_articles(file: impl ChunkReader + 'static) -> anyhow::Result<Vec<Entry>> {
    let reader = SerializedFileReader::new(file)?;
    // As the file itself declares them: how text is marked as such differs
    // between the programs that write these files.
    let schema = reader.metadata().file_metadata().schema();
    let columns = COLUMNS
        .iter()
        .map(|path| column(schema, path))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let columns = Type::group_type_builder(schema.name())
        .with_fields(columns)
        .build()?;
    let mut entries = Vec::new();
    for row in reader.get_row_iter(Some(columns))? {
        let row = row?;
        let text = |column: usize| -> anyhow::Result<Option<String>> {
            if row.is_null(column)? {
                return Ok(None);
            }
            let text = row.get_string(column)?.trim();
            Ok((!text.is_empty()).then(|| text.to_string()))
        };
        let description = text(2)?;
        if row.is_null(0)? {
            anyhow::bail!("An article has no number");
        }
        let id = row.get_long(0)?;
        let version = row.get_group(4)?;
        anyhow::ensure!(!version.is_null(0)?, "Article {id} has no revision");
        entries.push(Entry {
            id,
            version: version.get_long(0)?,
            title: text(1)?.with_context(|| format!("Article {id} has no title"))?,
            lists_others: description
                .as_deref()
                .is_some_and(|description| LISTS.contains(&description)),
            description,
            text: text(3)?.unwrap_or_default(),
        });
    }
    Ok(entries)
}

/// A redirect as the dump has it: the page it is, and where it leads.
#[derive(Debug, PartialEq, Eq)]
struct Redirect {
    page: u64,
    title: String,
    section: Option<String>,
}

/// Text inside quotes in the dump, as it is.
fn unquoted(raw: &[u8]) -> anyhow::Result<String> {
    let mut text = Vec::with_capacity(raw.len());
    let mut bytes = raw.iter();
    while let Some(&byte) = bytes.next() {
        match byte {
            b'\\' => text.extend(bytes.next()),
            b'_' => text.push(b' '),
            other => text.push(other),
        }
    }
    String::from_utf8(text).context("A name in the dump is not text")
}

/// The redirects to articles on one line of the dump.
fn redirects_on(line: &[u8], row: &regex::bytes::Regex) -> anyhow::Result<Vec<Redirect>> {
    row.captures_iter(line)
        // Of those that lead to an article, and of this Wikipedia.
        .filter(|row| &row[2] == b"0" && row[4].is_empty())
        .map(|row| {
            let section = unquoted(&row[5])?;
            Ok(Redirect {
                page: std::str::from_utf8(&row[1])?.parse()?,
                title: unquoted(&row[3])?,
                section: (!section.is_empty()).then_some(section),
            })
        })
        .collect()
}

/// Gives each redirect its own name, which its dump does not have, from the
/// list of pages. Both are in the order of the pages' numbers, so they are read
/// side by side. Says how many redirects the list does not have.
fn match_names(
    redirects: &Path,
    pages: &Path,
    mut keep: impl FnMut(&[(String, String, Option<String>)]) -> anyhow::Result<()>,
) -> anyhow::Result<u64> {
    let row = regex::bytes::Regex::new(
        r"(?-u)\((\d+),(-?\d+),'((?:[^'\\]|\\.)*)','((?:[^'\\]|\\.)*)','((?:[^'\\]|\\.)*)'\)",
    )?;
    let mut lines = BufReader::new(flate2::read::MultiGzDecoder::new(std::fs::File::open(
        redirects,
    )?));
    let mut pages = Pages::of(bzip2::read::MultiBzDecoder::new(std::fs::File::open(
        pages,
    )?));
    let mut line = Vec::new();
    let mut names = Vec::with_capacity(NAMES_AT_ONCE);
    let (mut last, mut found, mut unnamed) = (0, 0u64, 0u64);
    while lines.read_until(b'\n', &mut line)? > 0 {
        for redirect in redirects_on(&line, &row)? {
            anyhow::ensure!(
                redirect.page > last,
                "Wikipedia's redirects are not in the order of their pages"
            );
            last = redirect.page;
            found += 1;
            match pages.title_of(redirect.page)? {
                Some(name) => names.push((name, redirect.title, redirect.section)),
                None => unnamed += 1,
            }
            if names.len() == NAMES_AT_ONCE {
                keep(&names)?;
                names.clear();
            }
        }
        line.clear();
    }
    anyhow::ensure!(
        found > 0,
        "Wikipedia's redirects are not written as they used to be"
    );
    keep(&names)?;
    Ok(unnamed)
}

/// The list of pages, read forwards: `offset:number:title` on each line.
struct Pages<R> {
    lines: BufReader<R>,
    line: String,
    /// The page last read.
    at: Option<(u64, String)>,
}

impl<R: Read> Pages<R> {
    fn of(list: R) -> Self {
        Self {
            lines: BufReader::with_capacity(1 << 20, list),
            line: String::new(),
            at: None,
        }
    }

    fn title_of(&mut self, page: u64) -> anyhow::Result<Option<String>> {
        while self.at.as_ref().is_none_or(|(at, _)| *at < page) {
            self.line.clear();
            if self.lines.read_line(&mut self.line)? == 0 {
                return Ok(None);
            }
            let mut fields = self.line.trim_end_matches('\n').splitn(3, ':').skip(1);
            let (Some(number), Some(title)) = (fields.next(), fields.next()) else {
                anyhow::bail!("Wikipedia's list of pages is not written as it used to be");
            };
            let number: u64 = number.parse()?;
            anyhow::ensure!(
                self.at.as_ref().is_none_or(|(at, _)| *at < number),
                "Wikipedia's list of pages is not in the order of its numbers"
            );
            self.at = Some((
                number,
                html_escape::decode_html_entities(title).into_owned(),
            ));
        }
        Ok(self
            .at
            .as_ref()
            .filter(|(at, _)| *at == page)
            .map(|(_, title)| title.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::super::{fetch, store_path, DefinitionStore};
    use super::*;
    use parquet::data_type::{ByteArray, ByteArrayType, Int64Type};
    use parquet::file::properties::WriterProperties;
    use parquet::file::writer::SerializedFileWriter;
    use parquet::schema::parser::parse_message_type;

    /// abstract, description, identifier, name. An article's revision is the
    /// length of what it says, so the longer of two is the later.
    type Row = (
        Option<&'static str>,
        Option<&'static str>,
        i64,
        &'static str,
    );

    /// A file as Wikimedia publishes them: with columns that are not read, and
    /// its rows in several groups.
    fn published(groups: &[&[Row]]) -> Vec<u8> {
        let schema = Arc::new(
            parse_message_type(
                "message entry {
                    OPTIONAL BYTE_ARRAY abstract (UTF8);
                    OPTIONAL BYTE_ARRAY description (UTF8);
                    OPTIONAL INT64 identifier;
                    OPTIONAL BYTE_ARRAY name (STRING);
                    OPTIONAL BYTE_ARRAY sections (UTF8);
                    OPTIONAL group version {
                        OPTIONAL BYTE_ARRAY comment (UTF8);
                        OPTIONAL INT64 identifier;
                    }
                }",
            )
            .unwrap(),
        );
        let properties = Arc::new(
            WriterProperties::builder()
                .set_compression(parquet::basic::Compression::ZSTD(Default::default()))
                .build(),
        );
        let mut writer = SerializedFileWriter::new(Vec::new(), schema, properties).unwrap();
        for rows in groups {
            let mut group = writer.next_row_group().unwrap();
            let unread = vec![Some("long ".repeat(50_000)); rows.len()];
            for column in 0..7 {
                let texts: Vec<Option<String>> = match column {
                    0 => rows.iter().map(|r| r.0.map(str::to_string)).collect(),
                    1 => rows.iter().map(|r| r.1.map(str::to_string)).collect(),
                    3 => rows.iter().map(|r| Some(r.3.to_string())).collect(),
                    _ => unread.clone(),
                };
                let mut to = group.next_column().unwrap().unwrap();
                if column == 2 || column == 6 {
                    let numbers: Vec<i64> = rows
                        .iter()
                        .map(|r| {
                            if column == 2 {
                                r.2
                            } else {
                                r.0.map_or(0, str::len) as i64
                            }
                        })
                        .collect();
                    let level = if column == 2 { 1 } else { 2 };
                    to.typed::<Int64Type>()
                        .write_batch(&numbers, Some(&vec![level; numbers.len()]), None)
                        .unwrap();
                } else {
                    let there = if column == 5 { 2 } else { 1 };
                    let levels: Vec<i16> = texts
                        .iter()
                        .map(|text| if text.is_some() { there } else { 0 })
                        .collect();
                    let values: Vec<ByteArray> = texts
                        .iter()
                        .flatten()
                        .map(|text| ByteArray::from(text.as_str()))
                        .collect();
                    to.typed::<ByteArrayType>()
                        .write_batch(&values, Some(&levels), None)
                        .unwrap();
                }
                to.close().unwrap();
            }
            group.close().unwrap();
        }
        writer.into_inner().unwrap()
    }

    fn gzip(text: &str) -> Vec<u8> {
        let mut to = flate2::write::GzEncoder::new(Vec::new(), Default::default());
        to.write_all(text.as_bytes()).unwrap();
        to.finish().unwrap()
    }

    fn bzip(text: &str) -> Vec<u8> {
        let mut to = bzip2::write::BzEncoder::new(Vec::new(), Default::default());
        to.write_all(text.as_bytes()).unwrap();
        to.finish().unwrap()
    }

    /// Serves `body` in the parts it is asked for.
    async fn serve(server: &mut mockito::Server, path: &str, body: Vec<u8>) {
        let asked = |request: &mockito::Request| -> (usize, usize) {
            let range = request.header("range")[0].to_str().unwrap().to_string();
            let (from, to) = range
                .strip_prefix("bytes=")
                .unwrap()
                .split_once('-')
                .unwrap();
            (from.parse().unwrap(), to.parse().unwrap())
        };
        let length = body.len();
        server
            .mock("GET", path)
            .with_status(206)
            .with_header_from_request("content-range", move |request| {
                let (from, to) = asked(request);
                format!("bytes {from}-{to}/{length}")
            })
            .with_body_from_request(move |request| {
                let (from, to) = asked(request);
                body[from..=to].to_vec()
            })
            .expect_at_least(1)
            .create_async()
            .await;
    }

    async fn wikipedia(server: &mut mockito::Server, redirects: &str, pages: &str) -> Wikipedia {
        let files = format!("/datasets/{DATASET}/resolve/abc/enwiki/data");
        server
            .mock(
                "GET",
                format!("/api/datasets/{DATASET}/revision/main").as_str(),
            )
            .with_body(r#"{"sha":"abc"}"#)
            .create_async()
            .await;
        server
            .mock(
                "GET",
                format!("/api/datasets/{DATASET}/tree/abc/enwiki/data?limit=1000").as_str(),
            )
            .with_body(
                r#"[{"path":"enwiki/data/0.parquet"},{"path":"enwiki/data/1.parquet"},{"path":"enwiki/data/note.txt"}]"#,
            )
            .create_async()
            .await;
        let first: &[Row] = &[
            (
                Some("In physics, interference is…"),
                Some("Waves that add up"),
                10,
                "Wave interference",
            ),
            (
                Some("Interference may refer to:"),
                Some(LISTS[0]),
                11,
                "Interference",
            ),
        ];
        let second: &[Row] = &[
            (
                Some("Interference is a chess problem theme."),
                None,
                12,
                "Interference (chess)",
            ),
            (None, None, 13, "Nothing said"),
        ];
        serve(
            server,
            &format!("{files}/0.parquet"),
            published(&[first, second]),
        )
        .await;
        // Published more than once: an article under its old name, and a page
        // that took the title of one that is gone.
        let third: &[Row] = &[
            (Some("Old."), None, 14, "Precision"),
            (
                Some("In information retrieval, precision is…"),
                Some("Pattern-recognition metrics"),
                14,
                "Precision and recall",
            ),
            (Some("In"), Some("Waves"), 10, "Wave interference"),
            (Some("Gone."), None, 9, "Wave interference"),
        ];
        serve(server, &format!("{files}/1.parquet"), published(&[third])).await;
        serve(server, &format!("/{REDIRECTS}"), gzip(redirects)).await;
        serve(server, &format!("/{PAGES}"), bzip(pages)).await;
        Wikipedia {
            hub: server.url(),
            dumps: server.url(),
        }
    }

    const ROWS: &str = "INSERT INTO `redirect` VALUES\n\
(20,0,'Wave_interference','',''),\n\
(21,0,'Precision_and_recall','','Definition of \\'recall\\''),\n\
(22,4,'Interference','',''),\n\
(23,0,'Interference','wikt',''),\n\
(24,0,'Gone','',''),\n\
(26,0,'Wave_interference','','');\n";
    const NAMED: &str = "567:10:Wave interference\n567:20:Interference (physics)\n\
567:21:Recall (A &amp; B)\n567:22:Wikipedia:X\n567:23:Y\n567:24:Z\n567:25:Not a redirect\n";

    #[tokio::test]
    async fn articles_and_redirects_become_senses() {
        let mut server = mockito::Server::new_async().await;
        let source = wikipedia(&mut server, ROWS, NAMED).await;
        let dir = tempfile::tempdir().unwrap();
        let (tx, mut reports) = tokio::sync::mpsc::channel(64);
        let reporter = DefinitionReporter::new("wikipedia", Some(tx));
        let written = fetch(dir.path(), &source, &reporter, &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(
            (
                written.entries,
                written.superseded,
                written.lists,
                written.empty
            ),
            (3, 3, 1, 1)
        );
        assert_eq!(written.unresolved, 1);
        assert!(
            DefinitionStore::open(&store_path(dir.path(), "wikipedia"))
                .unwrap()
                .unwrap()
                .senses("precision", &source)
                .unwrap()
                .is_empty(),
            "an article goes by its latest name"
        );

        let store = DefinitionStore::open(&store_path(dir.path(), "wikipedia"))
            .unwrap()
            .unwrap();
        let found = store.senses("  INTERFERENCE\n", &source).unwrap();
        let titles: Vec<_> = found.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(titles, ["Interference (chess)", "Wave interference"]);
        assert_eq!(found[1].name, "interference (physics)");
        assert_eq!(found[1].text, "In physics, interference is…");
        assert_eq!(
            found[1].url,
            "https://en.wikipedia.org/wiki/Wave_interference"
        );

        let [recall] = &store.senses("recall", &source).unwrap()[..] else {
            panic!("one sense");
        };
        assert_eq!(recall.name, "recall (a & b)");
        assert_eq!(recall.section.as_deref(), Some("Definition of 'recall'"));
        assert!(store.senses("inter", &source).unwrap().is_empty());
        assert!(store.senses("nothing said", &source).unwrap().is_empty());

        reports.close();
        let mut stages = Vec::new();
        while let Some(report) = reports.recv().await {
            stages.push(report.stage);
        }
        stages.dedup();
        assert_eq!(
            stages,
            [
                DefinitionStage::Entries,
                DefinitionStage::Names,
                DefinitionStage::Finishing
            ]
        );
        let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().collect();
        assert_eq!(left.len(), 1, "only the finished file is left: {left:?}");
    }

    #[tokio::test]
    async fn a_fetch_that_fails_or_is_cancelled_leaves_what_was_held() {
        let dir = tempfile::tempdir().unwrap();
        let held = store_path(dir.path(), "wikipedia");
        std::fs::write(&held, "held").unwrap();
        let reporter = DefinitionReporter::new("wikipedia", None);

        let mut server = mockito::Server::new_async().await;
        let source = wikipedia(&mut server, "nothing like a redirect\n", NAMED).await;
        let failed = fetch(dir.path(), &source, &reporter, &CancellationToken::new()).await;
        assert!(format!("{:#}", failed.unwrap_err()).contains("not written as they used to be"));

        let cancel = CancellationToken::new();
        cancel.cancel();
        let stopped = fetch(dir.path(), &source, &reporter, &cancel).await;
        assert!(format!("{:#}", stopped.unwrap_err()).contains("cancelled"));

        assert_eq!(std::fs::read_to_string(&held).unwrap(), "held");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn redirects_out_of_order_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (redirects, pages) = (dir.path().join("r"), dir.path().join("p"));
        std::fs::write(&redirects, gzip("(21,0,'A','',''),(20,0,'B','','')")).unwrap();
        std::fs::write(&pages, bzip(NAMED)).unwrap();
        let error = match_names(&redirects, &pages, |_| Ok(())).unwrap_err();
        assert!(error.to_string().contains("not in the order"));
    }
}

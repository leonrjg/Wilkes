//! One source's entries and the names they go by, in a file of its own.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Context;
use rayon::prelude::*;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::{DefinitionSource, Held};

/// Moves with the schema. A file of another version is fetched again.
const FORMAT: i64 = 1;

/// How hard texts are compressed: what is read is one text at a time, and what
/// is written is millions.
const COMPRESSION: i32 = 6;

/// The most a dictionary for the texts may take, and how much text it is made
/// from. An article's introduction is short, and compresses badly alone.
const DICTIONARY_BYTES: usize = 110 * 1024;
const DICTIONARY_SAMPLE_BYTES: usize = 12 * 1024 * 1024;

/// How often a long run of inserts looks whether it has been cancelled.
const CHECK_EVERY: usize = 2_000;

/// An entry as a source publishes it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub id: i64,
    /// Which revision of it this is. Of an entry published more than once, the
    /// one with the highest is kept.
    pub version: i64,
    pub title: String,
    /// A few words saying what it is about. Not every entry has them.
    pub description: Option<String>,
    /// What it says first. Empty for an entry that only has a description.
    pub text: String,
    /// Whether it says nothing of its own and only lists entries that share
    /// its name. Such an entry is not kept, as it is no meaning.
    pub lists_others: bool,
}

/// One thing a term may mean.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sense {
    pub source: String,
    pub source_name: String,
    pub license: String,
    pub license_url: String,
    /// The name it was found by, which may be narrower than the term:
    /// `recall (information retrieval)`.
    pub name: String,
    pub title: String,
    pub description: Option<String>,
    pub text: String,
    /// The part of the entry that is about the term, where the entry as a
    /// whole is about something wider. `text` is then about the wider thing.
    pub section: Option<String>,
    pub url: String,
}

/// What finishing a fetch wrote.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Written {
    pub entries: u64,
    /// Entries left out for a later revision, or for the one that now has their
    /// title.
    pub superseded: u64,
    /// Entries left out because they only list others.
    pub lists: u64,
    /// Entries left out because they say nothing.
    pub empty: u64,
    pub names: u64,
    /// Other names whose entry is not among the ones held.
    pub unresolved: u64,
}

/// A name as it is looked up: in lower case, with its spaces evened out.
/// Case is not kept apart because a reader selects a word at the start of a
/// sentence as often as inside one.
pub fn fold(name: &str) -> String {
    name.split(|c: char| c.is_whitespace() || c == '_')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

pub struct DefinitionStore {
    conn: Connection,
    path: PathBuf,
}

impl DefinitionStore {
    /// None when the source is not held.
    pub fn open(path: &Path) -> anyhow::Result<Option<Self>> {
        if !path.exists() {
            return Ok(None);
        }
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .with_context(|| format!("Opening {}", path.display()))?;
        let store = Self {
            conn,
            path: path.to_path_buf(),
        };
        if store.number("format")? != FORMAT {
            tracing::warn!("{} is of another version, and is not read", path.display());
            return Ok(None);
        }
        Ok(Some(store))
    }

    fn number(&self, key: &str) -> anyhow::Result<i64> {
        self.conn
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
            .with_context(|| format!("{} does not say its {key}", self.path.display()))
    }

    pub fn held(&self) -> anyhow::Result<Held> {
        Ok(Held {
            fetched_at_ms: self.number("fetched_at_ms")?,
            entries: self.number("entries")? as u64,
            names: self.number("names")? as u64,
            bytes: std::fs::metadata(&self.path)?.len(),
        })
    }

    /// Everything `term` may mean: the entry of that name, and those whose name
    /// is the term with what sets it apart in brackets after it, as in
    /// `Recall (memory)`. That is how the source itself files the meanings of
    /// one name.
    pub fn senses(&self, term: &str, source: &dyn DefinitionSource) -> anyhow::Result<Vec<Sense>> {
        let key = fold(term);
        if key.is_empty() {
            return Ok(Vec::new());
        }
        let dictionary: Vec<u8> =
            self.conn
                .query_row("SELECT value FROM meta WHERE key = 'dictionary'", [], |r| {
                    r.get(0)
                })?;
        let mut unpack = zstd::bulk::Decompressor::with_dictionary(&dictionary)?;
        // Every name that begins with `key (`: `)` is what follows `(`.
        let mut found = self.conn.prepare_cached(
            "SELECT n.key, nullif(n.section, ''), e.id, e.title, e.description, e.length, e.text
             FROM names n JOIN entries e ON e.id = n.entry
             WHERE n.key = ?1 OR (n.key >= ?2 AND n.key < ?3)
             ORDER BY n.key, e.title",
        )?;
        let rows = found.query_map(
            params![key, format!("{key} ("), format!("{key} )")],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, Vec<u8>>(6)?,
                ))
            },
        )?;
        let (license, license_url) = source.license();
        let mut seen = std::collections::HashSet::new();
        let mut senses = Vec::new();
        for row in rows {
            let (name, section, id, title, description, length, text) = row?;
            // An entry and a part of it are two things a name can mean.
            if !seen.insert((id, section.clone())) {
                continue;
            }
            let text = String::from_utf8(unpack.decompress(&text, length as usize)?)
                .with_context(|| format!("The text of {title} is damaged"))?;
            let mut url = source.url(&title);
            if let Some(section) = &section {
                url = format!("{url}#{}", urlencoding::encode(&section.replace(' ', "_")));
            }
            senses.push(Sense {
                source: source.id().to_string(),
                source_name: source.name().to_string(),
                license: license.to_string(),
                license_url: license_url.to_string(),
                name,
                title,
                description,
                text,
                section,
                url,
            });
        }
        Ok(senses)
    }
}

/// Writes a source beside what is held of it, and takes its place when it is
/// whole. Dropped before that, it leaves nothing.
pub struct DefinitionWriter {
    conn: Option<Connection>,
    path: PathBuf,
    /// The new file, and one for what is only needed to make it.
    partial: PathBuf,
    staging: PathBuf,
    dictionary: Option<Vec<u8>>,
    written: Written,
}

impl DefinitionWriter {
    pub fn create(path: &Path) -> anyhow::Result<Self> {
        let partial = path.with_extension("partial");
        let staging = path.with_extension("staging");
        // Left by a run that was killed.
        remove_if_there(&partial)?;
        remove_if_there(&staging)?;
        let conn = Connection::open(&partial)
            .with_context(|| format!("Creating {}", partial.display()))?;
        // Nothing here outlives a crash, so nothing is journalled.
        // The caches, in KiB, are also what sorting takes at a time, and several
        // are full at once: with four times as much, a fetch of Wikipedia took
        // 3 GB of memory.
        conn.execute_batch(
            "PRAGMA journal_mode = OFF;
             PRAGMA synchronous = OFF;
             PRAGMA cache_size = -65536;
             PRAGMA page_size = 8192;
             CREATE TABLE meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID;
             CREATE TABLE entries (
                 id INTEGER PRIMARY KEY,
                 version INTEGER NOT NULL,
                 title TEXT NOT NULL,
                 description TEXT,
                 length INTEGER NOT NULL,
                 text BLOB NOT NULL
             );
             -- Without a section, an empty one: a key takes no NULL.
             CREATE TABLE names (
                 key TEXT NOT NULL,
                 entry INTEGER NOT NULL,
                 section TEXT NOT NULL,
                 PRIMARY KEY (key, entry, section)
             ) WITHOUT ROWID;",
        )?;
        let staged = staging
            .to_str()
            .with_context(|| format!("{} is not a name SQLite takes", staging.display()))?;
        conn.execute("ATTACH DATABASE ?1 AS staging", [staged])?;
        conn.execute_batch(
            "PRAGMA staging.journal_mode = OFF;
             PRAGMA staging.synchronous = OFF;
             PRAGMA staging.cache_size = -65536;
             CREATE TABLE staging.names (
                 key TEXT NOT NULL, entry INTEGER NOT NULL, section TEXT
             );",
        )?;
        Ok(Self {
            conn: Some(conn),
            path: path.to_path_buf(),
            partial,
            staging,
            dictionary: None,
            written: Written::default(),
        })
    }

    /// Where this writer may put a file it only needs meanwhile.
    pub fn directory(&self) -> &Path {
        self.path.parent().unwrap_or(Path::new("."))
    }

    fn conn(&mut self) -> anyhow::Result<&mut Connection> {
        self.conn.as_mut().context("The definitions were finished")
    }

    pub fn add(&mut self, entries: Vec<Entry>, cancel: &CancellationToken) -> anyhow::Result<()> {
        let mut kept = Vec::with_capacity(entries.len());
        for entry in entries {
            if entry.lists_others {
                self.written.lists += 1;
            } else if entry.text.trim().is_empty() && entry.description.is_none() {
                self.written.empty += 1;
            } else {
                kept.push(entry);
            }
        }
        if kept.is_empty() {
            return Ok(());
        }
        if self.dictionary.is_none() {
            self.dictionary = Some(dictionary_of(&kept)?);
        }
        let dictionary = self.dictionary.clone().unwrap_or_default();
        let packed: Vec<Vec<u8>> = kept
            .par_iter()
            .map_init(
                || zstd::bulk::Compressor::with_dictionary(COMPRESSION, &dictionary),
                |packer, entry| match packer {
                    Ok(packer) => packer.compress(entry.text.as_bytes()),
                    Err(error) => Err(std::io::Error::new(error.kind(), error.to_string())),
                },
            )
            .collect::<Result<_, _>>()?;
        let tx = self.conn()?.transaction()?;
        {
            let mut entry_in = tx.prepare_cached(
                "INSERT INTO entries (id, version, title, description, length, text)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT (id) DO UPDATE SET
                     version = excluded.version, title = excluded.title,
                     description = excluded.description, length = excluded.length,
                     text = excluded.text
                 WHERE excluded.version > version",
            )?;
            for (i, (entry, packed)) in kept.iter().zip(&packed).enumerate() {
                if i % CHECK_EVERY == 0 {
                    ensure_wanted(cancel)?;
                }
                entry_in
                    .execute(params![
                        entry.id,
                        entry.version,
                        entry.title,
                        entry.description,
                        entry.text.len() as i64,
                        packed,
                    ])
                    .with_context(|| format!("Keeping {} ({})", entry.title, entry.id))?;
            }
        }
        tx.commit()?;
        self.written.entries += kept.len() as u64;
        Ok(())
    }

    /// Every entry has been added; the names that follow are of these.
    pub fn index_titles(&mut self, cancel: &CancellationToken) -> anyhow::Result<()> {
        // Beside `max`, a column is that of the row the maximum is in.
        self.run_long(
            "CREATE TABLE staging.titles AS
                 SELECT title, max(version) AS version, id AS entry
                 FROM main.entries GROUP BY title;
             CREATE UNIQUE INDEX staging.by_title ON titles (title);
             CREATE UNIQUE INDEX staging.by_entry ON titles (entry);
             DELETE FROM main.entries
                 WHERE id NOT IN (SELECT entry FROM staging.titles);",
            cancel,
        )?;
        let added = self.written.entries;
        let tx = self.conn()?.transaction()?;
        let mut kept = 0;
        {
            let mut titles = tx.prepare("SELECT title, entry FROM staging.titles")?;
            let mut name_in =
                tx.prepare("INSERT INTO staging.names (key, entry) VALUES (?1, ?2)")?;
            let mut rows = titles.query([])?;
            while let Some(row) = rows.next()? {
                if kept % CHECK_EVERY as u64 == 0 {
                    ensure_wanted(cancel)?;
                }
                let title: String = row.get(0)?;
                name_in.execute(params![fold(&title), row.get::<_, i64>(1)?])?;
                kept += 1;
            }
        }
        tx.commit()?;
        self.written.entries = kept;
        self.written.superseded = added - kept;
        Ok(())
    }

    /// Other names of entries, each with the title it leads to and the part of
    /// that entry it leads to, if it is one.
    pub fn add_names(
        &mut self,
        names: &[(String, String, Option<String>)],
        cancel: &CancellationToken,
    ) -> anyhow::Result<()> {
        let mut unresolved = 0;
        let tx = self.conn()?.transaction()?;
        {
            let mut find =
                tx.prepare_cached("SELECT entry FROM staging.titles WHERE title = ?1")?;
            let mut name_in = tx.prepare_cached(
                "INSERT INTO staging.names (key, entry, section) VALUES (?1, ?2, ?3)",
            )?;
            for (i, (name, title, section)) in names.iter().enumerate() {
                if i % CHECK_EVERY == 0 {
                    ensure_wanted(cancel)?;
                }
                match find
                    .query_row([title], |row| row.get::<_, i64>(0))
                    .optional()?
                {
                    Some(entry) => {
                        name_in.execute(params![fold(name), entry, section])?;
                    }
                    None => unresolved += 1,
                }
            }
        }
        tx.commit()?;
        self.written.unresolved += unresolved;
        Ok(())
    }

    /// Runs one long statement, which a cancellation breaks off.
    fn run_long(&mut self, sql: &str, cancel: &CancellationToken) -> anyhow::Result<()> {
        ensure_wanted(cancel)?;
        let conn = self.conn()?;
        let interrupt = conn.get_interrupt_handle();
        let done = std::sync::atomic::AtomicBool::new(false);
        let ran = std::thread::scope(|scope| {
            scope.spawn(|| {
                while !done.load(std::sync::atomic::Ordering::Acquire) {
                    if cancel.is_cancelled() {
                        interrupt.interrupt();
                    }
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
            });
            let ran = conn.execute_batch(sql);
            done.store(true, std::sync::atomic::Ordering::Release);
            ran
        });
        ensure_wanted(cancel)?;
        Ok(ran?)
    }

    /// Puts the names in order and takes the place of what was held.
    pub fn finish(mut self, cancel: &CancellationToken) -> anyhow::Result<Written> {
        anyhow::ensure!(self.written.entries > 0, "The source had no entries");
        // Written in order, which is many times quicker than keeping them in
        // order as they come. The same name for the same thing is one name.
        self.run_long(
            "INSERT INTO main.names (key, entry, section)
                 SELECT DISTINCT key, entry, ifnull(section, '') FROM staging.names
                 ORDER BY 1, 2, 3;",
            cancel,
        )?;
        let dictionary = self.dictionary.take().context("There is no dictionary")?;
        let entries = self.written.entries as i64;
        let conn = self.conn()?;
        let names: i64 = conn.query_row("SELECT count(*) FROM main.names", [], |r| r.get(0))?;
        {
            let mut keep = conn.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2)")?;
            for (key, value) in [
                ("format", FORMAT),
                ("fetched_at_ms", now_ms()),
                ("entries", entries),
                ("names", names),
            ] {
                keep.execute(params![key, value])?;
            }
            keep.execute(params!["dictionary", dictionary])?;
        }
        self.written.names = names as u64;
        if let Some(conn) = self.conn.take() {
            conn.close().map_err(|(_, error)| error)?;
        }
        ensure_wanted(cancel)?;
        std::fs::rename(&self.partial, &self.path)
            .with_context(|| format!("Putting {} in place", self.path.display()))?;
        Ok(self.written)
    }
}

impl Drop for DefinitionWriter {
    fn drop(&mut self) {
        // Closed first: an open file is not deleted on Windows.
        self.conn = None;
        for left in [&self.partial, &self.staging] {
            if let Err(error) = remove_if_there(left) {
                tracing::warn!("{} was left behind: {error:#}", left.display());
            }
        }
    }
}

pub(super) fn cancelled() -> anyhow::Error {
    anyhow::anyhow!("Fetching definitions was cancelled")
}

fn ensure_wanted(cancel: &CancellationToken) -> anyhow::Result<()> {
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    Ok(())
}

fn remove_if_there(path: &Path) -> anyhow::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(error).with_context(|| format!("Removing {}", path.display()))
        }
        _ => Ok(()),
    }
}

/// Deletes a store and whatever was written beside it.
pub(super) fn clear(path: &Path) -> anyhow::Result<()> {
    for file in [
        path.to_path_buf(),
        path.with_extension("partial"),
        path.with_extension("staging"),
    ] {
        remove_if_there(&file)?;
    }
    Ok(())
}

/// What the texts have in common, taken from the first of them.
fn dictionary_of(entries: &[Entry]) -> anyhow::Result<Vec<u8>> {
    let mut taken = 0;
    let samples: Vec<&[u8]> = entries
        .iter()
        .map(|entry| entry.text.as_bytes())
        .filter(|text| !text.is_empty())
        .take_while(|text| {
            taken += text.len();
            taken <= DICTIONARY_SAMPLE_BYTES
        })
        .collect();
    // Too little text to have a dictionary made of it is compressed without.
    if taken < DICTIONARY_BYTES * 10 {
        return Ok(Vec::new());
    }
    zstd::dict::from_samples(&samples, DICTIONARY_BYTES).context("Making the dictionary")
}

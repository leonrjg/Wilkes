//! Semantic queries over the whole index, a root, or a single file.

use super::*;

/// The most neighbours sqlite-vec returns from one nearest-neighbour scan.
const KNN_SCAN_MAX: usize = 4096;

/// A stored vector by its rowid, and its cosine distance from the query.
/// `None` is a vector with no direction, which is at no distance from anything.
pub(super) struct NearestRow {
    pub rowid: i64,
    pub distance: Option<f64>,
}

impl SemanticIndex {
    /// Query the index for the top-k nearest neighbours to `embedding`.
    /// Uses cosine similarity computed in Rust (O(n) over all stored vectors).
    pub fn query(&self, embedding: &[f32], top_k: usize) -> anyhow::Result<Vec<IndexedChunk>> {
        self.query_scoped(embedding, top_k, SemanticQueryScope::Corpus)
    }
    pub fn query_scoped(
        &self,
        embedding: &[f32],
        top_k: usize,
        scope: SemanticQueryScope<'_>,
    ) -> anyhow::Result<Vec<IndexedChunk>> {
        match scope {
            SemanticQueryScope::Corpus => self.query_corpus(embedding, top_k),
            SemanticQueryScope::Root(root) => self.query_root(embedding, top_k, root),
            SemanticQueryScope::File(path) => self.query_file(embedding, top_k, path),
        }
    }
    /// Apply document eligibility and exclusions before the caller's top-k boundary.
    /// Filtered queries widen the nearest-neighbour request only when filtered
    /// documents leave too few results, avoiding a corpus-wide scan for the
    /// common case of one or two exclusions.
    pub fn query_scoped_filtered(
        &self,
        embedding: &[f32],
        top_k: usize,
        scope: SemanticQueryScope<'_>,
        eligible_paths: Option<&std::collections::HashSet<PathBuf>>,
        excluded_paths: Option<&std::collections::HashSet<PathBuf>>,
    ) -> anyhow::Result<Vec<IndexedChunk>> {
        if eligible_paths.is_some_and(|paths| paths.is_empty()) {
            return Ok(Vec::new());
        }
        if eligible_paths.is_none() && excluded_paths.is_none_or(|paths| paths.is_empty()) {
            return self.query_scoped(embedding, top_k, scope);
        }
        let retain_eligible = |chunk: &IndexedChunk| {
            eligible_paths.is_none_or(|paths| paths.contains(&chunk.file_path))
                && excluded_paths.is_none_or(|paths| !paths.contains(&chunk.file_path))
        };
        if top_k == 0 {
            let mut results = self.query_scoped(embedding, 0, scope)?;
            results.retain(retain_eligible);
            return Ok(results);
        }

        let mut candidate_limit = top_k;
        loop {
            let mut results = self.query_scoped(embedding, candidate_limit, scope)?;
            let exhausted = results.len() < candidate_limit;
            results.retain(&retain_eligible);
            if results.len() >= top_k || exhausted {
                results.truncate(top_k);
                return Ok(results);
            }
            let widened = candidate_limit.saturating_mul(2);
            if widened == candidate_limit {
                return Ok(results);
            }
            candidate_limit = widened;
        }
    }
    /// Leading extracted text for a document, read straight from the index.
    ///
    /// The extraction cache only — never a fresh parse. Hovering a row in the
    /// related-documents pane is not a licence to open a PDF.
    pub fn cached_document_excerpt(
        &self,
        path: &Path,
        max_chars: usize,
    ) -> anyhow::Result<Option<String>> {
        let key = self
            .path_key_for_existing_path(path)
            .to_string_lossy()
            .into_owned();
        let mut stmt = self.conn.prepare(
            "SELECT c.chunk_text
             FROM files f JOIN chunks c ON c.file_id = f.id
             WHERE f.file_path = ?1
             ORDER BY c.byte_start ASC
             LIMIT 8",
        )?;
        let rows = stmt.query_map([&key], |row| row.get::<_, String>(0))?;

        let mut excerpt = String::new();
        for row in rows {
            if excerpt.chars().count() >= max_chars {
                break;
            }
            if !excerpt.is_empty() {
                excerpt.push(' ');
            }
            excerpt.push_str(row?.trim());
        }
        if excerpt.trim().is_empty() {
            return Ok(None);
        }
        Ok(Some(
            crate::generate::truncate_chars(excerpt.trim(), max_chars).to_string(),
        ))
    }
    pub fn related_documents(
        &self,
        root: &Path,
        source_path: &Path,
        limit: usize,
        supported_extensions: &[String],
        whole_corpus: bool,
    ) -> anyhow::Result<Vec<RelatedDocument>> {
        self.related_documents_filtered(
            root,
            source_path,
            limit,
            supported_extensions,
            whole_corpus,
            None,
        )
    }
    pub fn related_documents_filtered(
        &self,
        root: &Path,
        source_path: &Path,
        limit: usize,
        supported_extensions: &[String],
        whole_corpus: bool,
        eligible_paths: Option<&std::collections::HashSet<PathBuf>>,
    ) -> anyhow::Result<Vec<RelatedDocument>> {
        let source_key = self
            .path_key_for_existing_path(source_path)
            .to_string_lossy()
            .into_owned();
        let limit = if limit == 0 { 8 } else { limit };
        let (sql, root_id) = if whole_corpus {
            (
                "SELECT f.file_path, v.embedding
                 FROM files f
                 JOIN chunks c ON c.file_id = f.id
                 JOIN vec_chunks v ON v.rowid = c.id",
                None,
            )
        } else {
            let Some(root_id) = self.root_id_for_path(root)? else {
                return Ok(Vec::new());
            };
            (
                "SELECT f.file_path, v.embedding
                 FROM root_files rf
                 JOIN files f ON f.id = rf.file_id
                 JOIN chunks c ON c.file_id = f.id
                 JOIN vec_chunks v ON v.rowid = c.id
                 WHERE rf.root_id = ?1",
                Some(root_id),
            )
        };

        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map(params_from_iter(root_id), |row| {
            let file_path: String = row.get(0)?;
            let embedding_blob: Vec<u8> = row.get(1)?;
            Ok((file_path, embedding_blob))
        })?;
        let mut by_file = HashMap::new();
        self.accumulate_document_vectors(rows, &mut by_file)?;

        let Some(source_acc) = by_file.get(&source_key) else {
            anyhow::bail!(
                "Source file is not present in the semantic index: {}",
                source_path.display()
            );
        };
        let source_centroid = source_acc.centroid();

        let mut related = Vec::new();
        for (file_path, acc) in by_file {
            if file_path == source_key || acc.chunks == 0 {
                continue;
            }
            let abs_path = self.key_to_display_path(&file_path);
            if eligible_paths.is_some_and(|eligible| !eligible.contains(&abs_path)) {
                continue;
            }
            let Some(file_type) = FileType::detect(&abs_path, supported_extensions) else {
                continue;
            };
            let candidate_centroid = acc.centroid();
            let score = cosine_similarity(&source_centroid, &candidate_centroid);
            let metadata = match std::fs::metadata(&abs_path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    error!(
                        file = %abs_path.display(),
                        error = %error,
                        "Skipping missing related-document candidate"
                    );
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            let extension = abs_path
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_string();
            related.push(RelatedDocument {
                entry: crate::types::FileEntry {
                    path: abs_path,
                    size_bytes: metadata.len(),
                    file_type,
                    extension,
                    created_at_ms: metadata.created().ok().and_then(system_time_ms),
                    modified_at_ms: metadata.modified().ok().and_then(system_time_ms),
                    title: None,
                    author: None,
                    doi: None,
                    publication_date: None,
                    citation_count: None,
                    metadata_conflicts: Default::default(),
                    tags: Vec::new(),
                },
                score,
            });
        }

        related.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| {
                    let left = a
                        .entry
                        .path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or_default();
                    let right = b
                        .entry
                        .path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or_default();
                    left.cmp(right)
                })
                .then_with(|| a.entry.path.cmp(&b.entry.path))
        });
        related.truncate(limit);
        Ok(related)
    }
    /// The document vector of each of `paths` that the index holds: the mean
    /// of its normalised chunk vectors, as [`Self::related_documents`] compares
    /// documents by. A path the index does not hold is absent from the answer,
    /// so the caller can say which documents it could not place.
    pub fn document_vectors(
        &self,
        paths: &[PathBuf],
    ) -> anyhow::Result<HashMap<PathBuf, Vec<f32>>> {
        let mut stmt = self.conn.prepare(
            "SELECT f.file_path, v.embedding
             FROM files f
             JOIN chunks c ON c.file_id = f.id
             JOIN vec_chunks v ON v.rowid = c.id
             WHERE f.file_path = ?1",
        )?;
        let mut by_file = HashMap::new();
        let mut requested = HashMap::with_capacity(paths.len());
        for path in paths {
            let key = self
                .path_key_for_existing_path(path)
                .to_string_lossy()
                .into_owned();
            let rows = stmt.query_map([&key], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
            })?;
            self.accumulate_document_vectors(rows, &mut by_file)?;
            requested.insert(key, path.clone());
        }
        Ok(by_file
            .into_iter()
            .filter(|(_, acc)| acc.chunks > 0)
            .filter_map(|(key, acc)| requested.remove(&key).map(|path| (path, acc.centroid())))
            .collect())
    }
    /// When each of `paths` that the index holds was last indexed: what tells
    /// whether an answer of [`Self::document_vectors`] still stands.
    pub fn indexed_at(&self, paths: &[PathBuf]) -> anyhow::Result<HashMap<PathBuf, i64>> {
        let mut stmt = self
            .conn
            .prepare("SELECT indexed_at_ms FROM files WHERE file_path = ?1")?;
        let mut found = HashMap::new();
        for path in paths {
            let key = self.path_key_for_existing_path(path);
            let mut rows = stmt.query([key.to_string_lossy()])?;
            if let Some(row) = rows.next()? {
                found.insert(path.clone(), row.get(0)?);
            }
        }
        Ok(found)
    }
    /// Sum each file's normalised chunk vectors into `by_file`, checking every
    /// stored vector has the index's width. The one place a document's vector
    /// is assembled from its chunks.
    pub(super) fn accumulate_document_vectors(
        &self,
        rows: impl Iterator<Item = rusqlite::Result<(String, Vec<u8>)>>,
        by_file: &mut HashMap<String, DocumentVectorSum>,
    ) -> anyhow::Result<()> {
        for row in rows {
            let (file_path, embedding_blob) = row?;
            let embedding = f32_slice_from_bytes(&embedding_blob)?;
            anyhow::ensure!(
                embedding.len() == self.dimension,
                "Stored embedding dimension mismatch for {}. Expected {}, received {}.",
                file_path,
                self.dimension,
                embedding.len()
            );
            let normalized = normalized_vector(&embedding);
            let entry = by_file
                .entry(file_path)
                .or_insert_with(|| DocumentVectorSum {
                    sum: vec![0.0; self.dimension],
                    chunks: 0,
                });
            for (total, value) in entry.sum.iter_mut().zip(normalized) {
                *total += value;
            }
            entry.chunks += 1;
        }
        Ok(())
    }
    pub(super) fn query_corpus(
        &self,
        embedding: &[f32],
        top_k: usize,
    ) -> anyhow::Result<Vec<IndexedChunk>> {
        anyhow::ensure!(
            embedding.len() == self.dimension,
            "Dimension mismatch for query vector for the \"embedding\" column. Expected {} dimensions but received {}.",
            self.dimension,
            embedding.len()
        );

        // cosine distance = 1 - cosine_similarity.
        // No hard threshold: top_k already bounds the result count, and a fixed
        // distance cutoff is model-dependent (short queries on MiniLM-style models
        // produce distances of 0.7–0.85 even for clearly relevant chunks).

        let stored_count: i64 =
            self.conn
                .query_row("SELECT COUNT(*) FROM vec_chunks", [], |r| r.get(0))?;
        let top_k = if top_k == 0 {
            stored_count as usize
        } else {
            top_k
        };
        tracing::info!(
            "[query] vec_chunks rows={stored_count}, embedding_dim={}, top_k={top_k}",
            embedding.len()
        );

        let mut nearest = self.nearest_rows(&f32_slice_to_bytes(embedding), top_k)?;
        // Equal passages in a fixed order, so asking for more only adds to the
        // end of what was returned before.
        nearest.sort_by(|a, b| {
            let distance = |row: &NearestRow| row.distance.unwrap_or(f64::INFINITY);
            distance(a)
                .total_cmp(&distance(b))
                .then(a.rowid.cmp(&b.rowid))
        });
        nearest.truncate(top_k);

        let mut describe = self.conn.prepare(
            "SELECT f.file_path, c.byte_start, c.byte_end,
                    c.origin_type, c.page, c.line, c.col,
                    c.bbox_x, c.bbox_y, c.bbox_w, c.bbox_h, c.chunk_text
             FROM chunks c
             JOIN files f ON f.id = c.file_id
             WHERE c.id = ?1",
        )?;
        let mut results = Vec::with_capacity(nearest.len());
        for NearestRow { rowid, distance } in nearest {
            let Some(distance) = distance else {
                error!("[query] stored vector {rowid} has no distance to the query");
                continue;
            };
            let described = describe
                .query_row(params![rowid], |row| {
                    let file_path: String = row.get(0)?;
                    let byte_range = ByteRange {
                        start: row.get::<_, i64>(1)? as usize,
                        end: row.get::<_, i64>(2)? as usize,
                    };
                    let origin_type: String = row.get(3)?;
                    let origin = source_origin_from_parts(
                        &origin_type,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                        row.get(9)?,
                        row.get(10)?,
                    );
                    let chunk_text: String = row.get(11)?;
                    Ok((file_path, byte_range, origin_type, origin, chunk_text))
                })
                .optional()?;
            let Some((file_path, extraction_byte_range, origin_type, origin, chunk_text)) =
                described
            else {
                error!("[query] stored vector {rowid} belongs to no chunk");
                continue;
            };
            let Some(origin) = origin else {
                error!("[query] unknown origin_type '{origin_type}' for {file_path}");
                continue;
            };
            results.push(IndexedChunk {
                file_path: self.key_to_display_path(&file_path),
                chunk_text,
                extraction_byte_range,
                origin,
                score: (1.0 - distance) as f32,
            });
        }

        tracing::info!("[query] returning {} results", results.len());
        Ok(results)
    }

    /// The vectors nearest to `blob`, nearest first: at least `top_k` of them
    /// where the table holds that many, and every one that ties the `top_k`-th,
    /// so that which of several equal passages falls inside `top_k` is for the
    /// caller to order and never the table's scan order.
    ///
    /// One scan returns at most [`KNN_SCAN_MAX`] rows. Past that, the next scan
    /// starts at the distance the last one ended on.
    pub(super) fn nearest_rows(
        &self,
        blob: &[u8],
        top_k: usize,
    ) -> anyhow::Result<Vec<NearestRow>> {
        if top_k == 0 {
            return Ok(Vec::new());
        }
        let read = |row: &rusqlite::Row<'_>| {
            Ok(NearestRow {
                rowid: row.get(0)?,
                distance: row.get(1)?,
            })
        };
        let mut from_start = self.conn.prepare(
            "SELECT v.rowid, v.distance
               FROM vec_chunks v
              WHERE v.embedding MATCH ?1
                AND v.k = ?2
              ORDER BY v.distance",
        )?;
        let mut from_distance = self.conn.prepare(
            "SELECT v.rowid, v.distance
               FROM vec_chunks v
              WHERE v.embedding MATCH ?1
                AND v.k = ?2
                AND v.distance >= ?3
              ORDER BY v.distance",
        )?;
        let mut rows: Vec<NearestRow> = Vec::new();
        // One past the edge, so the first scan can already show whether the
        // neighbour after the last one wanted ties it.
        let mut fetch = top_k.saturating_add(1).min(KNN_SCAN_MAX);
        loop {
            let edge = rows.last().and_then(|row| row.distance);
            let scanned = match edge {
                None => from_start
                    .query_map(params![blob, fetch as i64], read)?
                    .collect::<Result<Vec<_>, _>>()?,
                Some(edge) => from_distance
                    .query_map(params![blob, fetch as i64, edge], read)?
                    .collect::<Result<Vec<_>, _>>()?,
            };
            // Fewer back than asked for: the table holds nothing further.
            let exhausted = scanned.len() < fetch;
            let at_edge: HashSet<i64> = rows
                .iter()
                .rev()
                .take_while(|row| row.distance == edge)
                .map(|row| row.rowid)
                .collect();
            let held = rows.len();
            rows.extend(
                scanned
                    .into_iter()
                    .filter(|row| !at_edge.contains(&row.rowid)),
            );
            let closed =
                rows.len() > top_k && rows[rows.len() - 1].distance != rows[top_k - 1].distance;
            // Without a distance there is nowhere to go on from.
            let unmeasured = rows.last().is_some_and(|row| row.distance.is_none());
            if exhausted || closed || unmeasured {
                return Ok(rows);
            }
            if fetch == KNN_SCAN_MAX && rows.len() == held {
                anyhow::ensure!(
                    rows.len() >= top_k,
                    "{KNN_SCAN_MAX} or more passages are equally near the query, so the ones \
                     past them cannot be read"
                );
                tracing::warn!(
                    "nearest_rows: {KNN_SCAN_MAX} or more passages tie at the top_k boundary; \
                     which of them are returned is the vector table's scan order"
                );
                return Ok(rows);
            }
            fetch = fetch.saturating_mul(2).min(KNN_SCAN_MAX);
        }
    }
    pub(super) fn query_file(
        &self,
        embedding: &[f32],
        top_k: usize,
        path: &Path,
    ) -> anyhow::Result<Vec<IndexedChunk>> {
        anyhow::ensure!(
            embedding.len() == self.dimension,
            "Dimension mismatch for query vector for the \"embedding\" column. Expected {} dimensions but received {}.",
            self.dimension,
            embedding.len()
        );

        let rel_path = self.path_key_for_existing_path(path);
        let rel_path = rel_path.to_string_lossy().into_owned();
        let mut stmt = self.conn.prepare(
            "SELECT f.file_path, c.byte_start, c.byte_end,
                    c.origin_type, c.page, c.line, c.col,
                    c.bbox_x, c.bbox_y, c.bbox_w, c.bbox_h, c.chunk_text,
                    v.embedding
             FROM chunks c
             JOIN vec_chunks v ON v.rowid = c.id
             JOIN files f ON f.id = c.file_id
             WHERE f.file_path = ?1",
        )?;

        let mut scored = Vec::new();
        let rows = stmt.query_map(params![rel_path], |row| {
            let file_path: String = row.get(0)?;
            let byte_start: i64 = row.get(1)?;
            let byte_end: i64 = row.get(2)?;
            let origin_type: String = row.get(3)?;
            let page: Option<i64> = row.get(4)?;
            let line: Option<i64> = row.get(5)?;
            let col: Option<i64> = row.get(6)?;
            let bbox_x: Option<f64> = row.get(7)?;
            let bbox_y: Option<f64> = row.get(8)?;
            let bbox_w: Option<f64> = row.get(9)?;
            let bbox_h: Option<f64> = row.get(10)?;
            let chunk_text: String = row.get(11)?;
            let embedding_blob: Vec<u8> = row.get(12)?;
            Ok((
                file_path,
                byte_start,
                byte_end,
                origin_type,
                page,
                line,
                col,
                bbox_x,
                bbox_y,
                bbox_w,
                bbox_h,
                chunk_text,
                embedding_blob,
            ))
        })?;

        for row in rows {
            let (
                file_path,
                byte_start,
                byte_end,
                origin_type,
                page,
                line,
                col,
                bbox_x,
                bbox_y,
                bbox_w,
                bbox_h,
                chunk_text,
                embedding_blob,
            ) = row?;
            let chunk_embedding = f32_slice_from_bytes(&embedding_blob)?;
            anyhow::ensure!(
                chunk_embedding.len() == self.dimension,
                "Stored embedding dimension mismatch for {}. Expected {}, received {}.",
                file_path,
                self.dimension,
                chunk_embedding.len()
            );
            let Some(origin) = source_origin_from_parts(
                &origin_type,
                page,
                line,
                col,
                bbox_x,
                bbox_y,
                bbox_w,
                bbox_h,
            ) else {
                error!(
                    "[query_file] unknown origin_type '{}' for {file_path}",
                    origin_type
                );
                continue;
            };
            let score = cosine_similarity(embedding, &chunk_embedding);
            let abs_path = self.key_to_display_path(&file_path);
            scored.push(IndexedChunk {
                file_path: abs_path,
                chunk_text,
                extraction_byte_range: ByteRange {
                    start: byte_start as usize,
                    end: byte_end as usize,
                },
                origin,
                score,
            });
        }

        scored.sort_by(|a, b| b.score.total_cmp(&a.score));
        if top_k > 0 && scored.len() > top_k {
            scored.truncate(top_k);
        }
        Ok(scored)
    }
    pub(super) fn query_root(
        &self,
        embedding: &[f32],
        top_k: usize,
        root: &Path,
    ) -> anyhow::Result<Vec<IndexedChunk>> {
        anyhow::ensure!(
            embedding.len() == self.dimension,
            "Dimension mismatch for query vector for the \"embedding\" column. Expected {} dimensions but received {}.",
            self.dimension,
            embedding.len()
        );

        let Some(root_id) = self.root_id_for_path(root)? else {
            return Ok(Vec::new());
        };
        let mut stmt = self.conn.prepare(
            "SELECT f.file_path, c.byte_start, c.byte_end,
                    c.origin_type, c.page, c.line, c.col,
                    c.bbox_x, c.bbox_y, c.bbox_w, c.bbox_h, c.chunk_text,
                    v.embedding
             FROM root_files rf
             JOIN files f ON f.id = rf.file_id
             JOIN chunks c ON c.file_id = f.id
             JOIN vec_chunks v ON v.rowid = c.id
             WHERE rf.root_id = ?1",
        )?;

        let rows = stmt.query_map(params![root_id], |row| {
            let file_path: String = row.get(0)?;
            let byte_start: i64 = row.get(1)?;
            let byte_end: i64 = row.get(2)?;
            let origin_type: String = row.get(3)?;
            let page: Option<i64> = row.get(4)?;
            let line: Option<i64> = row.get(5)?;
            let col: Option<i64> = row.get(6)?;
            let bbox_x: Option<f64> = row.get(7)?;
            let bbox_y: Option<f64> = row.get(8)?;
            let bbox_w: Option<f64> = row.get(9)?;
            let bbox_h: Option<f64> = row.get(10)?;
            let chunk_text: String = row.get(11)?;
            let embedding_blob: Vec<u8> = row.get(12)?;
            Ok((
                file_path,
                byte_start,
                byte_end,
                origin_type,
                page,
                line,
                col,
                bbox_x,
                bbox_y,
                bbox_w,
                bbox_h,
                chunk_text,
                embedding_blob,
            ))
        })?;

        let mut scored = Vec::new();
        for row in rows {
            let (
                file_path,
                byte_start,
                byte_end,
                origin_type,
                page,
                line,
                col,
                bbox_x,
                bbox_y,
                bbox_w,
                bbox_h,
                chunk_text,
                embedding_blob,
            ) = row?;
            let chunk_embedding = f32_slice_from_bytes(&embedding_blob)?;
            anyhow::ensure!(
                chunk_embedding.len() == self.dimension,
                "Stored embedding dimension mismatch for {}. Expected {}, received {}.",
                file_path,
                self.dimension,
                chunk_embedding.len()
            );
            let Some(origin) = source_origin_from_parts(
                &origin_type,
                page,
                line,
                col,
                bbox_x,
                bbox_y,
                bbox_w,
                bbox_h,
            ) else {
                error!(
                    "[query_root] unknown origin_type '{}' for {file_path}",
                    origin_type
                );
                continue;
            };
            scored.push(IndexedChunk {
                file_path: self.key_to_display_path(&file_path),
                chunk_text,
                extraction_byte_range: ByteRange {
                    start: byte_start as usize,
                    end: byte_end as usize,
                },
                origin,
                score: cosine_similarity(embedding, &chunk_embedding),
            });
        }

        scored.sort_by(|a, b| b.score.total_cmp(&a.score));
        if top_k > 0 && scored.len() > top_k {
            scored.truncate(top_k);
        }
        Ok(scored)
    }
}

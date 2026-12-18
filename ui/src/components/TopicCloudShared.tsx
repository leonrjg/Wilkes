import { useMemo } from "react";
import { isPagedPath } from "../lib/documentFormats";
import { keywordLabels } from "../lib/keywordLabels";
import type {
  BookmarkClusterGranularity,
  ChunkTopic,
  ChunkTopicMember,
  ChunkTopicsResult,
  FileMatches,
} from "../lib/types";
import { useGenerationStore } from "../stores/useGenerationStore";
import { useSettingsStore } from "../stores/useSettingsStore";

export const DEFAULT_TOPIC_INPUT_CAP = 1500;

/** Whether a topic that has no name yet is still waiting for one.
 *
 *  Names are written by the text generator, and only while one is ready: a
 *  model chosen and loaded, which is what `useGenerationStore.ready` says.
 *  Generation switched on in settings is not enough — with the model missing or
 *  its server down, the backend attaches whatever names it already has cached
 *  and generates nothing further, so a topic still unnamed at that point stays
 *  unnamed, and animating it as though it were loading claims otherwise. */
export function useTopicNamesExpected() {
  return useGenerationStore((state) => state.ready);
}

const GRANULARITIES: readonly BookmarkClusterGranularity[] = [
  "much_fewer",
  "fewer",
  "balanced",
  "more",
  "much_more",
];

const GRANULARITY_LABELS: Record<BookmarkClusterGranularity, string> = {
  much_fewer: "Much fewer",
  fewer: "Fewer",
  balanced: "Balanced",
  more: "More",
  much_more: "Much more",
};

interface InputCapOption {
  label: "Minimal" | "Raised" | "Maximum";
  value: number;
}

function inputCapOptions(
  totalChunkCount: number | undefined,
  configuredCap: number,
) {
  const dataMaximum =
    totalChunkCount ?? Math.max(DEFAULT_TOPIC_INPUT_CAP, configuredCap);
  if (dataMaximum <= DEFAULT_TOPIC_INPUT_CAP) {
    return [{ label: "Maximum", value: dataMaximum }] satisfies InputCapOption[];
  }

  const options: InputCapOption[] = [
    { label: "Minimal", value: DEFAULT_TOPIC_INPUT_CAP },
  ];
  const raised = Math.round((DEFAULT_TOPIC_INPUT_CAP + dataMaximum) / 2);
  if (raised < dataMaximum) options.push({ label: "Raised", value: raised });
  options.push({ label: "Maximum", value: dataMaximum });
  return options;
}

export function chunkSearchResults(
  chunks: ChunkTopicMember[],
): FileMatches[] {
  const byPath = new Map<string, ChunkTopicMember[]>();
  for (const chunk of chunks) {
    const members = byPath.get(chunk.file_path);
    if (members) members.push(chunk);
    else byPath.set(chunk.file_path, [chunk]);
  }
  return [...byPath.entries()].map(([path, chunks]) => ({
    path,
    file_type: isPagedPath(path) ? "Pdf" : "PlainText",
    matches: chunks.map((chunk) => ({
      text_range:
        "TextFile" in chunk.origin ? chunk.extraction_byte_range : null,
      matched_text: chunk.chunk_text,
      context_before: "",
      context_after: "",
      origin: chunk.origin,
    })),
  }));
}

export function topicSearchResults(topic: ChunkTopic): FileMatches[] {
  return chunkSearchResults(topic.chunks);
}

interface ControlsProps {
  loading: boolean;
  result: ChunkTopicsResult | null;
  granularity: BookmarkClusterGranularity;
  onGranularityChange: (granularity: BookmarkClusterGranularity) => void;
}

export function TopicCloudControls({
  loading,
  result,
  granularity,
  onGranularityChange,
}: ControlsProps) {
  const inputCap = useSettingsStore(
    (state) =>
      state.settings?.semantic.topic_cloud_input_cap ??
      DEFAULT_TOPIC_INPUT_CAP,
  );
  const setInputCap = useSettingsStore((state) => state.setTopicCloudInputCap);
  const capOptions = inputCapOptions(result?.total_chunk_count, inputCap);
  const effectiveInputCap = result
    ? Math.min(inputCap, result.total_chunk_count)
    : inputCap;
  const capIndex = capOptions.reduce(
    (best, option, index) =>
      Math.abs(option.value - effectiveInputCap) <
      Math.abs(capOptions[best].value - effectiveInputCap)
        ? index
        : best,
    0,
  );
  const selectedCap = capOptions[capIndex];
  const granularityIndex = GRANULARITIES.indexOf(granularity);
  const granularityStatus = loading
    ? result
      ? "Adjusting…"
      : "Finding…"
    : result
      ? `${result.topics.length} ${result.topics.length === 1 ? "topic" : "topics"}`
      : "";

  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-[10px] text-[var(--text-dim)]">
        <span className="flex justify-between">
          <span>Input cap</span>
          <span>
            {selectedCap.label} · {effectiveInputCap.toLocaleString()}
          </span>
        </span>
        <input
          type="range"
          min={0}
          max={capOptions.length - 1}
          step={1}
          value={capIndex}
          disabled={loading || capOptions.length === 1}
          aria-label="Topic input cap"
          aria-valuetext={`${selectedCap.label} ${effectiveInputCap}`}
          onChange={(event) =>
            setInputCap(
              capOptions[Number(event.currentTarget.value)]?.value ??
                DEFAULT_TOPIC_INPUT_CAP,
            )
          }
          className="w-full accent-[var(--accent-blue)] disabled:opacity-50"
        />
      </label>

      <label className="block space-y-1 text-[10px] text-[var(--text-dim)]">
        <span className="flex justify-between">
          <span>{GRANULARITY_LABELS[granularity]}</span>
          <span aria-live="polite">{granularityStatus}</span>
        </span>
        <span className="flex items-center gap-2">
          <span className="text-[9px]">Fewer</span>
          <input
            type="range"
            min={0}
            max={GRANULARITIES.length - 1}
            step={1}
            value={granularityIndex}
            disabled={loading}
            aria-label="Topic granularity"
            aria-valuetext={GRANULARITY_LABELS[granularity]}
            onChange={(event) =>
              onGranularityChange(
                GRANULARITIES[Number(event.currentTarget.value)] ??
                  "much_fewer",
              )
            }
            className="min-w-0 flex-1 accent-[var(--accent-blue)] disabled:opacity-50"
          />
          <span className="text-[9px]">More</span>
        </span>
      </label>
    </div>
  );
}

interface TagsProps {
  loading: boolean;
  result: ChunkTopicsResult | null;
  selectedTopicKey: string | null;
  documentScoped?: boolean;
  onActivate: (topic: ChunkTopic) => void;
  onActivateCoverage?: (topic: ChunkTopic) => void;
}

export function TopicCloudTags({
  loading,
  result,
  selectedTopicKey,
  documentScoped = false,
  onActivate,
  onActivateCoverage,
}: TagsProps) {
  const namesExpected = useTopicNamesExpected();
  const weights = result?.topics.map((topic) => topic.chunk_count) ?? [];
  const minWeight = weights.length ? Math.min(...weights) : 0;
  const maxWeight = weights.length ? Math.max(...weights) : 0;
  // With no generated name coming, a topic is named by the words that set its
  // passages apart from the other topics'. Every topic's passages count
  // towards what is common, named or not.
  const keywordNames = useMemo(
    () =>
      namesExpected || !result
        ? null
        : keywordLabels(
            result.topics.map((topic) => topic.chunks.map((chunk) => chunk.chunk_text)),
          ),
    [namesExpected, result],
  );
  const tags = useMemo(
    () =>
      (result?.topics ?? []).map((topic, index) => {
        const scale =
          maxWeight === minWeight
            ? 0.5
            : (Math.sqrt(topic.chunk_count) - Math.sqrt(minWeight)) /
              (Math.sqrt(maxWeight) - Math.sqrt(minWeight));
        const keywords = topic.label ? null : (keywordNames?.[index] ?? null);
        return {
          topic,
          label: topic.label ?? keywords,
          fromKeywords: keywords !== null,
          fontSize: 13 + scale * 17,
        };
      }),
    [keywordNames, maxWeight, minWeight, result],
  );
  const unnamed = result?.topics.some((topic) => !topic.label) ?? false;
  const labelsPending = namesExpected && unnamed;
  const titleFor = (topic: ChunkTopic) => {
    const passageNoun = topic.chunk_count === 1 ? "passage" : "passages";
    if (!documentScoped) {
      const documentNoun =
        topic.distinct_document_count === 1 ? "document" : "documents";
      return `${topic.chunk_count} ${passageNoun} across ${topic.distinct_document_count} ${documentNoun}`;
    }
    return `${topic.chunk_count} ${passageNoun}`;
  };
  const coverageTitleFor = (topic: ChunkTopic) => {
    const coverage = topic.library_coverage;
    if (!coverage) return "";
    const percentage = coverage.eligible_document_count
      ? ` (${(
          (coverage.related_document_count /
            coverage.eligible_document_count) *
          100
        ).toLocaleString(undefined, { maximumFractionDigits: 1 })}%)`
      : "";
    const relatedNoun =
      coverage.related_document_count === 1 ? "document" : "documents";
    const eligibleNoun =
      coverage.eligible_document_count === 1 ? "document" : "documents";
    return `Show ${coverage.chunks.length.toLocaleString()} related passages from ${coverage.related_document_count.toLocaleString()} ${relatedNoun}. Coverage: ${coverage.related_document_count.toLocaleString()} out of ${coverage.eligible_document_count.toLocaleString()} other indexed ${eligibleNoun} in the full library${percentage}`;
  };

  if (!loading && result && result.topics.length === 0) {
    return <p className="text-xs text-[var(--text-dim)]">No topics found.</p>;
  }
  if (tags.length === 0) return null;

  return (
    <>
      {!namesExpected && unnamed && (
        <p className="mb-2 text-[10px] leading-snug text-[var(--text-dim)]">
          {tags.some(({ fromKeywords }) => fromKeywords)
            ? "Topics are named by their most distinctive words. A ready model under Settings → LLMs gives them descriptive names."
            : "A ready model under Settings → LLMs names topics."}
        </p>
      )}
      <div
        aria-label={
          documentScoped ? "Document topic cloud" : "Topic cloud"
        }
        aria-busy={loading || labelsPending}
        className={`flex flex-wrap items-center justify-center gap-x-3 gap-y-2 py-2 transition-opacity ${loading ? "opacity-50" : ""}`}
      >
        {tags.map(({ topic, label, fromKeywords, fontSize }) =>
          label ? (
            <span
              key={topic.cluster_key}
              className="inline-flex max-w-full items-baseline gap-1.5"
            >
              <button
                type="button"
                aria-pressed={selectedTopicKey === topic.cluster_key}
                title={
                  fromKeywords
                    ? `${titleFor(topic)}, named by its most distinctive words`
                    : titleFor(topic)
                }
                onClick={() => onActivate(topic)}
                style={{ fontSize: `${fontSize}px` }}
                className={`max-w-full rounded px-1.5 py-0.5 leading-tight transition-colors ${
                  selectedTopicKey === topic.cluster_key
                    ? "bg-[var(--accent-blue-muted)] text-[var(--accent-blue)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-main)]"
                }`}
              >
                {label}
              </button>
              {documentScoped && topic.library_coverage && (
                <button
                  type="button"
                  aria-label={`Show related passages for ${label}`}
                  title={coverageTitleFor(topic)}
                  onClick={() => onActivateCoverage?.(topic)}
                  className="whitespace-nowrap rounded-full bg-[var(--bg-active)] px-1.5 py-0.5 text-xs font-medium tabular-nums text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-main)]"
                >
                  {topic.library_coverage.related_document_count.toLocaleString()}{" "}
                  /{" "}
                  {topic.library_coverage.eligible_document_count.toLocaleString()}{" "}
                  docs
                </button>
              )}
            </span>
          ) : namesExpected ? (
            <button
              type="button"
              key={topic.cluster_key}
              aria-label="Open topic while label loads"
              aria-busy="true"
              title={titleFor(topic)}
              onClick={() => onActivate(topic)}
              style={{
                width: `${Math.round(fontSize * 4.5)}px`,
                height: `${Math.round(fontSize * 1.25)}px`,
              }}
              className="max-w-full animate-pulse rounded-full bg-[var(--bg-active)] opacity-70 transition-opacity hover:opacity-100"
            />
          ) : (
            // No name is coming, so the cluster is offered by the one property
            // it can state for itself: its size. Everything a named tag can do
            // it can do — the name was a handle on the passages, not the only
            // one, and losing it must not cost the coverage reading beside it.
            <span
              key={topic.cluster_key}
              className="inline-flex max-w-full items-baseline gap-1.5"
            >
              <button
                type="button"
                aria-pressed={selectedTopicKey === topic.cluster_key}
                aria-label={`Open unnamed topic of ${titleFor(topic)}`}
                title={titleFor(topic)}
                onClick={() => onActivate(topic)}
                style={{ fontSize: `${Math.round(fontSize * 0.8)}px` }}
                className={`max-w-full rounded px-1.5 py-0.5 font-medium leading-tight tabular-nums transition-colors ${
                  selectedTopicKey === topic.cluster_key
                    ? "bg-[var(--accent-blue-muted)] text-[var(--accent-blue)]"
                    : "text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-main)]"
                }`}
              >
                {topic.chunk_count.toLocaleString()}{" "}
                {topic.chunk_count === 1 ? "passage" : "passages"}
              </button>
              {documentScoped && topic.library_coverage && (
                <button
                  type="button"
                  aria-label={`Show related passages for this unnamed topic of ${titleFor(topic)}`}
                  title={coverageTitleFor(topic)}
                  onClick={() => onActivateCoverage?.(topic)}
                  className="whitespace-nowrap rounded-full bg-[var(--bg-active)] px-1.5 py-0.5 text-xs font-medium tabular-nums text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-main)]"
                >
                  {topic.library_coverage.related_document_count.toLocaleString()}{" "}
                  /{" "}
                  {topic.library_coverage.eligible_document_count.toLocaleString()}{" "}
                  docs
                </button>
              )}
            </span>
          ),
        )}
      </div>
    </>
  );
}

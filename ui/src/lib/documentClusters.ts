import type { DocumentCluster, DocumentClusters, FileSortDirection } from "./types";

/** Where one file stands: `part` is its cluster's place in the list, or the
 *  end for the files in none. */
interface ClusterPlace {
  part: number;
  /** What the part is headed with. */
  heading: string;
  id: string;
}

export type DocumentClusterIndex = Map<string, ClusterPlace>;

/** The clusters in the decision model's order when it has given one, and
 *  otherwise as they came: largest first. */
export function orderedClusters(result: DocumentClusters): DocumentCluster[] {
  if (result.sort.state !== "done") return result.clusters;
  const place = new Map(result.sort.order.map((key, at) => [key, at]));
  const at = (cluster: DocumentCluster) => {
    const found = place.get(cluster.cluster_key);
    if (found === undefined) throw new Error(`Cluster ${cluster.cluster_key} has no place in the order`);
    return found;
  };
  return [...result.clusters].sort((a, b) => at(a) - at(b));
}

/**
 * Descending reverses the clusters. What is in no cluster stays last either
 * way.
 */
export function indexDocumentClusters(
  result: DocumentClusters,
  direction: FileSortDirection,
  nameOf: (path: string) => string,
): DocumentClusterIndex {
  const clusters = orderedClusters(result);
  if (direction === "desc") clusters.reverse();
  const index: DocumentClusterIndex = new Map();
  clusters.forEach((cluster, part) => {
    const heading = cluster.label ?? `Like ${nameOf(cluster.representative)}`;
    for (const path of cluster.paths) {
      index.set(path, { part, heading, id: cluster.cluster_key });
    }
  });
  const rest = (paths: string[], part: number, heading: string) => {
    for (const path of paths) index.set(path, { part, heading, id: heading });
  };
  rest(result.unclustered, clusters.length, "In no cluster");
  rest(result.not_indexed, clusters.length + 1, "Not indexed");
  return index;
}

/** By cluster, and by name inside one. A file the clusters do not mention (the
 *  listing is newer than they are) goes last. */
export function sortByCluster<T extends { path: string }>(
  entries: T[],
  index: DocumentClusterIndex | null,
  compareNames: (left: string, right: string) => number,
): T[] {
  const part = (entry: T) => index?.get(entry.path)?.part ?? Number.MAX_SAFE_INTEGER;
  return [...entries].sort(
    (a, b) => part(a) - part(b) || compareNames(a.path, b.path),
  );
}

export function describeClusters(result: DocumentClusters): string {
  const { clusters, unclustered, not_indexed: missing } = result;
  if (clusters.length === 0 && unclustered.length === 0 && missing.length > 0) {
    return "None of these documents is in the semantic index.";
  }
  return [
    clusters.length === 0
      ? "No clusters found"
      : `${clusters.length} cluster${clusters.length === 1 ? "" : "s"}`,
    unclustered.length > 0 ? `${unclustered.length} in none` : null,
    missing.length > 0 ? `${missing.length} not indexed` : null,
  ].filter(Boolean).join(" · ");
}

/** How the clusters are ordered; null when there is no order to speak of. */
export function describeClusterSort({ clusters, sort }: DocumentClusters): string | null {
  if (clusters.length < 2) return null;
  switch (sort.state) {
    case "off":
      return "Largest first";
    case "waiting":
      return "Largest first until the decision model is loaded";
    case "too_many":
      return "Largest first: too many clusters for the decision model to compare";
    case "running":
      return `Finding what to study first… ${sort.done} of ${sort.total}`;
    case "done":
      return "What to study first at the top";
    case "failed":
      return `Largest first: the decision model failed (${sort.message})`;
  }
}

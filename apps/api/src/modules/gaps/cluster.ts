/**
 * Groups similar customer questions so the gaps report shows TOPICS ("refund timing, asked 9 times") instead of 9 rows.
 *
 * Average-linkage agglomerative clustering: repeatedly merge the two groups whose questions are, on average, most similar,
 * until no pair of groups averages >= threshold. Chosen over a cheaper greedy "join the nearest centroid" pass because on
 * real gemini-embedding-2 vectors the greedy pass wrongly merged different topics at every threshold where it also kept
 * paraphrases together (measurements in docs/decisions.md, ADR-104). Pure and synchronous: no I/O, easy to test.
 *
 * Cost: O(n^2) memory for the similarity matrix and roughly O(n^3) in the worst case; the caller caps n (MAX_ROWS), which
 * keeps this well under 100 ms at personal-site scale.
 */

export interface ClusterItem { id: string; vector: number[] | null }

/** Measured on two labelled question sets (one held out): 0 wrong merges, a few paraphrases left split. See ADR-104. */
export const GROUP_THRESHOLD = 0.8;

function normalise(v: number[]): number[] | null {
  let n = 0;
  for (const x of v) n += x * x;
  if (!Number.isFinite(n) || n === 0) return null;
  const s = 1 / Math.sqrt(n);
  return v.map((x) => x * s);
}

export function cosine(a: number[], b: number[]): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i]! * b[i]!;
  return d; // inputs are normalised
}

/**
 * Returns groups of item indexes. Items without a usable vector (null, zero, wrong length) are always alone: an ungrouped row is
 * honest, a wrongly grouped one hides a topic. Groups keep input order inside, and are returned in order of their first item.
 */
export function clusterQuestions(items: ClusterItem[], threshold = GROUP_THRESHOLD): number[][] {
  const dims = items.find((i) => i.vector && i.vector.length > 0)?.vector?.length ?? 0;
  const vecs = items.map((i) => (i.vector && i.vector.length === dims ? normalise(i.vector) : null));
  const idx = vecs.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);

  // similarity between every pair of embeddable items
  const sim = new Map<number, Float64Array>();
  for (const i of idx) {
    const row = new Float64Array(items.length);
    for (const j of idx) row[j] = cosine(vecs[i]!, vecs[j]!);
    sim.set(i, row);
  }
  // linkage[a][b] = SUM of pairwise similarities between clusters a and b; average = sum / (|a| * |b|)
  let clusters = idx.map((i) => [i]);
  let link = clusters.map((a) => clusters.map((b) => sim.get(a[0]!)![b[0]!]!));
  for (;;) {
    let best: [number, number] | null = null, bestAvg = -Infinity;
    for (let a = 0; a < clusters.length; a++) for (let b = a + 1; b < clusters.length; b++) {
      const avg = link[a]![b]! / (clusters[a]!.length * clusters[b]!.length);
      if (avg > bestAvg) { bestAvg = avg; best = [a, b]; }
    }
    if (!best || bestAvg < threshold) break;
    const [a, b] = best;
    // merged linkage to every other cluster is simply the sum of both parts' linkages
    const merged = link[a]!.map((v, k) => v + link[b]![k]!);
    clusters[a] = [...clusters[a]!, ...clusters[b]!].sort((x, y) => x - y);
    link[a] = merged;
    for (let k = 0; k < clusters.length; k++) link[k]![a] = merged[k]!;
    clusters.splice(b, 1);
    link.splice(b, 1);
    link = link.map((row) => row.filter((_, k) => k !== b));
  }
  const singles = vecs.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0).map((i) => [i]);
  return [...clusters, ...singles].sort((x, y) => x[0]! - y[0]!);
}

/** The most "central" member of a group (highest average similarity to the others): the best one-line title for the topic. */
export function medoid(items: ClusterItem[], group: number[]): number {
  if (group.length <= 2) return group[0]!;
  const vecs = new Map(group.map((i) => [i, items[i]!.vector ? normalise(items[i]!.vector!) : null]));
  let best = group[0]!, bestScore = -Infinity;
  for (const i of group) {
    const vi = vecs.get(i);
    if (!vi) continue;
    let s = 0;
    for (const j of group) if (j !== i && vecs.get(j)) s += cosine(vi, vecs.get(j)!);
    if (s > bestScore) { bestScore = s; best = i; }
  }
  return best;
}

/** Highest similarity between `v` and any of `others` (normalising both), or -1 when there is nothing to compare. */
export function maxSimilarity(v: number[] | null, others: (number[] | null)[]): number {
  const a = v ? normalise(v) : null;
  if (!a) return -1;
  let best = -1;
  for (const o of others) {
    const b = o && o.length === a.length ? normalise(o) : null;
    if (b) best = Math.max(best, cosine(a, b));
  }
  return best;
}

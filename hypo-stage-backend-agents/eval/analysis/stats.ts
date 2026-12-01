/**
 * Statistics for the analysis: F1, Jaccard, Fleiss' κ, percentiles and the cluster bootstrap.
 * Everything here is pure and deterministic (the bootstrap takes a seed).
 */

export interface Prf {
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

/** Precision, recall and F1 from (possibly fractional) counts; null where undefined. */
export function prf(tp: number, fp: number, fn: number): Prf {
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  // 2TP / (2TP + FP + FN) equals 2PR / (P + R) and is defined whenever anything was counted.
  const f1 = 2 * tp + fp + fn > 0 ? (2 * tp) / (2 * tp + fp + fn) : null;
  return { precision, recall, f1 };
}

/** Jaccard index of two sets; two empty sets agree completely. */
export function jaccardSets<T>(a: Iterable<T>, b: Iterable<T>): number {
  const A = new Set(a);
  const B = new Set(b);
  const union = new Set([...A, ...B]);
  if (union.size === 0) return 1;
  let both = 0;
  for (const x of A) if (B.has(x)) both++;
  return both / union.size;
}

/** Mean Jaccard index over all pairs of the given sets; null with fewer than two sets. */
export function meanPairwiseJaccard<T>(sets: Array<Iterable<T>>): number | null {
  const s = sets.map(x => [...x]);
  let sum = 0;
  let pairs = 0;
  for (let i = 0; i < s.length; i++) {
    for (let j = i + 1; j < s.length; j++) {
      sum += jaccardSets(s[i], s[j]);
      pairs++;
    }
  }
  return pairs > 0 ? sum / pairs : null;
}

/**
 * Fleiss' κ. `ratings[i]` lists the category each rating of item i received (here: one entry per
 * repetition). Items with fewer than two ratings are ignored; the number of ratings may vary
 * per item. Null when there is nothing to measure or every rating falls in one category.
 */
export function fleissKappa(ratings: string[][]): number | null {
  const items = ratings.filter(r => r.length >= 2);
  if (items.length === 0) return null;
  const totals = new Map<string, number>();
  let allRatings = 0;
  let sumP = 0;
  for (const r of items) {
    const counts = new Map<string, number>();
    for (const c of r) counts.set(c, (counts.get(c) ?? 0) + 1);
    let agree = 0;
    for (const [c, k] of counts) {
      agree += k * (k - 1);
      totals.set(c, (totals.get(c) ?? 0) + k);
    }
    sumP += agree / (r.length * (r.length - 1));
    allRatings += r.length;
  }
  const pBar = sumP / items.length;
  let pe = 0;
  for (const k of totals.values()) pe += (k / allRatings) ** 2;
  if (pe >= 1) return null;
  return (pBar - pe) / (1 - pe);
}

export function mean(values: number[]): number | null {
  return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

/** Percentile with linear interpolation between order statistics (p in [0, 1]). */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Small seeded PRNG (mulberry32), so that bootstrap draws can be reproduced. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable 32-bit hash of a string (FNV-1a), to derive one seed per scope. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Bootstrap draws over a fixed list of clusters: each draw lists, with replacement, as many
 * cluster indices as there are clusters. The same draws are reused for every model, which makes
 * comparisons between models paired.
 */
export function clusterDraws(clusterCount: number, draws: number, seed: number): Uint16Array[] {
  const random = mulberry32(seed);
  const out: Uint16Array[] = [];
  for (let d = 0; d < draws; d++) {
    const idx = new Uint16Array(clusterCount);
    for (let i = 0; i < clusterCount; i++) idx[i] = Math.floor(random() * clusterCount);
    out.push(idx);
  }
  return out;
}

export interface Estimate {
  value: number | null;
  lo: number | null;
  hi: number | null;
  /** Number of units (fixtures) the point estimate is computed on. */
  n: number;
}

/**
 * Percentile bootstrap interval of `metric` over clustered units. `clusters[i]` holds the units of
 * cluster i (the same cluster order the draws were made for). Draws where the metric is
 * undefined are skipped.
 */
export function bootstrap<U>(
  clusters: U[][],
  draws: Uint16Array[],
  metric: (units: U[]) => number | null,
  level = 0.95,
): Estimate {
  const all = clusters.flat();
  const value = all.length > 0 ? metric(all) : null;
  if (value === null) return { value, lo: null, hi: null, n: all.length };
  const values: number[] = [];
  for (const idx of draws) {
    const units: U[] = [];
    for (const i of idx) for (const u of clusters[i]) units.push(u);
    const v = metric(units);
    if (v !== null && Number.isFinite(v)) values.push(v);
  }
  const alpha = (1 - level) / 2;
  return { value, lo: percentile(values, alpha), hi: percentile(values, 1 - alpha), n: all.length };
}

/**
 * Paired bootstrap of metric(a) − metric(b). `clusters[i]` holds, for cluster i, the units of
 * model a and of model b (the fixtures both models have results for).
 */
export function pairedBootstrap<U>(
  clusters: Array<{ a: U[]; b: U[] }>,
  draws: Uint16Array[],
  metric: (units: U[]) => number | null,
  level = 0.95,
): Estimate {
  const diff = (sel: Array<{ a: U[]; b: U[] }>) => {
    const ma = metric(sel.flatMap(c => c.a));
    const mb = metric(sel.flatMap(c => c.b));
    return ma === null || mb === null ? null : ma - mb;
  };
  const value = diff(clusters);
  const n = clusters.reduce((s, c) => s + c.a.length, 0);
  if (value === null) return { value, lo: null, hi: null, n };
  const values: number[] = [];
  for (const idx of draws) {
    const v = diff(Array.from(idx, i => clusters[i]));
    if (v !== null && Number.isFinite(v)) values.push(v);
  }
  const alpha = (1 - level) / 2;
  return { value, lo: percentile(values, alpha), hi: percentile(values, 1 - alpha), n };
}

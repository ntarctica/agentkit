// Eval statistics. Pure functions, no I/O.

// Wilson score interval for a binomial proportion. n=0 -> [0, 1] (no information).
export function wilson(passes: number, n: number, z = 1.96): [number, number] {
  if (n <= 0) return [0, 1];
  const p = passes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  // Exact endpoints at the boundaries; float error otherwise leaves ~1e-17 residue.
  const lo = passes <= 0 ? 0 : Math.max(0, center - half);
  const hi = passes >= n ? 1 : Math.min(1, center + half);
  return [lo, hi];
}

// C(a,k)/C(n,k) = prod_{i<k} (a-i)/(n-i); 0 when a < k. Avoids large binomials.
function chooseRatio(a: number, n: number, k: number): number {
  if (a < k) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r *= (a - i) / (n - i);
  return r;
}

// Unbiased pass@k from n trials with c passes: P(at least one of k drawn without replacement passes).
export function passAtK(n: number, c: number, k: number): number {
  if (n <= 0) return 0;
  const kk = Math.max(1, Math.min(k, n));
  return 1 - chooseRatio(n - c, n, kk);
}

// Unbiased pass^k: P(all k drawn without replacement pass).
export function passHatK(n: number, c: number, k: number): number {
  if (n <= 0) return 0;
  const kk = Math.max(1, Math.min(k, n));
  return chooseRatio(c, n, kk);
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((x, y) => x - y);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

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

// Linear-interpolated quantile (R type 7) of an ascending-sorted array.
function quantileSorted(s: number[], q: number): number {
  const h = (s.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return s[lo] + (s[hi] - s[lo]) * (h - lo);
}

export interface PairedDiff {
  meanDiff: number; // mean(a - b)
  ci95: [number, number]; // percentile bootstrap, resampling pairs
}

// Paired bootstrap over units (tasks): resample the per-pair differences with replacement.
// Percentile CIs are anticonservative for small n; callers should gate on n.
export function bootstrapPairedDiff(a: number[], b: number[], iters = 2000, seed = 1): PairedDiff {
  if (a.length !== b.length) throw new Error(`bootstrapPairedDiff: length mismatch ${a.length} vs ${b.length}`);
  const n = a.length;
  if (n === 0) return { meanDiff: 0, ci95: [0, 0] };
  const d = a.map((x, i) => x - b[i]);
  const meanDiff = d.reduce((s, x) => s + x, 0) / n;
  const rand = mulberry32(seed);
  const means = new Array<number>(iters);
  for (let it = 0; it < iters; it++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += d[Math.floor(rand() * n)];
    means[it] = s / n;
  }
  means.sort((x, y) => x - y);
  return { meanDiff, ci95: [quantileSorted(means, 0.025), quantileSorted(means, 0.975)] };
}

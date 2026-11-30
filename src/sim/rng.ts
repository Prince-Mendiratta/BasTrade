// Wave 2 T1 — a tiny seeded PRNG (mulberry32). Every random choice in the simulator (slippage jitter,
// limit-fill probability, intrabar timing) draws from one of these, so a run is reproducible from its
// seed (printed in every run report).

/** A deterministic uniform [0, 1) generator for `seed`. */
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

/** Derive an independent sub-seed (e.g. per symbol) from a seed and a label. */
export function subSeed(seed: number, label: string): number {
  let h = seed >>> 0;
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 2654435761) >>> 0;
  return h;
}

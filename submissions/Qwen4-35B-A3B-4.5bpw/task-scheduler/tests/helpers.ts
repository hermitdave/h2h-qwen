/** Deterministic fake clock for tests. */
export class FakeClock {
  t: number;

  constructor(start = 1_000_000) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  set(t: number): void {
    if (t < this.t) throw new Error('FakeClock must be monotonic');
    this.t = t;
  }

  advance(ms: number): void {
    this.set(this.t + ms);
  }
}

/**
 * Deterministic PRNG (mulberry32). Used by the differential and stress tests
 * so failures are reproducible from a seed alone.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

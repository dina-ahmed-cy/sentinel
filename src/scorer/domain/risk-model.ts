import type { Transaction } from '../../shared/contracts/transaction';

/**
 * Synthetic CPU load standing in for model inference.
 *
 * This is NOT a trained fraud model and makes no accuracy claim. It is a small,
 * seeded, fixed-weight neural network evaluated many times with deterministic
 * input noise (an ensemble of perturbed passes). It exists to give the scorer a
 * realistic CPU-bound step (tens of milliseconds of pure JavaScript) so that
 * running it on the main thread visibly blocks the event loop.
 *
 * The output is deterministic: the same transaction always gets the same score,
 * on the main thread and in a worker thread alike.
 */

const FEATURES = 16;
const HIDDEN = 64;
const WEIGHT_SEED = 20261214;

/** Number of perturbed forward passes per transaction. Controls the CPU cost. */
export const DEFAULT_MODEL_PASSES = 1000;

/** Small, fast, seeded pseudo-random generator (mulberry32). */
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

/** FNV-1a hash of a string, used to seed per-transaction noise. */
export function hashString(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

interface Weights {
  w1: Float64Array; // HIDDEN x FEATURES
  b1: Float64Array;
  w2: Float64Array; // HIDDEN x HIDDEN
  b2: Float64Array;
  w3: Float64Array; // HIDDEN
  b3: number;
}

function buildWeights(): Weights {
  const rand = mulberry32(WEIGHT_SEED);
  const fill = (n: number, scale: number) => {
    const arr = new Float64Array(n);
    for (let i = 0; i < n; i++) arr[i] = (rand() * 2 - 1) * scale;
    return arr;
  };
  return {
    w1: fill(HIDDEN * FEATURES, 0.5),
    b1: fill(HIDDEN, 0.1),
    w2: fill(HIDDEN * HIDDEN, 0.2),
    b2: fill(HIDDEN, 0.1),
    w3: fill(HIDDEN, 0.3),
    b3: 0,
  };
}

// Built once per thread (module load), so the cost is not paid per call.
const WEIGHTS = buildWeights();

export function extractFeatures(tx: Transaction): Float64Array {
  const f = new Float64Array(FEATURES);
  const hour = new Date(tx.occurredAt).getUTCHours();
  f[0] = Math.log10(1 + Math.max(0, tx.amount)) / 5;
  f[1] = tx.country === tx.homeCountry ? 0 : 1;
  f[2] = tx.channel === 'online' ? 1 : 0;
  f[3] = hour / 23;
  f[4] = Number(tx.merchantCategory) / 9999 || 0;
  const cardHash = hashString(tx.cardRef);
  const merchantHash = hashString(tx.merchantCategory + tx.country);
  for (let i = 5; i < FEATURES; i++) {
    // Stable hashed features derived from the card and the merchant/country pair.
    // Each takes 2 bits from each hash and maps them to [0, 1].
    const shift = (i - 5) * 2;
    const cardBits = (cardHash >>> shift) & 0b11;
    const merchantBits = (merchantHash >>> shift) & 0b11;
    f[i] = (cardBits + merchantBits) / 6;
  }
  return f;
}

function forward(input: Float64Array, h1: Float64Array, h2: Float64Array): number {
  const { w1, b1, w2, b2, w3, b3 } = WEIGHTS;
  for (let j = 0; j < HIDDEN; j++) {
    let s = b1[j];
    const row = j * FEATURES;
    for (let i = 0; i < FEATURES; i++) s += w1[row + i] * input[i];
    h1[j] = s > 0 ? s : 0; // ReLU
  }
  for (let j = 0; j < HIDDEN; j++) {
    let s = b2[j];
    const row = j * HIDDEN;
    for (let i = 0; i < HIDDEN; i++) s += w2[row + i] * h1[i];
    h2[j] = Math.tanh(s);
  }
  let out = b3;
  for (let i = 0; i < HIDDEN; i++) out += w3[i] * h2[i];
  return 1 / (1 + Math.exp(-out)); // sigmoid
}

/**
 * Returns a probability-like value in [0, 1].
 * `passes` perturbed forward passes are averaged.
 */
export function runRiskModel(tx: Transaction, passes = DEFAULT_MODEL_PASSES): number {
  const base = extractFeatures(tx);
  const input = new Float64Array(FEATURES);
  const h1 = new Float64Array(HIDDEN);
  const h2 = new Float64Array(HIDDEN);
  const noise = mulberry32(hashString(tx.transactionId));
  let sum = 0;
  for (let p = 0; p < passes; p++) {
    for (let i = 0; i < FEATURES; i++) input[i] = base[i] + (noise() - 0.5) * 0.05;
    sum += forward(input, h1, h2);
  }
  return sum / passes;
}

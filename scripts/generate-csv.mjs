// Generates a seeded CSV of synthetic transactions (no real card data).
// Same --rows and --seed always give the same file (its sha256 is printed).
//   node scripts/generate-csv.mjs --rows 100000 --seed 42 --out data/bench/tx-100k.csv
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { once } from 'node:events';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const rows = Number(arg('rows', '10000'));
const seed = Number(arg('seed', '42'));
const out = arg('out', 'data/sample.csv');
if (!Number.isInteger(rows) || rows < 1) throw new Error('--rows must be a positive integer');

// mulberry32, the same PRNG the scorer uses
function prng(s) {
  let a = s >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = prng(seed);
const pick = (list) => list[Math.floor(rand() * list.length)];
const MCC_NORMAL = ['5411', '5812', '5541', '5912', '4111', '5651'];
const MCC_RISKY = ['7995', '4829', '6051', '5944'];
const COUNTRIES = ['EG', 'EG', 'EG', 'EG', 'SA', 'AE', 'GB', 'US', 'DE'];

mkdirSync(dirname(out), { recursive: true });
const file = createWriteStream(out);
const hash = createHash('sha256');
const write = async (line) => {
  hash.update(line);
  if (!file.write(line)) await once(file, 'drain'); // respect backpressure
};

await write('transactionId,cardRef,amount,currency,merchantCategory,country,homeCountry,channel,occurredAt\n');
const start = Date.UTC(2026, 10, 1);
for (let i = 0; i < rows; i++) {
  const risky = rand() < 0.08;
  const amount = risky ? (1000 + rand() * 9000).toFixed(2) : (5 + rand() * 600).toFixed(2);
  const country = risky ? pick(['AE', 'GB', 'US', 'DE']) : pick(COUNTRIES);
  const occurredAt = new Date(start + Math.floor(rand() * 30 * 86400) * 1000).toISOString().replace('.000Z', 'Z');
  const line = [
    `tx-${seed}-${i}`,
    `card-${Math.floor(rand() * 5000)}`,
    amount,
    'EGP',
    risky ? pick(MCC_RISKY) : pick(MCC_NORMAL),
    country,
    'EG',
    rand() < (risky ? 0.8 : 0.3) ? 'online' : 'card_present',
    occurredAt,
  ].join(',');
  await write(line + '\n');
}
file.end();
await once(file, 'finish');
console.log(JSON.stringify({ out, rows, seed, sha256: hash.digest('hex') }));

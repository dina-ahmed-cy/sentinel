// Writes dist/build-info.json with the git commit being built, so /health can
// report exactly which commit is running. "-dirty" marks uncommitted changes.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

function git(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

const sha = git(['rev-parse', 'HEAD']) || process.env.GIT_COMMIT || 'unknown';
const dirty = git(['status', '--porcelain', '--', 'src', 'package.json', 'package-lock.json']) !== '';
const info = { commit: dirty && sha !== 'unknown' ? `${sha}-dirty` : sha, builtAt: new Date().toISOString() };
writeFileSync(new URL('../dist/build-info.json', import.meta.url), JSON.stringify(info, null, 2) + '\n');
console.log(`build-info: ${info.commit}`);

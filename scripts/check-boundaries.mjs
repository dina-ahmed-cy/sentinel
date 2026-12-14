// Enforces the architecture's dependency rules by reading import statements.
// Fails (exit 1) on any violation. Rules:
//  1. Domain code (src/scorer/domain) is pure: no NestJS, no AWS SDK, no adapters, no I/O modules.
//  2. Only AWS adapters and composition roots import @aws-sdk/*.
//  3. The two services never import each other's code.
//  4. Shared code does not depend on either service or on adapters.
//  5. Adapters depend only on shared ports/contracts, never on service code.
//  6. Service code reaches adapters only through composition roots (main.ts, *.module.ts, *-cli.ts).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ROOT } from './lib/bench-utils.mjs';

const SRC = join(ROOT, 'src');
const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : f.endsWith('.ts') ? [join(dir, f)] : []));
const rel = (p) => relative(ROOT, p).split(sep).join('/');
const isCompositionRoot = (file) => /(^|\/)(main|[\w-]+\.module|[\w-]+-cli)\.ts$/.test(file);

const violations = [];
for (const abs of walk(SRC)) {
  const file = rel(abs);
  const source = readFileSync(abs, 'utf8');
  const specifiers = [...source.matchAll(/(?:from\s+|import\s+|require\()['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const spec of specifiers) {
    const target = spec.startsWith('.') ? rel(resolve(dirname(abs), spec)) : spec;
    const fail = (rule) => violations.push(`${file}: imports "${spec}" (${rule})`);

    if (file.startsWith('src/scorer/domain/')) {
      if (spec.startsWith('@nestjs/') || spec.startsWith('@aws-sdk/')) fail('rule 1: domain must not import frameworks or SDKs');
      if (['node:fs', 'node:fs/promises', 'node:http', 'node:net'].includes(spec)) fail('rule 1: domain must not do I/O');
      if (spec.startsWith('.') && !target.startsWith('src/scorer/domain/') && !target.startsWith('src/shared/contracts/')) fail('rule 1: domain may import only domain and shared contracts');
    }
    if (spec.startsWith('@aws-sdk/') && !file.startsWith('src/adapters/aws/') && !isCompositionRoot(file)) fail('rule 2: AWS SDK only in AWS adapters and composition roots');
    if (file.startsWith('src/api/') && target.startsWith('src/scorer/')) fail('rule 3: api must not import scorer code');
    if (file.startsWith('src/scorer/') && target.startsWith('src/api/')) fail('rule 3: scorer must not import api code');
    if (file.startsWith('src/shared/') && /^src\/(api|scorer|adapters)\//.test(target)) fail('rule 4: shared must not depend on services or adapters');
    if (file.startsWith('src/adapters/') && /^src\/(api|scorer)\//.test(target)) fail('rule 5: adapters must not depend on service code');
    if (/^src\/(api|scorer)\//.test(file) && target.startsWith('src/adapters/') && !isCompositionRoot(file)) fail('rule 6: only composition roots wire adapters');
  }
}

if (violations.length) {
  console.error(`architecture boundary violations (${violations.length}):\n` + violations.join('\n'));
  process.exit(1);
}
console.log(`architecture boundaries OK (${walk(SRC).length} files checked)`);

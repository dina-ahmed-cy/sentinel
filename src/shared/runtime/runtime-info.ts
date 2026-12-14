import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Facts about the running process that /health reports, so a recorded
 * health response proves which commit ran where.
 */
export interface RuntimeInfo {
  commit: string;
  builtAt: string;
  instanceId: string;
  region: string;
  node: string;
}

/** dist/build-info.json is written by scripts/write-build-info.mjs at build time. */
export function readBuildInfo(): { commit: string; builtAt: string } {
  try {
    // __dirname is dist/src/shared/runtime at run time.
    const raw = readFileSync(join(__dirname, '..', '..', '..', 'build-info.json'), 'utf8');
    const parsed = JSON.parse(raw) as { commit?: string; builtAt?: string };
    return { commit: parsed.commit ?? 'unknown', builtAt: parsed.builtAt ?? 'unknown' };
  } catch {
    return { commit: 'unknown', builtAt: 'unknown' };
  }
}

/**
 * Reads the EC2 instance id from the instance metadata service (IMDSv2:
 * a session token first, then the metadata request). Returns "local" when
 * not on EC2. Times out quickly so local start-up is not delayed.
 */
export async function readInstanceId(onAws: boolean): Promise<string> {
  if (!onAws) return 'local';
  const base = 'http://169.254.169.254/latest';
  try {
    const tokenRes = await fetch(`${base}/api/token`, {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
      signal: AbortSignal.timeout(1000),
    });
    const token = await tokenRes.text();
    const idRes = await fetch(`${base}/meta-data/instance-id`, {
      headers: { 'X-aws-ec2-metadata-token': token },
      signal: AbortSignal.timeout(1000),
    });
    return idRes.ok ? await idRes.text() : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export const RUNTIME_INFO = Symbol('RUNTIME_INFO');

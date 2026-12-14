import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative } from 'node:path';
import type { Readable } from 'node:stream';
import type { ObjectStore } from '../../shared/ports';

/** Local stand-in for S3: object keys are files under a base directory. */
export class FsObjectStore implements ObjectStore {
  constructor(private readonly baseDir: string) {}

  async readAll(key: string): Promise<Buffer> {
    return readFile(this.resolve(key));
  }

  async openStream(key: string): Promise<Readable> {
    const path = this.resolve(key);
    const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
    // Surface "file not found" as a rejected promise instead of a later stream error.
    await new Promise<void>((resolve, reject) => {
      stream.once('open', () => resolve());
      stream.once('error', reject);
    });
    return stream;
  }

  /** Rejects keys that would escape the base directory (for example "../secret"). */
  private resolve(key: string): string {
    if (isAbsolute(key)) throw new Error('object key must be relative');
    const full = normalize(join(this.baseDir, key));
    const rel = relative(this.baseDir, full);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('object key escapes the data directory');
    return full;
  }
}

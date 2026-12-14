import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import type { ObjectStore } from '../../shared/ports';

/** Reads import files from the S3 bucket created by the stack. */
export class S3ObjectStore implements ObjectStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async readAll(key: string): Promise<Buffer> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!result.Body) throw new Error(`S3 object ${key} has no body`);
    return Buffer.from(await result.Body.transformToByteArray());
  }

  async openStream(key: string): Promise<Readable> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    // In Node.js the SDK returns the body as a Readable stream; bytes are pulled
    // from the network as the consumer reads, so backpressure reaches the socket.
    if (!(result.Body instanceof Readable)) throw new Error(`S3 object ${key} did not return a stream`);
    return result.Body;
  }
}

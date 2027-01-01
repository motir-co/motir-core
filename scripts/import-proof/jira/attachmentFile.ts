// The bytes of a fixture attachment (MOTIR-9331). The fixture records only a
// name, a type and a size, and leaves the file to the loader; the import proof
// then checks all three, so the size is exact and a PNG is a real PNG.
import { crc32, deflateSync } from 'node:zlib';
import type { FixtureAttachment } from '../../../tests/fixtures/importSample/types';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A chunk's length, type and checksum: 4 bytes each. */
const PNG_CHUNK_OVERHEAD = 12;

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

/** A 1×1 grey PNG, padded to `byteSize` with a comment chunk every reader skips. */
function png(byteSize: number): Buffer {
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
  const head = Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', header)]);
  const tail = Buffer.concat([
    pngChunk('IDAT', deflateSync(Buffer.from([0, 0x80]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const keyword = Buffer.from('Comment\0', 'latin1');
  const padding = byteSize - head.length - tail.length - PNG_CHUNK_OVERHEAD - keyword.length;
  if (padding < 0) throw new Error(`a PNG of ${byteSize} bytes is too small to build`);
  return Buffer.concat([
    head,
    pngChunk('tEXt', Buffer.concat([keyword, Buffer.alloc(padding, 0x20)])),
    tail,
  ]);
}

/** A file of exactly the attachment's type and size. */
export function attachmentBytes(attachment: FixtureAttachment): Buffer {
  const { contentType, byteSize, filename } = attachment;
  if (contentType === 'image/png') return png(byteSize);
  if (contentType === 'text/plain') return Buffer.alloc(byteSize, `${filename} sample line\n`);
  throw new Error(`attachment ${filename}: no generator for content type '${contentType}'`);
}

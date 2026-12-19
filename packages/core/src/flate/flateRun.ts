import type { Md5 } from '../hash/md5.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocate, allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { createMd5 } from '../hash/md5.ts';
import { streamBytesFromSpans } from '../object/streamBytes.ts';

import { updateAdler32 } from './adler32.ts';
import { BitWriter } from './bitWriter.ts';
import { writeCompressedBlock } from './deflateBlock.ts';
import { tokenize } from './lz77.ts';

/**
 * Bytes compressed once into DEFLATE blocks that stand on their own, so that `joinFlateRuns` can put them in any number of zlib streams, beside other runs and in any order, without compressing them again.
 * Holds compressed bytes only, and belongs to no document.
 */
export interface FlateRun {
  readonly kind: 'FlateRun';
  /** The number of bytes compressed. */
  readonly byteLength: number;
  /** The MD5 digest of the bytes compressed, a new array on each call. */
  readonly md5: () => Uint8Array<ArrayBuffer>;
}

/** Compresses bytes pushed in pieces into one `FlateRun`. */
export interface FlateRunEncoder {
  /** Compresses the next bytes, which can be changed after the call; how the bytes are divided between calls does not change the run. A value that is not a Uint8Array throws InvalidArgumentError with reason `invalid-stream-data`, and a call after `finish` InvalidArgumentError without a reason. */
  readonly push: (data: Uint8Array) => void;
  /** Ends the run. A second call throws InvalidArgumentError without a reason. */
  readonly finish: () => FlateRun;
}

interface FlateRunRecord {
  /** Whole bytes of DEFLATE blocks, none of them final and none reaching back past the run's first byte. */
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly checksum: number;
  readonly byteLength: number;
}

// Smaller than the blocks of deflateZlib, since several runs are often written at once and each holds one block of input and its tokens.
const BLOCK_BYTES = 256 * 1024;
// The level deflateZlib defaults to, which the zlib header names (RFC 1950, 2.2, FLEVEL).
const LEVEL = 6;
const ADLER_MODULUS = 65_521;

const records = new WeakMap<FlateRun, FlateRunRecord>();

// Made outside the encoder, whose block and tokens the run's closure would otherwise keep alive for as long as the run.
const flateRun = (record: FlateRunRecord, digest: Uint8Array<ArrayBuffer>): FlateRun => {
  const run: FlateRun = Object.freeze({ kind: 'FlateRun', byteLength: record.byteLength, md5: () => digest.slice() });
  records.set(run, record);
  return run;
};

// The smallest buffer an encoder starts with, which a run of a few lines of text fits.
const FIRST_BLOCK_BYTES = 1024;

/** Starts a run. The encoder holds at most 256 KiB of input, its tokens and the compressed bytes. */
export const createFlateRunEncoder = (): FlateRunEncoder => {
  const writer = new BitWriter();
  const chunks: Array<Uint8Array> = [];
  let block = new Uint8Array(0);
  const hash: Md5 = createMd5();
  let tokens = new Uint32Array(0);
  let used = 0;
  let checksum = 1;
  let byteLength = 0;
  let finished = false;
  const refuseFinished = (): void => {
    if (finished) {
      throw new InvalidArgumentError('the flate run is finished');
    }
  };
  const drain = (): void => {
    const chunk = writer.drain();
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
  };
  // Matches are found within a block only, so a run never refers to bytes before its first.
  const encode = (): void => {
    if (used > 0) {
      // A block never has more tokens than bytes.
      tokens = tokens.length < used ? allocate(Uint32Array, block.length, 'the tokens of a flate run block') : tokens;
      const count = tokenize(block.subarray(0, used), LEVEL, tokens);
      writeCompressedBlock(writer, { words: tokens, count }, false);
      used = 0;
      drain();
    }
  };
  return {
    push: (data): void => {
      refuseFinished();
      if (!isUint8Array(data)) {
        throw new InvalidArgumentError('flate run data must be a Uint8Array', 'invalid-stream-data');
      }
      const bytes = borrowBytes(data);
      checksum = updateAdler32(checksum, bytes);
      hash.update(bytes);
      byteLength += bytes.length;
      for (let offset = 0; offset < bytes.length;) {
        const length = Math.min(bytes.length - offset, BLOCK_BYTES - used);
        if (block.length < used + length) {
          const grown = allocateBytes(Math.min(BLOCK_BYTES, Math.max(FIRST_BLOCK_BYTES, used + length, block.length * 2)), 'a flate run block');
          grown.set(block.subarray(0, used));
          block = grown;
        }
        block.set(bytes.subarray(offset, offset + length), used);
        used += length;
        offset += length;
        if (used === BLOCK_BYTES) {
          encode();
        }
      }
    },
    finish: (): FlateRun => {
      refuseFinished();
      finished = true;
      encode();
      if (byteLength > 0) {
        // RFC 1951, 3.2.4: an empty stored block that is not final, after which the next block starts on a byte boundary.
        writer.writeBits(0, 3);
        writer.alignByte();
        writer.writeBytes(Uint8Array.of(0, 0, 0xff, 0xff));
        drain();
      }
      return flateRun({ chunks, checksum, byteLength }, hash.digest());
    },
  };
};

const recordOf = (run: FlateRun): FlateRunRecord => {
  const record = records.get(run);
  if (record === undefined) {
    throw new InvalidArgumentError('a joined run was not made by createFlateRunEncoder');
  }
  return record;
};

// RFC 1950, 8.2 and 9: the checksum of two byte sequences joined, from their own checksums and the length of the second. The first sum counts 1 and every byte, and the second adds the first sum once for each byte, so the first sequence's bytes are counted again once for each byte of the second.
const joinedChecksum = (left: number, right: number, rightLength: number): number => {
  const leftFirst = left % 65_536;
  const rightFirst = right % 65_536;
  const first = (leftFirst + rightFirst + ADLER_MODULUS - 1) % ADLER_MODULUS;
  // Both factors are below 2^16, so the product is exact.
  const carried = ((rightLength % ADLER_MODULUS) * ((leftFirst + ADLER_MODULUS - 1) % ADLER_MODULUS)) % ADLER_MODULUS;
  const second = (Math.floor(left / 65_536) + Math.floor(right / 65_536) + carried) % ADLER_MODULUS;
  return second * 65_536 + first;
};

/**
 * One zlib stream whose data is the runs' bytes joined in order, which a FlateDecode stream holds (RFC 1950 and 1951; ISO 32000-1:2008, 7.4.4).
 * The spans are the runs' own arrays, shared by every stream that joins them, so leave them unchanged. A run can be joined more than once. A value that is not a FlateRun throws InvalidArgumentError without a reason.
 */
export const joinFlateRuns = (runs: Iterable<FlateRun>): MemoryStreamBytes => {
  const header = Uint8Array.of(0x78, 0x9c);
  const spans: Array<Uint8Array> = [header];
  let checksum = 1;
  for (const run of runs) {
    const record = recordOf(run);
    spans.push(...record.chunks);
    checksum = joinedChecksum(checksum, record.checksum, record.byteLength);
  }
  // RFC 1951, 3.2.3 and 3.2.6: a final block with the fixed codes that holds its end-of-block code alone.
  const trailer = Uint8Array.of(0x03, 0x00, 0, 0, 0, 0);
  new DataView(trailer.buffer).setUint32(2, checksum);
  spans.push(trailer);
  return streamBytesFromSpans(
    spans,
    spans.reduce((total, span) => total + span.length, 0),
  );
};

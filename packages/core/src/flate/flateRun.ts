import type { Md5 } from '../hash/md5.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { DeflateOptions } from './deflate.ts';
import type { FinalBlock, FlateWarning } from './inflate.ts';

import { borrowBytes, fixedBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { createMd5 } from '../hash/md5.ts';
import { streamBytesFromSpans } from '../object/streamBytes.ts';

import { updateAdler32 } from './adler32.ts';
import { BitWriter } from './bitWriter.ts';
import { compressionLevel, writeStored } from './deflate.ts';
import { writeCompressedBlock } from './deflateBlock.ts';
import { decodeChunks } from './inflate.ts';
import { TokenBuffer, tokenize } from './lz77.ts';

/**
 * Bytes compressed once into DEFLATE blocks that stand on their own, so that `joinFlateRuns` can put them in any number of zlib streams, beside other runs and in any order, without compressing them again.
 * Holds compressed bytes only, and belongs to no document.
 */
export interface FlateRun {
  readonly kind: 'FlateRun';
  /** The number of bytes compressed. */
  readonly byteLength: number;
  /** The Adler-32 checksum of the bytes compressed (RFC 1950, 8.2 and 9), an unsigned 32-bit integer, 1 for a run of no bytes, with or without a digest. */
  readonly adler32: number;
  /** Which digest of the bytes compressed the run holds: `'md5'`, or `'none'` for a run made with `md5: false`. */
  readonly digest: 'md5' | 'none';
  /** The MD5 digest of the bytes compressed, a new array on each call. A run whose `digest` is `'none'` has none, and the call throws InvalidArgumentError without a reason. The Illustrator writer accepts such a run and identifies it by the MD5 digest of its Adler-32 checksum and byte length (RFC 1950, 2.2) rather than of its bytes. */
  readonly md5: () => Uint8Array<ArrayBuffer>;
}

/** How a run is made. An invalid level, or an `md5` that is not a boolean, throws InvalidArgumentError without a reason. At level 0 a run is stored blocks, which end on a byte boundary as every run does. */
export interface FlateRunOptions extends DeflateOptions {
  /** Whether to compute the digest `FlateRun.md5` returns; defaults to true. On data that compresses well the digest can take as long as the compression, so pass false when nothing reads it. */
  md5?: boolean;
}

/** Compresses bytes pushed in pieces into one `FlateRun`. */
export interface FlateRunEncoder {
  /** Compresses the next bytes, which can be changed after the call; how the bytes are divided between calls does not change the run. A value that is not a Uint8Array throws InvalidArgumentError with reason `invalid-stream-data`, and a call after `finish` InvalidArgumentError without a reason. */
  readonly push: (data: Uint8Array) => void;
  /** Ends the run. A second call throws InvalidArgumentError without a reason. */
  readonly finish: () => FlateRun;
}

interface FlateRunRecord {
  /** Whole bytes of DEFLATE blocks, of any level, none of them final and none reaching back past the run's first byte. */
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly checksum: number;
  readonly byteLength: number;
}

// Smaller than the blocks of deflateZlib, since several runs are often written at once and each holds one block of input and its tokens.
const BLOCK_BYTES = 256 * 1024;
// RFC 1951, 3.2.4: the most whole stored blocks, of 65,535 bytes each, that fit in BLOCK_BYTES, so that only a run's last stored block is shorter.
const STORED_BLOCK_BYTES = 4 * 65_535;
const ADLER_MODULUS = 65_521;

const records = new WeakMap<FlateRun, FlateRunRecord>();

// Made outside the encoder, whose block and tokens the run's closure would otherwise keep alive for as long as the run.
const flateRun = (record: FlateRunRecord, digest: Uint8Array<ArrayBuffer> | undefined): FlateRun => {
  const run: FlateRun = Object.freeze({
    kind: 'FlateRun',
    byteLength: record.byteLength,
    adler32: record.checksum,
    digest: digest === undefined ? 'none' : 'md5',
    md5: () => {
      if (digest === undefined) {
        throw new InvalidArgumentError('the flate run was made with md5: false, so it has no digest');
      }
      return digest.slice();
    },
  });
  records.set(run, record);
  return run;
};

const digestWanted = (options?: FlateRunOptions): boolean => {
  const wanted: unknown = options?.md5 ?? true;
  if (typeof wanted !== 'boolean') {
    throw new InvalidArgumentError('the md5 option of a flate run must be a boolean');
  }
  return wanted;
};

// The smallest buffer an encoder starts with, which a run of a few lines of text fits.
const FIRST_BLOCK_BYTES = 1024;

/** Starts a run, at level 6 and with its digest unless the options say otherwise. The encoder holds at most 256 KiB of input, its tokens and the compressed bytes. */
export const createFlateRunEncoder = (options?: FlateRunOptions): FlateRunEncoder => {
  const level = compressionLevel(options);
  const hash: Md5 | undefined = digestWanted(options) ? createMd5() : undefined;
  const blockBytes = level === 0 ? STORED_BLOCK_BYTES : BLOCK_BYTES;
  const writer = new BitWriter();
  const chunks: Array<Uint8Array> = [];
  let block = new Uint8Array(0);
  const tokens = new TokenBuffer();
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
  const encode = (input: Uint8Array): void => {
    if (level === 0) {
      writeStored(writer, input, false);
    } else {
      tokenize(input, level, tokens);
      writeCompressedBlock(writer, tokens, false);
    }
    drain();
  };
  return {
    push: (data): void => {
      refuseFinished();
      if (!isUint8Array(data)) {
        throw new InvalidArgumentError('flate run data must be a Uint8Array', 'invalid-stream-data');
      }
      const bytes = borrowBytes(data);
      checksum = updateAdler32(checksum, bytes);
      hash?.update(bytes);
      byteLength += bytes.length;
      for (let offset = 0; offset < bytes.length;) {
        const length = Math.min(bytes.length - offset, blockBytes - used);
        // A complete block is consumed before push returns, so only partial blocks need a copy.
        if (length === blockBytes) {
          encode(bytes.subarray(offset, offset + length));
          offset += length;
          continue;
        }
        if (block.length < used + length) {
          const grown = allocateBytes(Math.min(blockBytes, Math.max(FIRST_BLOCK_BYTES, used + length, block.length * 2)), 'a flate run block');
          grown.set(block.subarray(0, used));
          block = grown;
        }
        block.set(bytes.subarray(offset, offset + length), used);
        used += length;
        offset += length;
        if (used === blockBytes) {
          encode(block);
          used = 0;
        }
      }
    },
    finish: (): FlateRun => {
      refuseFinished();
      finished = true;
      if (used > 0) {
        encode(block.subarray(0, used));
      }
      // Stored blocks, which are all a run holds at level 0, end on a byte boundary already.
      if (byteLength > 0 && level > 0) {
        // RFC 1951, 3.2.4: an empty stored block that is not final, after which the next block starts on a byte boundary.
        writer.writeBits(0, 3);
        writer.alignByte();
        writer.writeBytes(Uint8Array.of(0, 0, 0xff, 0xff));
        drain();
      }
      return flateRun({ chunks, checksum, byteLength }, hash?.digest());
    },
  };
};

// The blocks of a zlib stream's deflate data as a run's chunks, which the stream's own bytes are shared into wherever they need no change. Positions are in bits from the start of the deflate data.
const adoptedChunks = (deflate: Uint8Array, block: FinalBlock): Array<Uint8Array> => {
  const chunks: Array<Uint8Array> = [];
  const share = (start: number, end: number): void => {
    if (end > start) {
      chunks.push(deflate.subarray(start, end));
    }
  };
  const first = Math.floor(block.header / 8);
  const headerBit = block.header % 8;
  share(0, first);
  if (block.type === 0) {
    // RFC 1951, 3.2.4: LEN follows the 3 header bits at the next byte boundary, so a header at bit 6 or 7 reaches into a second byte. BFINAL, BTYPE 00 and the padding are all cleared, and the bits before the header, of the block before it, are kept.
    const length = Math.ceil((block.header + 3) / 8);
    const copy = deflate.slice(first, length);
    copy.fill(0, 1);
    copy[0] = (copy[0] ?? 0) & ((1 << headerBit) - 1);
    chunks.push(copy);
    share(length, block.end / 8);
    return chunks;
  }
  // A fixed block holds at least its 3 header bits and the 7-bit end-of-block code (RFC 1951, 3.2.6), and a dynamic block its 3 header bits and 14 bits of HLIT, HDIST and HCLEN (RFC 1951, 3.2.7), so either ends past the byte of its header.
  const header = deflate.slice(first, first + 1);
  header[0] = (header[0] ?? 0) & ~(1 << headerBit) & 255;
  chunks.push(header);
  const whole = Math.floor(block.end / 8);
  share(first + 1, whole);
  const endBit = block.end % 8;
  if (endBit > 0) {
    const last = deflate.slice(whole, whole + 1);
    last[0] = (last[0] ?? 0) & ((1 << endBit) - 1);
    // RFC 1951, 3.2.3 and 3.2.4: an empty stored block that is not final, whose 3 header bits are the zeros above the end, and reach into one more zero byte from bit 6, then LEN 0 and NLEN at the next byte boundary.
    chunks.push(last, endBit <= 5 ? Uint8Array.of(0, 0, 0xff, 0xff) : Uint8Array.of(0, 0, 0, 0xff, 0xff));
  }
  return chunks;
};

/**
 * A run of the deflate blocks a zlib stream holds, sharing the stream's bytes, which must stay unchanged; a view of a resizable or shared buffer is copied first.
 * The stream is inflated once in 64 KiB pieces, each given to `onBytes`, to check it as zlib's inflate would, with its trees (RFC 1950 and 1951). A malformed or truncated stream, a wrong checksum or bytes after it throw ParseError, a preset dictionary UnsupportedFeatureError, and more than `byteLength` bytes ResourceLimitError with reason `max-output-bytes`.
 */
export const adoptZlibRun = (
  data: Uint8Array,
  {
    byteLength,
    onBytes,
    options,
  }: { readonly byteLength: number; readonly onBytes: (bytes: Uint8Array) => void; readonly options: Pick<FlateRunOptions, 'md5'> | undefined },
): FlateRun => {
  // The bytes retained are the ones scanned, so a buffer copied because it can change cannot change between the scan and the run.
  const bytes = fixedBytes(data);
  const hash = digestWanted(options) ? createMd5() : undefined;
  const warnings: Array<FlateWarning> = [];
  const chunks = decodeChunks(bytes, byteLength, 'zlib', warnings);
  let inflated = 0;
  let step = chunks.next();
  while (step.done !== true) {
    hash?.update(step.value);
    inflated += step.value.length;
    onBytes(step.value);
    step = chunks.next();
  }
  const [warning] = warnings;
  if (warning !== undefined) {
    throw new ParseError(`the zlib trailer is refused: ${warning.code}`, warning.offset, 'stream-data');
  }
  const deflate = bytes.subarray(2);
  // RFC 1950, 2.2: the Adler-32 that follows the deflate data, which the decode found equal to that of the bytes inflated.
  const trailer = Math.ceil(step.value.end / 8);
  const checksum = new DataView(deflate.buffer, deflate.byteOffset + trailer, 4).getUint32(0);
  return flateRun({ chunks: adoptedChunks(deflate, step.value), checksum, byteLength: inflated }, hash?.digest());
};

const recordOf = (run: FlateRun): FlateRunRecord => {
  const record = records.get(run);
  if (record === undefined) {
    throw new InvalidArgumentError('a joined run was not made by createFlateRunEncoder or taken from an image plane');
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

/** A run of `byteLength` bytes that repeat `unit`, the last copy cut short where they do not divide. The unit is compressed once and every whole copy shares its blocks, so a level below 1 shares stored bytes too; only a digest reads every byte. */
export const repeatedFlateRun = (unit: Uint8Array, byteLength: number, options?: FlateRunOptions): FlateRun => {
  const hash = digestWanted(options) ? createMd5() : undefined;
  const compressed = (bytes: Uint8Array): FlateRunRecord => {
    const encoder = createFlateRunEncoder({ ...options, md5: false });
    encoder.push(bytes);
    return recordOf(encoder.finish());
  };
  const whole = compressed(unit);
  const rest = byteLength % unit.length;
  const chunks: Array<Uint8Array> = [];
  let checksum = 1;
  const append = (record: FlateRunRecord, bytes: Uint8Array): void => {
    chunks.push(...record.chunks);
    checksum = joinedChecksum(checksum, record.checksum, record.byteLength);
    hash?.update(bytes);
  };
  for (let left = byteLength; left >= unit.length; left -= unit.length) {
    append(whole, unit);
  }
  if (rest > 0) {
    const bytes = unit.subarray(0, rest);
    append(compressed(bytes), bytes);
  }
  return flateRun({ chunks, checksum, byteLength }, hash?.digest());
};

/**
 * One zlib stream whose data is the runs' bytes joined in order, which a FlateDecode stream holds (RFC 1950 and 1951; ISO 32000-1:2008, 7.4.4).
 * Runs of different levels can be joined. The zlib header names the default algorithm whatever the levels, since FLEVEL describes a whole stream, only hints whether compressing again would pay, and is not needed to decompress (RFC 1950, 2.2).
 * The spans are the runs' own arrays, shared by every stream that joins them, so leave them unchanged. A run can be joined more than once. A value that is not a FlateRun throws InvalidArgumentError without a reason.
 */
export const joinFlateRuns = (runs: Iterable<FlateRun>): MemoryStreamBytes => {
  // RFC 1950, 2.2: a 32 KiB window, FLEVEL 2 and the FCHECK that makes the two bytes a multiple of 31.
  const header = Uint8Array.of(0x78, 0x9c);
  const spans: Array<Uint8Array> = [header];
  let checksum = 1;
  for (const run of runs) {
    const record = recordOf(run);
    // One by one: a run of one repeated stretch can hold more chunks than a call takes arguments.
    for (const chunk of record.chunks) {
      spans.push(chunk);
    }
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

import { InvalidArgumentError, UnsupportedFeatureError } from '@pdfwright/core';
import { allocateBytes } from '@pdfwright/core/codec';

import { encodeCompressedBlock } from './compressBlock.ts';
import { FRAME_MAGIC, MAX_BLOCK_SIZE, WINDOW_DESCRIPTOR, contentSizeFieldSize, readFrameContentSize, walkFrameBlocks } from './frameLayout.ts';
import { createMatchFinder } from './matchFinder.ts';

/** Encodes the native data as one complete Zstandard frame (RFC 8878, 3.1.1) and returns it as a `Uint8Array`, which the writer checks before it normalizes the frame's header. */
export type ZstandardCompressor = (data: Uint8Array) => Uint8Array;
/** The package's predefined-table encoder, its raw-block encoder, or a caller-supplied Zstandard encoder. */
export type NativeCompression = 'zstandard' | 'zstandard-raw-blocks' | { readonly zstandard: ZstandardCompressor };

const readByte = (bytes: Uint8Array, position: number): number => {
  const byte = bytes[position];
  if (byte === undefined) {
    throw new InvalidArgumentError('truncated Zstandard frame');
  }
  return byte;
};

const windowSize = (descriptor: number): bigint => {
  // RFC 8878, 3.1.1.1.2: exponent and mantissa encode a window as base plus eighths of that base.
  const base = 1n << BigInt(10 + (descriptor >> 3));
  return base + (base / 8n) * BigInt(descriptor & 7);
};

const descriptorFor = (size: bigint): number => {
  for (let descriptor = WINDOW_DESCRIPTOR; descriptor <= 255; descriptor++) {
    if (windowSize(descriptor) >= size) {
      return descriptor;
    }
  }
  throw new InvalidArgumentError('Zstandard frame requires a window beyond the RFC descriptor range');
};

/** Rewrites a caller frame to the observed no-size, no-checksum, explicit-window header. */
export const normalizeZstandardFrame = (frame: Uint8Array): Uint8Array => {
  if (FRAME_MAGIC.some((byte, index) => readByte(frame, index) !== byte)) {
    throw new UnsupportedFeatureError('caller must supply one ordinary Zstandard frame');
  }
  const flags = readByte(frame, 4);
  // RFC 8878, 3.1.1.1.1: dictionary IDs and reserved header bits have no valid Illustrator-native use.
  if ((flags & 3) !== 0) {
    throw new UnsupportedFeatureError('Zstandard dictionaries are unsupported');
  }
  if ((flags & 0x18) !== 0) {
    throw new InvalidArgumentError('Zstandard frame has reserved header bits');
  }
  const singleSegment = (flags & 0x20) !== 0;
  const contentSizeBytes = contentSizeFieldSize(flags);
  let position = 5;
  let descriptor = WINDOW_DESCRIPTOR;
  if (!singleSegment) {
    descriptor = Math.max(descriptor, readByte(frame, position));
    position++;
  }
  if (contentSizeBytes > 0) {
    const contentSize = readFrameContentSize(frame, position, contentSizeBytes);
    if (contentSize === undefined) {
      throw new InvalidArgumentError('truncated Zstandard frame');
    }
    if (singleSegment) {
      descriptor = descriptorFor(contentSize);
    }
    position += contentSizeBytes;
  }
  const blockStart = position;
  const blockEnd = walkFrameBlocks(frame, blockStart);
  if (typeof blockEnd !== 'number') {
    throw new InvalidArgumentError(blockEnd);
  }
  position = blockEnd;
  if ((flags & 4) !== 0) {
    position += 4;
  }
  if (position !== frame.length) {
    throw new InvalidArgumentError('Zstandard frame has trailing or missing bytes');
  }
  const output = allocateBytes(6 + blockEnd - blockStart, 'a normalized Zstandard frame');
  output.set([...FRAME_MAGIC, 0, descriptor]);
  output.set(frame.subarray(blockStart, blockEnd), 6);
  return output;
};

/** Encodes one RFC 8878 frame using raw blocks and the 2 MiB window used by Illustrator 30.8.2. */
export const encodeRawFrame = (input: Uint8Array): Uint8Array => {
  const blocks = Math.max(1, Math.ceil(input.length / MAX_BLOCK_SIZE));
  const output = allocateBytes(6 + input.length + 3 * blocks, 'a raw-block Zstandard frame');
  // RFC 8878, 3.1.1 and 3.1.1.1.1.1: magic number, no content size, and an explicit window descriptor.
  output.set([...FRAME_MAGIC, 0, WINDOW_DESCRIPTOR]);
  let position = 6;
  for (let index = 0; index < blocks; index++) {
    const start = index * MAX_BLOCK_SIZE;
    const size = Math.min(MAX_BLOCK_SIZE, input.length - start);
    // RFC 8878, 3.1.1.2.1-3.1.1.2.4: a little-endian block header gives last-block, type 0 (Raw_Block), and size.
    const header = (size << 3) | (index === blocks - 1 ? 1 : 0);
    output[position] = header & 255;
    output[position + 1] = (header >>> 8) & 255;
    output[position + 2] = (header >>> 16) & 255;
    position += 3;
    output.set(input.subarray(start, start + size), position);
    position += size;
  }
  return output;
};

/** Encodes one frame using predefined-table compressed blocks when smaller, raw blocks otherwise. */
export const encodeZstandardFrame = (input: Uint8Array): Uint8Array => {
  const finder = createMatchFinder(input);
  const parts: Array<Uint8Array> = [Uint8Array.of(...FRAME_MAGIC, 0, WINDOW_DESCRIPTOR)];
  const blocks = Math.max(1, Math.ceil(input.length / MAX_BLOCK_SIZE));
  for (let index = 0; index < blocks; index++) {
    const start = index * MAX_BLOCK_SIZE;
    const end = Math.min(input.length, start + MAX_BLOCK_SIZE);
    const parsed = finder.parseBlock(start, end);
    const compressed = encodeCompressedBlock(parsed);
    const useCompressed = compressed.length < end - start;
    const body = useCompressed ? compressed : input.subarray(start, end);
    // RFC 8878, 3.1.1.2: block type 2 is compressed; type 0 is raw, and bit 0 marks the final block.
    const header = (body.length << 3) | (useCompressed ? 4 : 0) | (index === blocks - 1 ? 1 : 0);
    parts.push(Uint8Array.of(header & 255, (header >>> 8) & 255, (header >>> 16) & 255), body);
  }
  const output = allocateBytes(
    parts.reduce((sum, part) => sum + part.length, 0),
    'a Zstandard frame',
  );
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
};

import type { ByteView } from '../object/spanView.ts';
import type { SegmentBounds } from './jpegSyntax.ts';

import { allocateBytes } from '../error/allocation.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { byteAt, SpanView } from '../object/spanView.ts';

import { byte } from './jpegSyntax.ts';

/** The eight values of the TIFF and Exif Orientation tag: 1 is upright, 2 to 8 name a mirror and/or rotation of the stored rows (TIFF 6.0, Section 8, Orientation). */
export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** APP2 `ICC_PROFILE` chunks collected so far, by 1-based sequence number, with the chunk count they declare. */
export interface IccChunks {
  count: number;
  readonly chunks: Map<number, { readonly data: ByteView; readonly start: number; readonly end: number }>;
}

// JFIF 1.02: the APP0 identifier is "JFIF" followed by a null byte.
const JFIF_IDENTIFIER = [0x4a, 0x46, 0x49, 0x46, 0];
// Adobe Technical Note #5116: the APP14 identifier is "Adobe".
const ADOBE_IDENTIFIER = [0x41, 0x64, 0x6f, 0x62, 0x65];
// ICC.1:2022, Annex B.4: the APP2 identifier is "ICC_PROFILE" followed by a null byte.
const ICC_IDENTIFIER = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0];
// Exif APP1 data begins with "Exif" and two null bytes, followed by a TIFF header.
const EXIF_IDENTIFIER = [0x45, 0x78, 0x69, 0x66, 0, 0];
const ORIENTATION_TAG = 0x01_12;
const SHORT_TYPE = 3;

const startsWith = (data: ByteView, bounds: SegmentBounds, prefix: ReadonlyArray<number>): boolean =>
  bounds.end - bounds.start >= prefix.length && prefix.every((value, index) => byteAt(data, bounds.start + index) === value);

/** The major version of a JFIF APP0 segment, or undefined for any other. JFIF 1.02: the version follows the identifier, within 14 bytes of fixed fields. */
export const readJfifMajorVersion = (data: ByteView, bounds: SegmentBounds): number | undefined =>
  bounds.end - bounds.start >= 14 && startsWith(data, bounds, JFIF_IDENTIFIER) ? byte(data, bounds.start + 5) : undefined;

/** The colour transform flag of an Adobe APP14 segment, or undefined for any other. Adobe Technical Note #5116: the flag is the last of 12 bytes of fixed fields. */
export const readAdobeTransform = (data: ByteView, bounds: SegmentBounds): number | undefined =>
  bounds.end - bounds.start >= 12 && startsWith(data, bounds, ADOBE_IDENTIFIER) ? byte(data, bounds.start + 11) : undefined;

/** Whether an APP2 segment carries an ICC profile chunk. */
export const isIccSegment = (data: ByteView, bounds: SegmentBounds): boolean => startsWith(data, bounds, ICC_IDENTIFIER);

/** Whether an APP1 segment carries Exif data. */
export const isExifSegment = (data: ByteView, bounds: SegmentBounds): boolean => startsWith(data, bounds, EXIF_IDENTIFIER);

const invalidIcc = (offset: number, detail: string): never => {
  throw new ParseError(`invalid JPEG ICC profile: ${detail}`, offset, 'image-invalid');
};

/** Records one APP2 ICC chunk; ICC.1:2022, Annex B.4 numbers chunks from 1 and gives every chunk the same total count. */
export const readIccChunk = (data: ByteView, bounds: SegmentBounds, chunks: IccChunks): void => {
  const header = bounds.start + ICC_IDENTIFIER.length;
  if (bounds.end - header < 2) {
    invalidIcc(header, 'chunk header is short');
  }
  const sequence = byteAt(data, header) ?? 0;
  const count = byteAt(data, header + 1) ?? 0;
  if (count === 0 || sequence === 0 || sequence > count) {
    invalidIcc(header, 'chunk sequence number is outside its count');
  }
  if (chunks.count !== 0 && chunks.count !== count) {
    invalidIcc(header + 1, 'chunks disagree on their count');
  }
  if (chunks.chunks.has(sequence)) {
    invalidIcc(header, 'chunk sequence number repeats');
  }
  chunks.count = count;
  chunks.chunks.set(sequence, { data, start: header + 2, end: bounds.end });
};

/** Concatenates the ICC chunks in sequence order, or returns undefined when the file has none; a missing chunk throws ParseError, and a profile longer than `maxBytes` ResourceLimitError, before it is allocated. */
export const assembleIccProfile = (chunks: IccChunks, offset: number, maxBytes: number): Uint8Array<ArrayBuffer> | undefined => {
  if (chunks.count === 0) {
    return undefined;
  }
  const parts: Array<{ readonly data: ByteView; readonly start: number; readonly end: number }> = [];
  let length = 0;
  for (let sequence = 1; sequence <= chunks.count; sequence++) {
    const part = chunks.chunks.get(sequence) ?? invalidIcc(offset, `chunk ${String(sequence)} of ${String(chunks.count)} is missing`);
    parts.push(part);
    length += part.end - part.start;
  }
  if (length > maxBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'JPEG ICC profile exceeds maxDecodedBytes');
  }
  const profile = allocateBytes(length, 'a JPEG ICC profile');
  let position = 0;
  for (const { data, start, end } of parts) {
    if (SpanView.is(data)) {
      data.copyTo(profile, position, start, end);
    } else {
      profile.set(data.subarray(start, end), position);
    }
    position += end - start;
  }
  return profile;
};

const isOrientation = (value: number): value is ExifOrientation => Number.isInteger(value) && value >= 1 && value <= 8;

/**
 * Reads the Orientation tag from the primary image directory (IFD0) of an Exif APP1 segment.
 * Exif metadata does not affect the samples, so an unreadable TIFF structure, a missing tag, or a value outside 1 to 8 yields undefined rather than an error.
 */
export const readExifOrientation = (data: ByteView, bounds: SegmentBounds): ExifOrientation | undefined => {
  const tiff = bounds.start + EXIF_IDENTIFIER.length;
  const length = bounds.end - tiff;
  // TIFF 6.0, Section 2, Image File Header: "II" or "MM" byte order, the number 42, and the offset of the first IFD, all relative to the header.
  if (length < 8) {
    return undefined;
  }
  const uint16 = (offset: number, little = false): number => {
    const first = byteAt(data, tiff + offset) ?? 0;
    const second = byteAt(data, tiff + offset + 1) ?? 0;
    return little ? first + second * 256 : first * 256 + second;
  };
  const uint32 = (offset: number, little: boolean): number => {
    const first = uint16(offset, little);
    const second = uint16(offset + 2, little);
    return little ? first + second * 65_536 : first * 65_536 + second;
  };
  const order = uint16(0);
  if (order !== 0x49_49 && order !== 0x4d_4d) {
    return undefined;
  }
  const little = order === 0x49_49;
  if (uint16(2, little) !== 42) {
    return undefined;
  }
  const directory = uint32(4, little);
  // TIFF 6.0, Section 2, Image File Directory: a 2-byte entry count followed by 12-byte entries of tag, type, count and value or offset.
  if (directory < 8 || directory + 2 > length) {
    return undefined;
  }
  const entries = uint16(directory, little);
  for (let index = 0; index < entries; index++) {
    const entry = directory + 2 + index * 12;
    if (entry + 12 > length) {
      return undefined;
    }
    if (uint16(entry, little) !== ORIENTATION_TAG) {
      continue;
    }
    // TIFF 6.0, Section 8, Orientation: Type SHORT, Count 1; a value of four bytes or fewer is stored in the entry, left-justified.
    if (uint16(entry + 2, little) !== SHORT_TYPE || uint32(entry + 4, little) !== 1) {
      return undefined;
    }
    const value = uint16(entry + 8, little);
    return isOrientation(value) ? value : undefined;
  }
  return undefined;
};

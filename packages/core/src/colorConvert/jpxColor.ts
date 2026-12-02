import type { ByteView } from '../bytes/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { byteAt, byteRange, byteView } from '../bytes/spanView.ts';
import { currentMeter } from '../document/operation.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { parseBorrowedIccProfile } from '../icc/iccProfile.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';

interface Box {
  readonly type: string;
  readonly content: number;
  readonly end: number;
}

const word = (bytes: ByteView, offset: number): number =>
  (byteAt(bytes, offset) ?? 0) * 16_777_216 +
  (byteAt(bytes, offset + 1) ?? 0) * 65_536 +
  (byteAt(bytes, offset + 2) ?? 0) * 256 +
  (byteAt(bytes, offset + 3) ?? 0);

const boxAt = (bytes: ByteView, offset: number, boundary: number): Box | undefined => {
  if (offset + 8 > boundary) {
    return undefined;
  }
  const declared = word(bytes, offset);
  const type = String.fromCharCode(
    byteAt(bytes, offset + 4) ?? 0,
    byteAt(bytes, offset + 5) ?? 0,
    byteAt(bytes, offset + 6) ?? 0,
    byteAt(bytes, offset + 7) ?? 0,
  );
  let header = 8;
  let length = declared;
  if (declared === 1) {
    if (offset + 16 > boundary) {
      return undefined;
    }
    length = word(bytes, offset + 8) * 4_294_967_296 + word(bytes, offset + 12);
    header = 16;
  } else if (declared === 0) {
    length = boundary - offset;
  }
  if (!Number.isSafeInteger(length) || length < header || offset + length > boundary) {
    return undefined;
  }
  return { type, content: offset + header, end: offset + length };
};

const rgbColr = (bytes: ByteView, box: Box, maxProfileBytes: number): boolean => {
  if (box.end - box.content < 3) {
    return false;
  }
  const method = byteAt(bytes, box.content);
  if (method === 1) {
    if (box.end - box.content < 7) {
      return false;
    }
    return word(bytes, box.content + 3) === 16;
  }
  if (method !== 2) {
    return false;
  }
  const size = box.end - box.content - 3;
  if (size > maxProfileBytes) {
    throw new ResourceLimitError('image-working-bytes', `JP2 embedded ICC profile exceeds the in-memory ceiling (${String(maxProfileBytes)} bytes)`);
  }
  try {
    const payload = byteRange(bytes, box.content + 3, box.end);
    const source = isUint8Array(payload) ? payload : contiguousStreamBytes(payload, currentMeter());
    const profile = parseBorrowedIccProfile(source);
    return profile.header.colorSpace === 'RGB';
  } catch (error: unknown) {
    if (error instanceof InvalidProfileError || error instanceof UnsupportedFeatureError) {
      return false;
    }
    throw error;
  }
};

const headerRgb = (bytes: ByteView, header: Box, maxProfileBytes: number): boolean => {
  for (let offset = header.content; offset < header.end;) {
    const box = boxAt(bytes, offset, header.end);
    if (box === undefined) {
      return false;
    }
    if (box.type === 'colr') {
      return rgbColr(bytes, box, maxProfileBytes);
    }
    offset = box.end;
  }
  return false;
};

/** Reads the first JP2 colr box and accepts only an explicit sRGB enumeration or RGB ICC profile. ISO 32000-1:2008, 7.4.9 says JPX colour data is used when an image dictionary has no ColorSpace and may contain enumerated spaces or ICC profiles. */
export const jpxHasRgbColor = (data: StreamBytes, maxProfileBytes: number): boolean => {
  const bytes = byteView(data);
  const signature = boxAt(bytes, 0, bytes.length);
  if (signature?.type !== 'jP  ' || signature.end - signature.content !== 4) {
    return false;
  }
  if ([0x0d, 0x0a, 0x87, 0x0a].some((byte, index) => byteAt(bytes, signature.content + index) !== byte)) {
    return false;
  }
  for (let offset = signature.end; offset < bytes.length;) {
    const box = boxAt(bytes, offset, bytes.length);
    if (box === undefined) {
      return false;
    }
    if (box.type === 'jp2h') {
      return headerRgb(bytes, box, maxProfileBytes);
    }
    offset = box.end;
  }
  return false;
};

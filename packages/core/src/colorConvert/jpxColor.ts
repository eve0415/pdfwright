import type { StreamSource } from '../filter/readStream.ts';
import type { DataColorSpace } from '../icc/iccStructure.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { ByteView } from '../object/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { imageFilterBytes } from '../filter/readStream.ts';
import { parseBorrowedIccProfile } from '../icc/iccProfile.ts';
import { pdfName } from '../object/pdfObject.ts';
import { byteAt, byteRange, byteView } from '../object/spanView.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { currentMeter } from '../operation/operation.ts';

const FILTER = pdfName('Filter').bytes;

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

/** The family of the colours a JPX image holds. */
export type JpxColorFamily = 'rgb' | 'gray' | 'cmyk';

// ISO/IEC 15444-1, Table I.10: enumerated space 16 is sRGB and 17 is greyscale. ISO 32000-1:2008, 7.4.9 adds 12, which is CMYK.
const enumeratedFamily = (space: number): JpxColorFamily | undefined => {
  if (space === 16) {
    return 'rgb';
  }
  if (space === 17) {
    return 'gray';
  }
  return space === 12 ? 'cmyk' : undefined;
};

const profileFamily = (space: DataColorSpace): JpxColorFamily | undefined => {
  if (space === 'RGB') {
    return 'rgb';
  }
  if (space === 'Gray') {
    return 'gray';
  }
  return space === 'CMYK' ? 'cmyk' : undefined;
};

const colrFamily = (bytes: ByteView, box: Box, maxProfileBytes: number): JpxColorFamily | undefined => {
  if (box.end - box.content < 3) {
    return undefined;
  }
  const method = byteAt(bytes, box.content);
  if (method === 1) {
    if (box.end - box.content < 7) {
      return undefined;
    }
    return enumeratedFamily(word(bytes, box.content + 3));
  }
  if (method !== 2) {
    return undefined;
  }
  const size = box.end - box.content - 3;
  if (size > maxProfileBytes) {
    throw new ResourceLimitError('image-working-bytes', `JP2 embedded ICC profile exceeds the in-memory ceiling (${String(maxProfileBytes)} bytes)`);
  }
  try {
    const payload = byteRange(bytes, box.content + 3, box.end);
    const source = isUint8Array(payload) ? payload : heldContiguousBytes(payload, currentMeter());
    const profile = parseBorrowedIccProfile(source);
    return profileFamily(profile.header.colorSpace);
  } catch (error: unknown) {
    if (error instanceof InvalidProfileError || error instanceof UnsupportedFeatureError) {
      return undefined;
    }
    throw error;
  }
};

const headerFamily = (bytes: ByteView, header: Box, maxProfileBytes: number): JpxColorFamily | undefined => {
  for (let offset = header.content; offset < header.end;) {
    const box = boxAt(bytes, offset, header.end);
    if (box === undefined) {
      return undefined;
    }
    if (box.type === 'colr') {
      return colrFamily(bytes, box, maxProfileBytes);
    }
    offset = box.end;
  }
  return undefined;
};

/** The colour family that the first JP2 colr box names, by an enumerated space or an ICC profile, or undefined when it names another or cannot be read. ISO 32000-1:2008, 7.4.9 says JPX colour data is used when an image dictionary has no ColorSpace and may contain enumerated spaces or ICC profiles. */
export const jpxColorFamily = (data: StreamBytes, maxProfileBytes: number): JpxColorFamily | undefined => {
  const bytes = byteView(data);
  const signature = boxAt(bytes, 0, bytes.length);
  if (signature?.type !== 'jP  ' || signature.end - signature.content !== 4) {
    return undefined;
  }
  if ([0x0d, 0x0a, 0x87, 0x0a].some((byte, index) => byteAt(bytes, signature.content + index) !== byte)) {
    return undefined;
  }
  for (let offset = signature.end; offset < bytes.length;) {
    const box = boxAt(bytes, offset, bytes.length);
    if (box === undefined) {
      return undefined;
    }
    if (box.type === 'jp2h') {
      return headerFamily(bytes, box, maxProfileBytes);
    }
    offset = box.end;
  }
  return undefined;
};

/** `jpxColorFamily` of the data that the JPXDecode filter of image `stream` decodes; undefined too when a filter before it cannot be decoded. */
export const jpxStreamFamily = (source: StreamSource, stream: PdfStream, maxProfileBytes: number): JpxColorFamily | undefined => {
  const filter = source.objects.deref(stream.dictionary.get(FILTER));
  // ISO 32000-1:2008, 7.4.1: the filters of an array decode the data in turn, so any before JPXDecode has encoded the JP2 file.
  const data = filter?.kind === 'array' && filter.items.length > 1 ? imageFilterBytes(source, stream) : stream.data;
  return typeof data === 'string' ? undefined : jpxColorFamily(data, maxProfileBytes);
};

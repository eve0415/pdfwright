import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';

import { unreadable } from '../error/unreadable.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodeStreamBytes } from '../filter/decodeStream.ts';
import { byteAt, byteRange, byteView, SpanView } from '../object/spanView.ts';
import { streamBytesFromSpans, streamSpans } from '../object/streamBytes.ts';
import { currentMeter } from '../operation/operation.ts';
import { readContentByteSpans } from '../parse/contentOperations.ts';

import { REWRITE_MAX_NESTING } from './rewriteContent.ts';

export const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-operator');
};

/** The decoded data of `stream` with its Filter and DecodeParms looked up through `lookUp`, or the reason it cannot be decoded. */
export const decoded = (
  internals: DocumentInternals,
  stream: PdfStream,
  lookUp: (value: PdfDirectObject | undefined) => PdfObject | undefined,
): StreamBytes | string => {
  try {
    return decodeStreamBytes(stream, {
      maxDecodedBytes: internals.maxDecodedBytes,
      meter: currentMeter(),
      warn: (): void => {
        // Flate trailer warnings leave the decoded data usable; reading the data reports what it lacks.
      },
      deref: value => lookUp(value),
    });
  } catch (error) {
    if (unreadable(error)) {
      return error.message;
    }
    throw error;
  }
};

const BLANK_CONTENT = new Uint8Array(4096).fill(0x20);

// Page discovery reads inline-image parameters under the document's limit; the colour rewrite uses its own limit for the operations that remain.
export const pageDiscoveryContent = (data: StreamBytes, maxNesting: number, components: SpaceComponents): StreamBytes => {
  if (maxNesting === REWRITE_MAX_NESTING) {
    return data;
  }
  const view = byteView(data);
  const nextB = (start: number): number => (SpanView.is(view) ? view.indexOf(0x42, start, view.length) : view.indexOf(0x42, start));
  let mayHoldImage = false;
  for (let index = nextB(0); index >= 0 && !mayHoldImage; index = nextB(index + 1)) {
    mayHoldImage = byteAt(view, index + 1) === 0x49;
  }
  if (!mayHoldImage) {
    return data;
  }
  const parts: Array<Uint8Array> = [];
  let start = 0;
  for (const operation of readContentByteSpans(data, maxNesting, undefined, components)) {
    if (maxNesting < REWRITE_MAX_NESTING || operation.inlineImage === undefined) {
      continue;
    }
    for (const span of streamSpans(byteRange(view, start, operation.start))) {
      if (span.length > 0) {
        parts.push(span);
      }
    }
    // Reuse white space of the same length so later Do operators keep their offsets.
    for (let length = operation.end - operation.start; length > 0; length -= BLANK_CONTENT.length) {
      parts.push(length >= BLANK_CONTENT.length ? BLANK_CONTENT : BLANK_CONTENT.subarray(0, length));
    }
    start = operation.end;
  }
  if (start === 0) {
    return data;
  }
  if (start < view.length) {
    for (const span of streamSpans(byteRange(view, start, view.length))) {
      parts.push(span);
    }
  }
  return streamBytesFromSpans(parts, view.length);
};

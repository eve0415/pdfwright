import type { WorkBudget } from '../error/workBudget.ts';
import type { ByteView } from '../object/spanView.ts';
import type { HeaderBudgets } from './jpegSteps.ts';

import { SpanView } from '../object/spanView.ts';

import { chargeSegments } from './jpegSteps.ts';
import { byte, invalid } from './jpegSyntax.ts';

export interface MarkerLocation {
  readonly marker: number;
  readonly next: number;
}

// ITU-T T.81 (1992), B.1.1.2: any marker may be preceded by fill bytes X'FF', each charged as one step, and refused as soon as they pass the steps left.
export const markerAt = (data: ByteView, position: number, budgets: HeaderBudgets): MarkerLocation => {
  if (byte(data, position) !== 0xff) {
    return invalid(position, 'expected marker');
  }
  const room = Math.min(budgets.steps.remaining, budgets.segmentSteps.remaining);
  let next = position + 1;
  while (byte(data, next) === 0xff) {
    next++;
    if (next - position - 1 > room) {
      chargeSegments(budgets, next - position - 1);
    }
  }
  chargeSegments(budgets, next - position - 1);
  const marker = byte(data, next);
  if (marker === 0) {
    return invalid(next, 'unexpected stuffed byte outside scan');
  }
  return { marker, next: next + 1 };
};

export interface ScanExtent {
  /** The offset of the marker that ends the entropy-coded data, or of the end of the data when `marker` is undefined. */
  readonly end: number;
  /** The marker that ends the entropy-coded data, undefined when the data ends first. */
  readonly marker: number | undefined;
  /** The offset of the last 0xFF before that marker's code, past the fill bytes that precede it, or `end` when `marker` is undefined. */
  readonly markerStart: number;
  readonly restarts: number;
  readonly invalidSkippedOffset: number | undefined;
}

// A restart after every MCU leaves markers a few bytes apart, which reading these many bytes finds sooner than a native search call.
const NEARBY_BYTES = 16;

// The first 0xFF at or past `position` and before `stop`, or -1. One of `bytes` and `spans` holds the data, and `bytes` ends at `stop` or before.
const nextFf = (bytes: Uint8Array | undefined, spans: SpanView | undefined, position: number, stop: number): number => {
  const near = Math.min(position + NEARBY_BYTES, stop);
  for (let at = position; at < near; at++) {
    if ((bytes === undefined ? spans?.at(at) : bytes[at]) === 0xff) {
      return at;
    }
  }
  if (near === stop) {
    return -1;
  }
  return bytes === undefined ? (spans?.indexOf(0xff, near, stop) ?? -1) : bytes.indexOf(0xff, near);
};

// The walk stops one byte past the steps left, so entropy-coded data longer than the budget is refused without being read to its end.
// With `endsAtData`, data that ends inside the entropy-coded data, or on a 0xFF byte whose marker code is missing, ends the scan there instead of being refused.
export const scanEnd = (data: ByteView, start: number, steps: WorkBudget, endsAtData: boolean, maxSkippedRestarts?: number): ScanExtent => {
  const stop = Math.min(data.length, start + (steps.limit - steps.used) + 1);
  // ITU-T T.81 (1992), B.1.1.2, B.1.1.5 and B.2.1: FF00 is entropy data, RSTm separates intervals and may follow fill bytes, and any other marker ends the scan.
  let restarts = 0;
  let invalidSkippedOffset: number | undefined;
  // The data is told apart once, since a restart-dense scan reads it several times every few bytes. A contiguous search stops at `stop` through a view that ends there.
  const spans = SpanView.is(data) ? data : undefined;
  const bytes = SpanView.is(data) ? undefined : data;
  const search = bytes !== undefined && stop < bytes.length ? bytes.subarray(0, stop) : bytes;
  for (let position = start; position < stop;) {
    position = nextFf(search, spans, position, stop);
    if (position < 0) {
      break;
    }
    let markerPosition = position + 1;
    let marker = bytes === undefined ? spans?.at(markerPosition) : bytes[markerPosition];
    while (marker === 0xff && markerPosition < stop) {
      markerPosition++;
      marker = bytes === undefined ? spans?.at(markerPosition) : bytes[markerPosition];
    }
    // Fill bytes that run to the stop are more than the steps left; a marker code at the stop is read, since it is not entropy-coded data.
    if (markerPosition === stop && stop < data.length && marker === 0xff) {
      break;
    }
    if (endsAtData && markerPosition >= data.length) {
      return { end: position, marker: undefined, markerStart: position, restarts, invalidSkippedOffset };
    }
    marker ??= byte(data, markerPosition);
    if (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) {
      if (maxSkippedRestarts !== undefined && invalidSkippedOffset === undefined) {
        // ITU-T T.81 (1992), B.2.1: restart markers are numbered modulo eight beginning with RST0.
        const invalidMarker = marker === 0 ? markerPosition !== position + 1 : restarts >= maxSkippedRestarts || marker !== 0xd0 + (restarts % 8);
        if (invalidMarker) {
          invalidSkippedOffset = position;
        }
      }
      restarts += marker === 0 ? 0 : 1;
      position = markerPosition + 1;
      continue;
    }
    return { end: position, marker, markerStart: markerPosition - 1, restarts, invalidSkippedOffset };
  }
  // The bytes walked are charged first, so data past the steps left is refused as work rather than reported as truncated; data that ends within them ends the scan when `endsAtData`, and its bytes are charged as a scan's are.
  if (endsAtData && stop === data.length) {
    return { end: stop, marker: undefined, markerStart: stop, restarts, invalidSkippedOffset };
  }
  steps.charge(stop - start);
  return invalid(data.length, 'missing end of image', 'image-truncated');
};

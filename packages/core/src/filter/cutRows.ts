import { allocateBytes } from '../error/allocation.ts';
import { ParseError } from '../error/parseError.ts';

// The offset is the length of the data, which ended `filled` bytes into row `row`.
const truncated = (row: number, size: number, filled: number): ParseError =>
  new ParseError(`the data ends at row ${String(row)}`, row * size + filled, 'image-truncated');

/** Rows of exactly `size` bytes cut from a sequence of chunks, `count` of them at most, each a fresh array allocated before the data for it is read, and none after the last; a row the engine cannot allocate throws ResourceLimitError `allocation-failed`, data that ends inside the rows throws ParseError `image-truncated` at the length of the data, and no chunk is read past the last row. */
export const cutRows = function* (chunks: Iterable<Uint8Array>, size: number, count: number): Generator<Uint8Array<ArrayBuffer>> {
  // ECMA-262 16th edition (ES2025), 6.2.9.1 and 25.1.3.1: a row longer than the engine can allocate is a RangeError, which `allocateBytes` reports as an exhausted resource rather than a bare RangeError (CWE-755, CWE-770).
  const fresh = (): Uint8Array<ArrayBuffer> => allocateBytes(size, 'an image row');
  let row = fresh();
  let filled = 0;
  let made = 0;
  for (const chunk of chunks) {
    let at = 0;
    while (at < chunk.length && made < count) {
      const take = Math.min(size - filled, chunk.length - at);
      row.set(chunk.subarray(at, at + take), filled);
      filled += take;
      at += take;
      if (filled === size) {
        yield row;
        made++;
        if (made < count) {
          row = fresh();
        }
        filled = 0;
      }
    }
    if (made === count) {
      return;
    }
  }
  throw truncated(made, size, filled);
};

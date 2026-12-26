import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';

import { compareBytes } from '../bytes/compareBytes.ts';
import { allocateBytes } from '../error/allocation.ts';
import { forEachEntry, nullEntriesOf } from '../object/pdfDictionaryEntries.ts';

/** A value's canonical form (`writtenForm`), and the steps `deepEqual` takes comparing the value with an equal one, with the value on the left and on the right. */
export interface WrittenForm {
  /** Undefined when the value takes more than the limit's steps on the right, or holds a number or a stream no comparison finds equal to itself. */
  readonly bytes: Uint8Array | undefined;
  /** The steps with the value on the left, which include its null dictionary entries; past the limit when the value takes more than the limit's steps on the right. */
  readonly left: number;
  /** The steps with the value on the right, which leave its null dictionary entries out; the limit when the value takes more, and the steps of the whole value when it holds a number or a stream no comparison finds equal to itself. */
  readonly right: number;
}

// The tag that starts each value's encoding.
const NULL = 0;
const FALSE = 1;
const TRUE = 2;
const INTEGER = 3;
const REAL = 4;
const NAME = 5;
const INVALID = 6;
const LITERAL = 7;
const HEXADECIMAL = 8;
const REFERENCE = 9;
const ARRAY = 10;
const DICTIONARY = 11;
const STREAM = 12;
const WIDE_INTEGER = 13;

// Bytes appended to a buffer that doubles as it fills.
class Writer {
  private buffer = new Uint8Array(64);
  private view = new DataView(this.buffer.buffer);
  length = 0;

  private room(bytes: number): void {
    if (this.length + bytes <= this.buffer.length) {
      return;
    }
    let size = this.buffer.length * 2;
    while (size < this.length + bytes) {
      size *= 2;
    }
    const grown = allocateBytes(size, "a value's written form");
    grown.set(this.buffer.subarray(0, this.length));
    this.buffer = grown;
    this.view = new DataView(grown.buffer);
  }

  byte(value: number): void {
    this.room(1);
    this.buffer[this.length++] = value;
  }

  // A non-negative safe integer, seven bits a byte, low bits first.
  count(value: number): void {
    let rest = value;
    while (rest >= 0x80) {
      this.byte((rest % 0x80) + 0x80);
      rest = Math.floor(rest / 0x80);
    }
    this.byte(rest);
  }

  number(value: number): void {
    this.room(8);
    // -0 and 0 compare equal, so both are written as 0.
    this.view.setFloat64(this.length, value === 0 ? 0 : value);
    this.length += 8;
  }

  bytes(value: Uint8Array): void {
    this.count(value.length);
    this.room(value.length);
    this.buffer.set(value, this.length);
    this.length += value.length;
  }

  result(): Uint8Array {
    const bytes = allocateBytes(this.length, "a value's written form");
    bytes.set(this.buffer.subarray(0, this.length));
    return bytes;
  }
}

/**
 * The canonical form of `value`: equal for two values exactly when `deepEqual` in `strict` mode finds them equal, references compared by object number and generation without following them, and the steps that comparison of the value with an equal one charges its meter: 1 for each value and for each byte of each dictionary key looked up and of each name, string or invalid token compared, and 1 for each null dictionary entry of the left side walked past.
 * Dictionary entries are written in the order of their keys' bytes, since `deepEqual` looks each key up; null entries are left out, since no read sees them, and only counted. The walk stops once the steps with the value on the right pass `limit`, giving no bytes, as a comparison stopped by its meter does. A NaN or a stream gives no bytes either, but the walk goes on, so that the steps do not depend on where in the value it sits. Each array item and each dictionary entry other than null takes a step at least, so the walk reads no array item past those the steps left can reach, and a dictionary with more entries than steps left stops the walk before any of its entries is read.
 * A form takes a byte for each value's tag, 1 to 8 more for a number, the bytes of the object and generation numbers for a reference, and each key, name and string with its length, so about 36 KiB within MAX_COMPARED_FONT_STEPS steps, 35,317 bytes for a Type 0 font whose descendant's W holds -1 and 3,900 real numbers, and at most 9 bytes for each further step.
 */
export const writtenForm = (value: PdfObject, limit: number): WrittenForm => {
  const writer = new Writer();
  let left = 0;
  let right = 0;
  // Whether the walk has met a NaN or a stream, which no value equals.
  let incomparable = false;
  // Adds `amount` steps, `nulls` of them on the left only, and says whether the steps on the right are still within the limit.
  const charge = (amount: number, nulls = 0): boolean => {
    left += amount + nulls;
    right += amount;
    return right <= limit;
  };
  // Each pending item is a value to write, or a dictionary key to write before the value that follows it.
  const pending: Array<PdfObject | { readonly kind: 'key'; readonly bytes: Uint8Array }> = [value];
  const entriesOf = (entries: PdfDictionaryEntries): void => {
    const sorted: Array<readonly [Uint8Array, PdfObject]> = [];
    forEachEntry(entries, (key, item) => {
      sorted.push([key, item]);
    });
    sorted.sort(([left], [right]) => compareBytes(left, right));
    writer.count(sorted.length);
    for (let index = sorted.length - 1; index >= 0; index--) {
      const [key, item] = sorted[index] ?? [new Uint8Array(), { kind: 'null' }];
      pending.push(item, { kind: 'key', bytes: key });
    }
  };
  const passed: WrittenForm = { bytes: undefined, left: limit + 1, right: limit };
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (item.kind === 'key') {
      if (!charge(item.bytes.length)) {
        return passed;
      }
      writer.bytes(item.bytes);
      continue;
    }
    const bytes = item.kind === 'name' || item.kind === 'invalid' || item.kind === 'string' ? item.bytes.length : 0;
    if (!charge(1 + bytes, item.kind === 'dictionary' ? nullEntriesOf(item.entries) : 0)) {
      return passed;
    }
    switch (item.kind) {
      case 'null':
        writer.byte(NULL);
        break;
      case 'boolean':
        writer.byte(item.value ? TRUE : FALSE);
        break;
      case 'integer':
        // NaN is unequal to itself, so a value holding it equals no value.
        if (Number.isNaN(item.value)) {
          incomparable = true;
          break;
        }
        // An integer below 2^52 in magnitude, whose doubled value is still exact, is written in as few bytes as it needs, with its sign in the lowest bit; any other number as a double, under a tag of its own.
        if (Number.isInteger(item.value) && Math.abs(item.value) < 4_503_599_627_370_496) {
          writer.byte(INTEGER);
          writer.count(item.value < 0 ? -2 * item.value - 1 : 2 * item.value);
        } else {
          writer.byte(WIDE_INTEGER);
          writer.number(item.value);
        }
        break;
      case 'real': {
        const number = typeof item.value === 'number' ? item.value : Number(item.value.numerator) / Number(item.value.denominator);
        // NaN is unequal to itself, so a value holding it equals no value.
        if (Number.isNaN(number)) {
          incomparable = true;
          break;
        }
        writer.byte(REAL);
        writer.number(number);
        break;
      }
      case 'name':
      case 'invalid':
        writer.byte(item.kind === 'name' ? NAME : INVALID);
        writer.bytes(item.bytes);
        break;
      case 'string':
        writer.byte(item.encoding === 'hex' ? HEXADECIMAL : LITERAL);
        writer.bytes(item.bytes);
        break;
      case 'reference':
        writer.byte(REFERENCE);
        writer.count(item.objectNumber);
        writer.count(item.generation);
        break;
      case 'array':
        writer.byte(ARRAY);
        writer.count(item.items.length);
        for (let index = Math.min(item.items.length, limit - right + 1) - 1; index >= 0; index--) {
          pending.push(item.items[index] ?? { kind: 'null' });
        }
        break;
      case 'dictionary':
        if (item.entries.size > limit - right) {
          return passed;
        }
        writer.byte(DICTIONARY);
        entriesOf(item.entries);
        break;
      case 'stream':
        // A font value written directly holds no stream (7.3.8.1); one is equal to no other value here.
        writer.byte(STREAM);
        incomparable = true;
        break;
    }
  }
  return { bytes: incomparable ? undefined : writer.result(), left, right };
};

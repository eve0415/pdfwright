import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { comparison } from '../testing/byteComparison.ts';

import { ChunkedInflateOutput } from './chunkedInflateOutput.ts';

// A byte sequence whose period is longer than the 32 KiB window, so a copy from the wrong position gives a different byte.
const byteAt = (position: number): number => (position * 7 + (position >>> 8)) & 255;

const pushed = (count: number, limit = 1_048_576): ChunkedInflateOutput => {
  const output = new ChunkedInflateOutput(limit);
  for (let position = 0; position < count; position++) {
    output.push(byteAt(position));
  }
  return output;
};

const collect = (output: ChunkedInflateOutput): Array<number> => {
  const bytes: Array<number> = [];
  for (let chunk = output.take(); chunk !== undefined; chunk = output.take()) {
    bytes.push(...chunk);
  }
  return [...bytes, ...output.finish()];
};

describe('chunked inflate output', () => {
  it('hands out a chunk once 65,536 bytes are pushed and the rest from finish', () => {
    const output = new ChunkedInflateOutput(65_537);
    expect(output.take()).toBeUndefined();
    for (let position = 0; position < 65_536; position++) {
      output.push(byteAt(position));
    }
    const expected = Uint8Array.from({ length: 65_536 }, (_, position) => byteAt(position));
    const actual = output.take();
    expect(actual === undefined ? undefined : comparison(actual, expected)).toStrictEqual([expected.byteLength, -1]);
    expect(output.take()).toBeUndefined();
    output.push(66);
    expect(output.finish()).toStrictEqual(Uint8Array.of(66));
  });

  it('accepts pushes and copies up to the limit and refuses the byte past it', () => {
    const output = pushed(3, 3);
    expect(() => {
      output.push(0);
    }).toThrow(ResourceLimitError);
    expect(() => {
      output.push(0);
    }).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
    expect(output.finish()).toStrictEqual(Uint8Array.of(byteAt(0), byteAt(1), byteAt(2)));
    const copied = pushed(1, 3);
    copied.copy(1, 2, 0);
    expect(copied.finish()).toStrictEqual(Uint8Array.of(byteAt(0), byteAt(0), byteAt(0)));
    expect(() => {
      pushed(1, 3).copy(1, 3, 0);
    }).toThrow(ResourceLimitError);
    expect(() => {
      pushed(1, 3).copy(1, 3, 0);
    }).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
  });

  it('keeps exactly the bytes up to the cap when an append exceeds it', () => {
    const input = Uint8Array.of(11, 27, 93, 201, 8, 113, 39, 59, 81, 3);
    const output = pushed(1, 6);
    const append = (target = pushed(1, 6)): void => {
      target.append(input);
    };
    expect(() => {
      append(output);
    }).toThrow(ResourceLimitError);
    expect(append).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
    expect(collect(output)).toStrictEqual([byteAt(0), 11, 27, 93, 201, 8]);
  });

  // RFC 1951, 3.2: distances reach back at most 32,768 bytes, and never before the start of the output.
  it.each([
    ['distance 0', 10, 0],
    ['a distance longer than the output', 10, 11],
    ['distance 32,769 after 40,000 bytes', 40_000, 32_769],
  ])('refuses %s and reports the offset it is given', (_, count, distance) => {
    expect(() => {
      pushed(count).copy(distance, 1, 99);
    }).toThrow(expect.objectContaining({ name: 'ParseError', offset: 99 }));
    expect(() => {
      pushed(count).copy(distance, 1, 99);
    }).toThrow(ParseError);
  });

  it.each([
    ['the first byte, as far back as the output reaches', 10, 10, 0],
    ['the byte 32,768 positions back, through the ring buffer', 40_000, 32_768, 40_000 - 32_768],
    ['the byte 32,767 positions back', 40_000, 32_767, 40_000 - 32_767],
  ])('copies %s', (_, count, distance, source) => {
    const output = pushed(count);
    output.copy(distance, 2, 0);
    expect(collect(output).slice(count)).toStrictEqual([byteAt(source), byteAt(source + 1)]);
  });

  it('repeats the last byte for a copy that overlaps itself', () => {
    const output = pushed(2);
    output.copy(1, 5, 0);
    expect(collect(output)).toStrictEqual([byteAt(0), ...Array.from({ length: 6 }, () => byteAt(1))]);
  });
});

// The bytes `count` pushes write, then each copy applied a byte at a time, as RFC 1951, 3.2.3 defines it.
const modelled = (count: number, copies: ReadonlyArray<readonly [distance: number, length: number]>): Array<number> => {
  const bytes = Array.from({ length: count }, (_, position) => byteAt(position));
  for (const [distance, length] of copies) {
    for (let index = 0; index < length; index++) {
      bytes.push(bytes[bytes.length - distance] ?? 0);
    }
  }
  return bytes;
};

describe('bulk copies', () => {
  // Short copies are written a byte at a time and longer ones in bulk: without overlap, as a fill at distance 1, and by doubling the run when the copy overlaps itself.
  it.each([
    [1, 258],
    [2, 258],
    [3, 7],
    [3, 100],
    [4, 33],
    [32, 32],
    [40, 33],
    [258, 258],
  ])('copies at distance %i for %i bytes as byte-at-a-time copying does', (distance, length) => {
    const output = pushed(300);
    output.copy(distance, length, 0);
    expect(collect(output)).toStrictEqual(modelled(300, [[distance, length]]));
  });

  it.each([1, 3, 1000])('hands out the chunk a copy at distance %i fills and keeps the rest of the copy', distance => {
    const output = pushed(65_536 - 10);
    output.copy(distance, 258, 0);
    const chunk = output.take();
    const expected = modelled(65_536 - 10, [[distance, 258]]);
    expect([chunk === undefined ? undefined : [...chunk.subarray(65_526)], chunk?.length, output.take(), [...output.finish()]]).toStrictEqual([
      expected.slice(65_526, 65_536),
      65_536,
      undefined,
      expected.slice(65_536),
    ]);
  });

  it('copies from the chunk before once it has been handed out, through the history kept with the next', () => {
    // After 70,000 bytes the first chunk, bytes 0 to 65,535, has been handed out; both copies read from it.
    const output = pushed(70_000);
    output.copy(32_768, 258, 0);
    output.copy(10_000, 40, 0);
    expect(collect(output)).toStrictEqual(
      modelled(70_000, [
        [32_768, 258],
        [10_000, 40],
      ]),
    );
  });

  it.each([
    ['at the end of a chunk, which it hands out before refusing the rest', 65_536, true],
    ['one byte past the end of a chunk', 65_537, true],
    ['at the end of the copy, without refusing it', 65_536 - 100 + 258, false],
  ])('stops a copy at a limit %s', (_, limit, refuses) => {
    const output = pushed(65_536 - 100, limit);
    let refusal: string | undefined;
    try {
      output.copy(3, 258, 0);
    } catch (error: unknown) {
      refusal = error instanceof ResourceLimitError ? error.reason : String(error);
    }
    expect(refusal).toBe(refuses ? 'max-output-bytes' : undefined);
    const chunk = output.take();
    expect([chunk?.length, output.take(), [...output.finish()]]).toStrictEqual([65_536, undefined, modelled(65_536 - 100, [[3, 258]]).slice(65_536, limit)]);
    expect(chunk === undefined ? undefined : [...chunk.subarray(65_536 - 100)]).toStrictEqual(modelled(65_536 - 100, [[3, 258]]).slice(65_536 - 100, 65_536));
  });

  it('refuses any copy once the limit is reached, writing nothing', () => {
    const output = pushed(5, 5);
    const copy = (target = pushed(5, 5)): void => {
      target.copy(2, 3, 0);
    };
    expect(() => {
      copy(output);
    }).toThrow(ResourceLimitError);
    expect(copy).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
    expect(collect(output)).toStrictEqual(modelled(5, []));
  });
});

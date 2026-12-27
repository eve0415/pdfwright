import type { FlateWarning } from './inflate.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { seededBytes } from '../testing/seededBytes.ts';

import { deflateZlib } from './deflate.ts';
import { inflateStreamChunks, inflateStreamChunksOnce } from './inflate.ts';
import { concat, foxText } from './testing/testData.ts';

// Random bytes between runs of text, so that the stream holds literals, matches and several 64 KiB chunks.
const payload = (): Uint8Array => concat([foxText(), seededBytes(50_000, 7), foxText(), foxText(), seededBytes(40_000, 11), foxText()]);

const LARGE = 1 << 30;

const collect = (generator: Generator<Uint8Array>): Array<Uint8Array> => [...generator];

describe('inflateStreamChunksOnce', () => {
  const input = payload();
  const compressed = deflateZlib(input);
  const trailer = compressed.length - 4;

  it('yields the chunks inflateStreamChunks yields', () => {
    const once = collect(inflateStreamChunksOnce(compressed, { maxOutputBytes: LARGE, meter: undefined }));
    const twice = collect(inflateStreamChunks(compressed));
    expect(once.length).toBeGreaterThan(1);
    expect(once.map(chunk => chunk.byteLength)).toStrictEqual(twice.map(chunk => chunk.byteLength));
    expect(concat(once)).toStrictEqual(input);
    expect(concat(twice)).toStrictEqual(input);
  });

  it('charges the meter the output length exactly, each chunk before it is yielded', () => {
    const meter = processedBytesBudget(LARGE);
    let yielded = 0;
    for (const chunk of inflateStreamChunksOnce(compressed, { maxOutputBytes: LARGE, meter })) {
      yielded += chunk.byteLength;
      expect(meter.used).toBe(yielded);
    }
    expect(yielded).toBe(input.length);
    expect(meter.used).toBe(input.length);
  });

  it('refuses a meter with less room than the output when it charges the chunk that passes it', () => {
    const meter = processedBytesBudget(input.length - 1);
    expect(() => collect(inflateStreamChunksOnce(compressed, { maxOutputBytes: LARGE, meter }))).toThrow(ResourceLimitError);
  });

  // Stored blocks of 65,535 bytes, the third of them given the reserved block type, so that the first 64 KiB chunk is complete when it is reached.
  describe('damage after the first chunks', () => {
    const data = seededBytes(300_000, 5);
    const stored = deflateZlib(data, { level: 0 });
    const damaged = Uint8Array.from(stored);
    const THIRD_HEADER = 2 + 5 + 65_535 + 5 + 65_535;
    damaged[THIRD_HEADER] = 0x06;

    it('yields every byte inflated before the damage, the chunk not yet full included, and then throws the ParseError for it', () => {
      const yielded: Array<Uint8Array> = [];
      let failure: unknown;
      try {
        for (const chunk of inflateStreamChunksOnce(damaged, { maxOutputBytes: LARGE, meter: undefined })) {
          yielded.push(chunk);
        }
      } catch (error: unknown) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ParseError);
      expect(failure).toMatchObject({ offset: 131_081 });
      expect(yielded.map(chunk => chunk.byteLength)).toStrictEqual([65_536, 65_534]);
      expect(concat(yielded)).toStrictEqual(data.subarray(0, concat(yielded).length));
    });

    it('inflates once: the first chunk arrives before the damage is reached, where inflateStreamChunks throws before its first', () => {
      const meter = processedBytesBudget(LARGE);
      const chunks = inflateStreamChunksOnce(damaged, { maxOutputBytes: LARGE, meter });
      const first = chunks.next();
      expect(first.done).toBe(false);
      expect(meter.used).toBe(first.value?.byteLength);
      expect(() => inflateStreamChunks(damaged).next()).toThrow(ParseError);
      expect(() => collect(chunks)).toThrow(ParseError);
    });
  });

  // RFC 1950, 2.2 and RFC 1951, 3.2.4: the zlib header 0x78 0x01, then a stored block of 100 bytes that is not final and a final stored block whose LEN of 65,535 is followed by only 65,500 bytes, so that appending them crosses the end of the first 64 KiB chunk before the missing bytes are reported.
  describe('a stored block cut short after the end of a chunk', () => {
    const first = seededBytes(100, 3);
    const second = seededBytes(65_500, 9);
    const cut = concat([Uint8Array.of(0x78, 0x01, 0x00, 100, 0, 0x9b, 0xff), first, Uint8Array.of(0x01, 0xff, 0xff, 0, 0), second]);

    it('charges the full chunk and the rest it salvages, each before it is yielded, and then throws the ParseError where the data ends', () => {
      const meter = processedBytesBudget(LARGE);
      const yielded: Array<Uint8Array> = [];
      const used: Array<number> = [];
      let failure: unknown;
      try {
        for (const chunk of inflateStreamChunksOnce(cut, { maxOutputBytes: LARGE, meter })) {
          yielded.push(chunk);
          used.push(meter.used);
        }
      } catch (error: unknown) {
        failure = error;
      }
      // 100 + 65,500 = 65,600 bytes are inflated: one full chunk of 65,536 and a rest of 64, charged 65,536 before the first is yielded and 65,600 before the second.
      // The data after the 2-byte header ends at 5 + 100 + 5 + 65,500 = 65,610, where the second block's next byte is read.
      expect(failure).toBeInstanceOf(ParseError);
      expect(failure).toMatchObject({ offset: 65_610 });
      expect(yielded.map(chunk => chunk.byteLength)).toStrictEqual([65_536, 64]);
      expect(used).toStrictEqual([65_536, 65_600]);
      expect(concat(yielded)).toStrictEqual(concat([first, second]));
    });
  });

  describe('trailer warnings', () => {
    const wrong = Uint8Array.from(compressed);
    wrong[trailer + 3] = (wrong[trailer + 3] ?? 0) ^ 1;

    it.each([
      ['no warning', compressed, []],
      ['a trailer cut to two bytes', compressed.subarray(0, -2), [{ code: 'truncated-trailer', offset: trailer }]],
      ['a wrong checksum', wrong, [{ code: 'checksum-mismatch', offset: trailer }]],
      ['a byte after the trailer', concat([compressed, Uint8Array.of(0)]), [{ code: 'trailing-data', offset: trailer + 4 }]],
      [
        'a wrong checksum and a byte after it',
        concat([wrong, Uint8Array.of(0)]),
        [
          { code: 'checksum-mismatch', offset: trailer },
          { code: 'trailing-data', offset: trailer + 4 },
        ],
      ],
    ] as const)('reports %s after the last chunk, as inflateStreamChunks does', (_, data, expected) => {
      const events: Array<string> = [];
      const once: Array<FlateWarning> = [];
      let count = 0;
      for (const _chunk of inflateStreamChunksOnce(data, {
        maxOutputBytes: LARGE,
        meter: undefined,
        onWarning: warning => {
          once.push(warning);
          events.push(`warning ${warning.code}`);
        },
      })) {
        count++;
        events.push(`chunk ${String(count)}`);
        expect(once).toStrictEqual([]);
      }
      const twice: Array<FlateWarning> = [];
      collect(inflateStreamChunks(data, { onWarning: warning => twice.push(warning) }));
      expect(count).toBeGreaterThan(1);
      expect(once).toStrictEqual(expected);
      expect(twice).toStrictEqual(expected);
      expect(events.slice(0, count)).toStrictEqual(Array.from({ length: count }, (__, index) => `chunk ${String(index + 1)}`));
    });
  });

  describe('maxOutputBytes', () => {
    it('accepts output of exactly that length', () => {
      expect(concat(collect(inflateStreamChunksOnce(compressed, { maxOutputBytes: input.length, meter: undefined })))).toStrictEqual(input);
    });

    it('throws ResourceLimitError max-output-bytes for one byte less', () => {
      const limit = input.length - 1;
      expect(() => collect(inflateStreamChunksOnce(compressed, { maxOutputBytes: limit, meter: undefined }))).toThrow(ResourceLimitError);
      expect(() => collect(inflateStreamChunksOnce(compressed, { maxOutputBytes: limit, meter: undefined }))).toThrow(
        expect.objectContaining({ reason: 'max-output-bytes' }),
      );
    });

    it('yields nothing of output that passes it, salvaging bytes only before damage', () => {
      // 100 bytes inflate into a chunk that is not yet full when the 100th passes a limit of 99, so flushing that chunk before the ResourceLimitError would yield 99 bytes first.
      const hundred = seededBytes(100, 13);
      const small = deflateZlib(hundred);
      expect(concat(collect(inflateStreamChunksOnce(small, { maxOutputBytes: 100, meter: undefined })))).toStrictEqual(hundred);
      const meter = processedBytesBudget(LARGE);
      const yielded: Array<Uint8Array> = [];
      let failure: unknown;
      try {
        for (const chunk of inflateStreamChunksOnce(small, { maxOutputBytes: 99, meter })) {
          yielded.push(chunk);
        }
      } catch (error: unknown) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ResourceLimitError);
      expect(failure).toMatchObject({ reason: 'max-output-bytes' });
      expect([yielded.length, meter.used]).toStrictEqual([0, 0]);
    });
  });
});

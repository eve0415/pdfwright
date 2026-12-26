import type { NativePlane, NativeToken, NativeWriter } from './nativeWriter.ts';
import type { FlateRun } from '@pdfwright/core/codec';

import { InvalidArgumentError, contiguousStreamBytes } from '@pdfwright/core';
import { createFlateRunEncoder, inflateZlib, joinFlateRuns, md5 } from '@pdfwright/core/codec';
import * as fc from 'fast-check';
import { assert, describe, expect, it } from 'vitest';

import { escapeNativeString } from '../syntax/nativeString.ts';
import { storedBlockData } from '../testing/storedDeflate.ts';

import { createNativeWriter } from './nativeWriter.ts';

const encoder = new TextEncoder();

// The bytes a single run holds, decompressed through a stream of that run alone.
const inflated = (runs: ReadonlyArray<FlateRun>): Uint8Array => inflateZlib(contiguousStreamBytes(joinFlateRuns(runs))).data;

const chunkLengths = (writer: NativeWriter): Array<number> => writer.chunks.map(chunk => chunk.byteLength);

const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let position = 0;
  for (const chunk of chunks) {
    output.set(chunk, position);
    position += chunk.length;
  }
  return output;
};

// A plane stored as 255 less its samples, whose identity is the digest of the samples.
const inverted = (samples: Uint8Array): NativePlane => {
  const bytes = samples.map(sample => 255 - sample);
  return {
    byteLength: bytes.length,
    identity: md5(samples),
    // One sample a piece, so that a writer that keeps only one of a plane's pieces, or puts them at one place, writes other bytes.
    pieces: () => Array.from(bytes, byte => Uint8Array.of(byte)),
    run: () => {
      const run = createFlateRunEncoder();
      run.push(bytes);
      return run.finish();
    },
  };
};

describe('native writer', () => {
  it('writes CR-terminated lines and raw raster bytes at exact offsets', () => {
    const writer = createNativeWriter();
    writer.line('(', { utf8: '非表示' }, ') Ln');
    const length = writer.offset;
    writer.raw(new Uint8Array([0, 13, 10, 255]));
    expect(length).toBe(new TextEncoder().encode('( (非表示) ) Ln\r').length);
    expect(writer.finish().slice(length)).toStrictEqual(new Uint8Array([0, 13, 10, 255]));
  });

  it('writes a bare CR for a line without tokens', () => {
    const writer = createNativeWriter();
    writer.raw(new Uint8Array([65]));
    writer.line();
    expect(writer.offset).toBe(2);
    expect(writer.finish()).toStrictEqual(new Uint8Array([65, 13]));
  });

  it('writes the same bytes in one array and as runs, from another writer’s text and planes too', () => {
    const inner = createNativeWriter();
    inner.line('q');
    inner.plane(inverted(Uint8Array.of(1, 2)));
    inner.plane(inverted(Uint8Array.of(3)));
    inner.line('Q');
    const writer = createNativeWriter();
    writer.line('a');
    writer.append(inner);
    writer.line('z');
    const expected = Uint8Array.of(97, 13, 113, 13, 254, 253, 252, 81, 13, 122, 13);
    expect(writer.offset).toBe(expected.length);
    expect(writer.finish()).toStrictEqual(expected);
    expect(inflateZlib(contiguousStreamBytes(joinFlateRuns(writer.runs())))).toStrictEqual({ data: expected, warnings: [] });
    expect(writer.digest()).toStrictEqual(
      md5(concat([Uint8Array.of(97, 13, 113, 13), md5(Uint8Array.of(1, 2)), md5(Uint8Array.of(3)), Uint8Array.of(81, 13, 122, 13)])),
    );
  });

  it('gives a prefix that ends anywhere in the text before the first plane, and refuses one past the plane’s start', () => {
    const writer = createNativeWriter();
    writer.line('a'.repeat(69_999));
    writer.plane(inverted(Uint8Array.of(9)));
    writer.line('z');
    const whole = writer.finish();
    for (const length of [0, 1, 65_535, 65_536, 65_537, 70_000]) {
      expect(writer.prefix(length)).toStrictEqual(whole.slice(0, length));
    }
    expect(() => writer.prefix(70_001)).toThrow(InvalidArgumentError);
  });

  it('gives a prefix that ends inside text not yet joined into a full batch', () => {
    const writer = createNativeWriter();
    writer.line('ab');
    writer.line('cd');
    expect(writer.prefix(1)).toStrictEqual(Uint8Array.of(97));
    expect(writer.prefix(4)).toStrictEqual(Uint8Array.of(97, 98, 13, 99));
    writer.line('e');
    expect(writer.finish()).toStrictEqual(encoder.encode('ab\rcd\re\r'));
  });

  it('keeps writing after finish and returns the same bytes from repeated calls', () => {
    const writer = createNativeWriter();
    writer.line('a');
    const first = writer.finish();
    expect(writer.finish()).toStrictEqual(first);
    writer.line('b');
    expect(writer.finish()).toStrictEqual(new Uint8Array([97, 13, 98, 13]));
    expect(first).toStrictEqual(new Uint8Array([97, 13]));
  });
});

describe('native writer batches', () => {
  // Text is joined into batches of 65,536 bytes; each case puts the CR, the space or the last token of a line at byte 65,535, 65,536 or 65,537.
  it.each([
    { name: 'CR at byte 65,535', tokens: ['x'.repeat(65_534)], lengths: [65_535] },
    { name: 'CR at byte 65,536', tokens: ['x'.repeat(65_535)], lengths: [65_536] },
    { name: 'CR at byte 65,537', tokens: ['x'.repeat(65_536)], lengths: [65_536, 1] },
    { name: 'space at byte 65,535', tokens: ['x'.repeat(65_534), 'y'], lengths: [65_536, 1] },
    { name: 'space at byte 65,536', tokens: ['x'.repeat(65_535), 'y'], lengths: [65_536, 2] },
    { name: 'space at byte 65,537', tokens: ['x'.repeat(65_536), 'y'], lengths: [65_536, 3] },
    { name: 'last token at byte 65,535', tokens: ['x'.repeat(65_533), 'y'], lengths: [65_536] },
    { name: 'last token at byte 65,536', tokens: ['x'.repeat(65_534), 'y'], lengths: [65_536, 1] },
    { name: 'last token at byte 65,537', tokens: ['x'.repeat(65_535), 'y'], lengths: [65_536, 2] },
  ])('keeps every byte of a line with its $name', ({ tokens, lengths }) => {
    // `chunks` and `finish()` flush the batch, so `digest()` and `runs()` each read a writer of their own.
    const written = (): NativeWriter => {
      const writer = createNativeWriter();
      writer.line(...tokens);
      return writer;
    };
    const writer = written();
    const expected = encoder.encode(`${tokens.join(' ')}\r`);
    expect(writer.offset).toBe(expected.length);
    expect(chunkLengths(writer)).toStrictEqual(lengths);
    expect(writer.finish()).toStrictEqual(expected);
    expect(written().digest()).toStrictEqual(md5(expected));
    expect(inflated(written().runs())).toStrictEqual(expected);
  });

  // `encodeInto` never splits a scalar value, so a string token whose character would cross the batch ends that batch before it; a `{ utf8 }` token is copied across.
  it.each(['é', '非', '😀'])('writes %s across the end of a batch whole, as a string token and as a utf8 token', character => {
    const size = encoder.encode(character).length;
    for (let start = 65_537 - size; start <= 65_535; start++) {
      const asString = createNativeWriter();
      asString.raw(new Uint8Array(start).fill(97));
      expect(asString.offset).toBe(start);
      asString.line(character);
      expect(asString.offset).toBe(start + size + 1);
      expect(chunkLengths(asString)).toStrictEqual([start, size + 1]);
      expect(asString.finish()).toStrictEqual(concat([new Uint8Array(start).fill(97), encoder.encode(`${character}\r`)]));

      const asUtf8 = createNativeWriter();
      asUtf8.raw(new Uint8Array(start - 1).fill(97));
      asUtf8.line({ utf8: character });
      expect(asUtf8.offset).toBe(start + size + 2);
      expect(chunkLengths(asUtf8)).toStrictEqual([65_536, start + size + 2 - 65_536]);
      expect(asUtf8.finish()).toStrictEqual(concat([new Uint8Array(start - 1).fill(97), encoder.encode(`(${character})\r`)]));
    }
  });

  it('copies raw bytes shorter than a batch and keeps an array of a whole batch or more as it is', () => {
    const short = new Uint8Array(65_535).fill(1);
    const whole = new Uint8Array(65_536).fill(2);
    const writer = createNativeWriter();
    writer.line('a');
    writer.raw(short);
    writer.raw(whole);
    expect(writer.offset).toBe(2 + 65_535 + 65_536);
    expect(writer.chunks.map(chunk => chunk === short || chunk === whole)).toStrictEqual([false, false, true]);
    expect(chunkLengths(writer)).toStrictEqual([65_536, 1, 65_536]);
    expect(writer.finish()).toStrictEqual(concat([encoder.encode('a\r'), short, whole]));
  });

  it('digests text and planes in order, and gives one run for each stretch of text and each plane, with batches before and after each plane', () => {
    const first = encoder.encode(`${'p'.repeat(69_999)}\r`);
    const second = encoder.encode(`${'q'.repeat(65_999)}\r`);
    const third = encoder.encode('r\r');
    const writer = createNativeWriter();
    writer.line('p'.repeat(69_999));
    writer.plane(inverted(Uint8Array.of(1, 2)));
    writer.line('q'.repeat(65_999));
    writer.plane(inverted(Uint8Array.of(3)));
    writer.line('r');
    expect(chunkLengths(writer)).toStrictEqual([65_536, 4464, 2, 65_536, 464, 1, 2]);
    expect(writer.finish()).toStrictEqual(concat([first, Uint8Array.of(254, 253), second, Uint8Array.of(252), third]));
    expect(writer.digest()).toStrictEqual(md5(concat([first, md5(Uint8Array.of(1, 2)), second, md5(Uint8Array.of(3)), third])));
    expect(writer.runs().map(run => inflated([run]))).toStrictEqual([first, Uint8Array.of(254, 253), second, Uint8Array.of(252), third]);
  });

  it('compresses its text at the level the options give, stored at level 0 and compressed by default, and leaves a plane’s run as it is', () => {
    const text = encoder.encode(`${'s'.repeat(70_000)}\r`);
    const writer = createNativeWriter();
    writer.line('s'.repeat(70_000));
    const run = createFlateRunEncoder();
    run.push(Uint8Array.of(5, 6));
    const planeRun = run.finish();
    writer.plane({ ...inverted(Uint8Array.of(250, 249)), run: () => planeRun });
    const [stored, storedPlane] = writer.runs({ level: 0 });
    const [compressed] = writer.runs();
    assert(stored !== undefined && compressed !== undefined);
    expect(concat(storedBlockData(contiguousStreamBytes(joinFlateRuns([stored]))) ?? [])).toStrictEqual(text);
    expect(storedBlockData(contiguousStreamBytes(joinFlateRuns([compressed])))).toBeUndefined();
    expect(inflated([compressed])).toStrictEqual(text);
    expect(storedPlane).toBe(planeRun);
  });

  it('counts appended data as its known digest, between the text around it', () => {
    const inner = createNativeWriter();
    inner.line('inner');
    inner.plane(inverted(Uint8Array.of(1, 2)));
    const outer = createNativeWriter();
    outer.line('before');
    outer.append(inner, inner.digest());
    outer.append(createNativeWriter(), Uint8Array.of(9));
    outer.line('after');
    const text = new TextEncoder();
    expect(outer.digest()).toStrictEqual(md5(concat([text.encode('before\r'), inner.digest(), text.encode('after\r')])));
  });

  it('leaves the bytes it appended from another writer unchanged when that writer writes on, and writes on itself after them', () => {
    const inner = createNativeWriter();
    inner.line('i'.repeat(65_535));
    inner.line('jk');
    const outer = createNativeWriter();
    outer.line('o');
    outer.append(inner);
    inner.line('X'.repeat(65_535));
    inner.line('YZ');
    outer.line('z');
    const expected = encoder.encode(`o\r${'i'.repeat(65_535)}\rjk\rz\r`);
    expect(outer.offset).toBe(expected.length);
    expect(outer.finish()).toStrictEqual(expected);
    expect(inner.finish()).toStrictEqual(encoder.encode(`${'i'.repeat(65_535)}\rjk\r${'X'.repeat(65_535)}\rYZ\r`));
  });
});

describe('properties', () => {
  const call = fc.oneof(
    fc.record({ kind: fc.constant('raw'), bytes: fc.uint8Array({ maxLength: 8 }) }),
    fc.record({ kind: fc.constant('line'), tokens: fc.array(fc.string({ maxLength: 6 }), { maxLength: 4 }) }),
  );

  it('concatenates each call’s bytes and counts them in offset', async () => {
    await fc.assert(
      fc.property(fc.array(call, { maxLength: 12 }), calls => {
        const writer = createNativeWriter();
        const expected: Array<Uint8Array> = [];
        for (const entry of calls) {
          if (entry.kind === 'raw') {
            writer.raw(entry.bytes);
            expected.push(entry.bytes);
          } else {
            writer.line(...entry.tokens);
            expected.push(encoder.encode(`${entry.tokens.join(' ')}\r`));
          }
          expect(writer.offset).toBe(concat(expected).length);
        }
        expect(writer.finish()).toStrictEqual(concat(expected));
      }),
    );
  });
  // Each call's own encoding, kept apart so the reference can join the text, digest the planes by identity and cut the runs at the planes.
  type Part = { readonly kind: 'text'; readonly bytes: Uint8Array } | { readonly kind: 'plane'; readonly samples: Uint8Array };
  type Call =
    | { readonly kind: 'line'; readonly tokens: ReadonlyArray<NativeToken> }
    | { readonly kind: 'raw'; readonly bytes: Uint8Array }
    | { readonly kind: 'plane'; readonly samples: Uint8Array };

  // Long tokens put the end of a batch inside ASCII, a two-, three- or four-byte character and an escaped utf8 token.
  const token: fc.Arbitrary<NativeToken> = fc.oneof(
    fc.string({ maxLength: 6 }),
    fc.string({ unit: 'binary', maxLength: 4 }),
    fc.constantFrom<NativeToken>({ utf8: 'é' }, { utf8: '非' }, { utf8: '😀' }, { utf8: 'a (b) \\' }),
    fc.constantFrom<NativeToken>(`${'a'.repeat(65_533)}é`, `${'b'.repeat(40_000)}非`, '😀'.repeat(16_383), { utf8: `${'c'.repeat(65_532)}😀` }),
  );
  const simpleCall: fc.Arbitrary<Call> = fc.oneof(
    fc.record({ kind: fc.constant('line'), tokens: fc.array(token, { maxLength: 3 }) }),
    fc.record({
      kind: fc.constant('raw'),
      bytes: fc.oneof(
        fc.uint8Array({ maxLength: 8 }),
        fc.constantFrom(65_535, 65_536, 70_000).map(length => new Uint8Array(length).fill(7)),
      ),
    }),
    fc.record({ kind: fc.constant('plane'), samples: fc.uint8Array({ minLength: 1, maxLength: 4 }) }),
  );

  const run = (writer: NativeWriter, calls: ReadonlyArray<Call>, parts: Array<Part>): void => {
    for (const entry of calls) {
      if (entry.kind === 'line') {
        writer.line(...entry.tokens);
        const encoded = entry.tokens.map(value => (typeof value === 'string' ? encoder.encode(value) : escapeNativeString(value.utf8)));
        parts.push({
          kind: 'text',
          bytes: concat([...encoded.flatMap((bytes, index) => (index > 0 ? [Uint8Array.of(32), bytes] : [bytes])), Uint8Array.of(13)]),
        });
      } else if (entry.kind === 'raw') {
        writer.raw(entry.bytes);
        parts.push({ kind: 'text', bytes: entry.bytes });
      } else {
        writer.plane(inverted(entry.samples));
        parts.push({ kind: 'plane', samples: entry.samples });
      }
      expect(writer.offset).toBe(concat(parts.map(part => (part.kind === 'text' ? part.bytes : part.samples))).length);
    }
  };

  it('agrees with each call’s own encoding on the bytes, offset, digest and runs, across batches, planes and appended writers', async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            simpleCall.map(entry => [entry]),
            fc.array(simpleCall, { maxLength: 4 }),
          ),
          { maxLength: 6 },
        ),
        groups => {
          const writer = createNativeWriter();
          const parts: Array<Part> = [];
          // A group of one call is written directly, and a longer group through another writer that is then appended.
          for (const group of groups) {
            if (group.length === 1) {
              run(writer, group, parts);
            } else {
              const inner = createNativeWriter();
              const innerParts: Array<Part> = [];
              run(inner, group, innerParts);
              writer.append(inner);
              parts.push(...innerParts);
            }
          }
          const stored = parts.map(part => (part.kind === 'text' ? part.bytes : part.samples.map(sample => 255 - sample)));
          expect(writer.offset).toBe(concat(stored).length);
          expect(writer.finish()).toStrictEqual(concat(stored));
          expect(writer.digest()).toStrictEqual(md5(concat(parts.map(part => (part.kind === 'text' ? part.bytes : md5(part.samples))))));
          // One run for each plane and for each stretch of text between planes that holds a byte.
          const stretches: Array<Uint8Array> = [];
          let text: Array<Uint8Array> = [];
          for (const [index, part] of parts.entries()) {
            if (part.kind === 'text') {
              text.push(part.bytes);
            } else {
              stretches.push(concat(text), stored[index] ?? new Uint8Array());
              text = [];
            }
          }
          stretches.push(concat(text));
          expect(writer.runs().map(entry => inflated([entry]))).toStrictEqual(stretches.filter(bytes => bytes.length > 0));
        },
      ),
    );
  });
});

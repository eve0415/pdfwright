import type { NativePlane } from './nativeWriter.ts';

import { InvalidArgumentError, contiguousStreamBytes, createFlateRunEncoder, inflateZlib, joinFlateRuns, md5 } from '@pdfwright/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createNativeWriter } from './nativeWriter.ts';

const encoder = new TextEncoder();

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
    bytes: () => bytes,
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

  it('gives a prefix of whole pieces of text, and refuses one that ends inside a piece or past a plane', () => {
    const writer = createNativeWriter();
    writer.line('ab');
    writer.plane(inverted(Uint8Array.of(9)));
    expect(writer.prefix(0)).toStrictEqual(new Uint8Array());
    expect(writer.prefix(3)).toStrictEqual(Uint8Array.of(97, 98, 13));
    expect(() => writer.prefix(1)).toThrow(InvalidArgumentError);
    expect(() => writer.prefix(4)).toThrow(InvalidArgumentError);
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

describe('properties', () => {
  const call = fc.oneof(
    fc.record({ kind: fc.constant('raw'), bytes: fc.uint8Array({ maxLength: 8 }) }),
    fc.record({ kind: fc.constant('line'), tokens: fc.array(fc.string({ maxLength: 6 }), { maxLength: 4 }) }),
  );

  it('concatenates each call’s bytes and counts them in offset', () => {
    fc.assert(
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
});

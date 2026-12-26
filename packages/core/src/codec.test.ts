import { describe, expect, it } from 'vitest';

import { adler32, createDeflateStream, createMd5, deflateRaw, deflateZlib, inflateChunks, inflateRaw, inflateZlib, md5 } from './codec.ts';
import { InvalidArgumentError } from './error/invalidArgumentError.ts';

// What each function that reads bytes gives for `data`, which a caller without type checking can pass as anything.
const READERS: ReadonlyArray<readonly [string, (data: unknown) => object | number]> = [
  // @ts-expect-error -- The type takes a Uint8Array.
  ['deflateRaw', data => deflateRaw(data)],
  // @ts-expect-error -- The type takes a Uint8Array.
  ['deflateZlib', data => deflateZlib(data)],
  // @ts-expect-error -- The type takes a Uint8Array.
  ['createDeflateStream().push', data => createDeflateStream().push(data)],
  // @ts-expect-error -- The type takes a Uint8Array.
  ['inflateRaw', data => inflateRaw(data)],
  // @ts-expect-error -- The type takes a Uint8Array.
  ['inflateZlib', data => inflateZlib(data)],
  // @ts-expect-error -- The type takes a Uint8Array.
  ['inflateChunks', data => [...inflateChunks(data)]],
  // @ts-expect-error -- The type takes a Uint8Array.
  ['adler32', data => adler32(data)],
  // @ts-expect-error -- The type takes a Uint8Array.
  ['md5', data => md5(data)],
  // @ts-expect-error -- The type takes a Uint8Array.
  ['createMd5().update', data => createMd5().update(data).digest()],
];

// A whole DEFLATE or zlib stream, so that only the type of the value that holds it is wrong.
const bufferOf = (name: string): ArrayBuffer => (name === 'inflateRaw' ? deflateRaw : deflateZlib)(Uint8Array.of(1, 2, 3)).buffer;

describe('the bytes the codec functions take', () => {
  it.each(READERS)('are refused by %s when they are not a Uint8Array or a Uint8ClampedArray', (name, read) => {
    const bytes = new Uint8Array(bufferOf(name));
    for (const value of [bytes.buffer, Uint16Array.from(bytes), new DataView(bytes.buffer), [...bytes], 'text', undefined]) {
      expect(() => read(value)).toThrow(InvalidArgumentError);
      expect(() => read(value)).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
    }
  });

  it.each(READERS)('give the same result in a Uint8ClampedArray as in a Uint8Array to %s', (name, read) => {
    const bytes = new Uint8Array(bufferOf(name));
    expect(read(Uint8ClampedArray.from(bytes))).toStrictEqual(read(bytes));
  });

  it('leave a deflate stream able to go on after a piece it refuses', () => {
    const stream = createDeflateStream();
    // @ts-expect-error -- The type takes a Uint8Array.
    expect(() => stream.push(Uint16Array.of(300, 400))).toThrow(InvalidArgumentError);
    const parts = [...stream.push(Uint8Array.of(1, 2, 3)), stream.finish()];
    expect(parts.flatMap(part => [...part])).toStrictEqual([...deflateZlib(Uint8Array.of(1, 2, 3))]);
  });
});

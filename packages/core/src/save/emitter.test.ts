import { describe, expect, it } from 'vitest';

import { createMd5 } from '../hash/md5.ts';

import { emittedChunks, PdfEmitter } from './emitter.ts';

const produced = new Uint8Array([9]);
const withProduce = (): Uint8Array =>
  Object.assign(new Uint8Array([1, 2]), {
    *produce(): Generator<Uint8Array> {
      yield produced;
    },
  });

describe('emitted parts', () => {
  it('passes a Uint8Array through as bytes even when it carries a produce property', () => {
    expect([...emittedChunks([withProduce()])].map(chunk => [...chunk])).toStrictEqual([[1, 2]]);
  });

  it('finishes a viewed Uint8Array that carries a produce property as bytes', () => {
    const emitter = new PdfEmitter();
    emitter.view(withProduce());
    expect(emitter.finish().map(chunk => [...chunk])).toStrictEqual([[1, 2]]);
  });

  it('counts viewed, written and produced bytes in the offset, skips empty views and keeps viewed arrays by identity', () => {
    const emitter = new PdfEmitter();
    const viewed = Uint8Array.of(1, 2, 3);
    emitter.view(viewed);
    emitter.writer.writeAscii('ab');
    emitter.view(new Uint8Array());
    const afterWrite = emitter.offset;
    const length = emitter.produced(function* () {
      yield Uint8Array.of(4, 5);
      yield Uint8Array.of(6, 7, 8);
    });
    emitter.writer.writeAscii('z');
    const parts = emitter.finishParts();
    expect([afterWrite, length, emitter.offset, parts.length, parts[0] === viewed]).toStrictEqual([5, 5, 11, 4, true]);
    expect([...emittedChunks(parts)].map(chunk => [...chunk])).toStrictEqual([[1, 2, 3], [0x61, 0x62], [4, 5], [6, 7, 8], [0x7a]]);
  });

  it('emits data of 16,384 bytes or more as a view and copies shorter data into the buffer', () => {
    const emitter = new PdfEmitter();
    const long = new Uint8Array(16_384).fill(1);
    const short = new Uint8Array(16_383).fill(2);
    emitter.writer.writeAscii('a');
    emitter.data(long);
    emitter.data(short);
    emitter.writer.writeAscii('b');
    const offset = emitter.offset;
    const chunks = emitter.finish();
    expect([offset, chunks.length, chunks[1] === long]).toStrictEqual([32_769, 3, true]);
    expect(chunks.map(chunk => [...chunk])).toStrictEqual([[0x61], [...long], [...short, 0x62]]);
  });

  it('produces a reserved stream and refuses to finish it without streaming', () => {
    const emitter = new PdfEmitter();
    emitter.produced(function* () {
      yield produced;
    });
    expect([...emittedChunks(emitter.finishParts())].map(chunk => [...chunk])).toStrictEqual([[9]]);
    expect(() => emitter.finish()).toThrow('produced output requires a streamed save');
  });

  it('generates a produced stream once while emitting it and hashes every byte from where hashing starts, across chunk boundaries', () => {
    const emitter = new PdfEmitter();
    emitter.view(Uint8Array.of(1, 2, 3));
    // Hashing starts in the middle of the buffered bytes 'abcdef', so the hash skips 'abcd' and every byte before.
    emitter.writer.writeAscii('abcd');
    emitter.hashFrom(createMd5().update(Uint8Array.of(0xee)));
    emitter.writer.writeAscii('ef');
    emitter.view(Uint8Array.of(4, 5));
    let generated = 0;
    emitter.produced(function* () {
      generated++;
      yield Uint8Array.of(6);
      yield Uint8Array.of(7, 8);
    });
    emitter.writer.writeAscii('g');
    const hash = emitter.hashed();
    // Taking the hash stops hashing, so bytes emitted after it, such as a trailer and footer, are not fed to it.
    emitter.writer.writeAscii('h');
    emitter.view(Uint8Array.of(9));
    emitter.finishParts();
    const expected = createMd5()
      .update(Uint8Array.of(0xee, 0x65, 0x66, 4, 5, 6, 7, 8, 0x67))
      .digest();
    expect([generated, hash === undefined ? undefined : [...hash.digest()], emitter.hashed()]).toStrictEqual([1, [...expected], undefined]);
  });

  it.each([
    ['generates a stream whose length is not given', false, undefined, 1],
    ['takes a given length without generating the stream', false, 3, 0],
    ['generates a stream whose length is given while hashing', true, 3, 1],
  ] as const)('%s', (_, hashing, measured, expectedGenerated) => {
    const emitter = new PdfEmitter();
    emitter.writer.writeAscii('a');
    const hash = createMd5();
    if (hashing) {
      emitter.hashFrom(hash);
    }
    let generated = 0;
    const length = emitter.produced(function* () {
      generated++;
      yield Uint8Array.of(6);
      yield Uint8Array.of(7, 8);
    }, measured);
    emitter.writer.writeAscii('b');
    emitter.hashed();
    const whileEmitting = generated;
    expect([whileEmitting, length, emitter.offset, [...hash.digest()]]).toStrictEqual([
      expectedGenerated,
      3,
      5,
      [
        ...createMd5()
          .update(hashing ? Uint8Array.of(6, 7, 8, 0x62) : new Uint8Array())
          .digest(),
      ],
    ]);
    expect([...emittedChunks(emitter.finishParts())].map(chunk => [...chunk])).toStrictEqual([[0x61], [6], [7, 8], [0x62]]);
  });

  it('has no hash unless one is given', () => {
    const emitter = new PdfEmitter();
    emitter.writer.writeAscii('a');
    expect(emitter.hashed()).toBeUndefined();
  });
});

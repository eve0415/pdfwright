import type { RandomAccessSource } from '../../parse/sourcePages.ts';
import type { RenderWarning } from '../renderWarnings.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { buildPdf, streamBody } from '../../testing/pdfBuilder.ts';
import { renderPage } from '../renderPage.ts';

import { CacheFullError, renderRemotePage } from './remoteSourceExample.ts';

const CHUNK = 4096;
const SIZE = { size: { kind: 'resolution', pixelsPerInch: 72 } } as const;

// A 20 by 10 point page, blue on the left half and red on the right, whose content names an XObject it does not define and runs `padding` bytes past it, then draws `forms` forms of a green point each, every form followed by an object of `gap` bytes, after an object of `unused` bytes; no call reads the objects of `gap` and `unused` bytes.
const remotePdf = (padding: number, unused: number, forms: number, gap: number): Uint8Array => {
  const draws = Array.from({ length: forms }, (_, index) => `/F${String(index)} Do`).join(' ');
  const objects = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
    {
      number: 3,
      body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 20 10]/Resources<</XObject<<${Array.from({ length: forms }, (_, index) => `/F${String(index)} ${String(10 + 2 * index)} 0 R`).join('')}>>>>/Contents 4 0 R>>`,
    },
    { number: 5, body: streamBody('', 'u'.repeat(unused)) },
    { number: 4, body: streamBody('', `0 0 1 rg 0 0 10 10 re f /Missing Do\n%${'p'.repeat(padding)}\n1 0 0 rg 10 0 10 10 re f ${draws}`) },
  ];
  for (let index = 0; index < forms; index += 1) {
    objects.push(
      { number: 10 + 2 * index, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 20 10]', `0 1 0 rg ${String(10 + (index % 10))} 0 1 1 re f`) },
      { number: 11 + 2 * index, body: streamBody('', 'g'.repeat(gap)) },
    );
  }
  return buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects }]).bytes;
};

// A fetch of `bytes` that records the offset and length of each range it is asked for.
const fetcher =
  (bytes: Uint8Array, fetched: Array<readonly [number, number]>) =>
  (offset: number, length: number): Promise<Uint8Array> => {
    fetched.push([offset, length]);
    return Promise.resolve(bytes.slice(offset, offset + length));
  };

// The chunks of `bytes` that loading and then rendering its first page ask a source for, with the example's options, and the most that either call asks for.
const reference = (bytes: Uint8Array): { readonly chunks: ReadonlyArray<number>; readonly mostChunks: number } => {
  const calls = [new Set<number>(), new Set<number>()];
  let call = 0;
  const source: RandomAccessSource = {
    byteLength: bytes.length,
    read(offset, target) {
      for (let index = Math.floor(offset / CHUNK); index * CHUNK < offset + target.length; index += 1) {
        calls[call]?.add(index);
      }
      target.set(bytes.subarray(offset, offset + target.length));
      return target.length;
    },
  };
  const document = loadDocument(source, { sourcePageBytes: CHUNK, headerValidation: 'on-read' });
  call = 1;
  renderPage(document, 0, SIZE);
  const [load = new Set<number>(), render = new Set<number>()] = calls;
  return { chunks: [...load.union(render)].toSorted((a, b) => a - b), mostChunks: Math.max(load.size, render.size) };
};

const inMemory = (bytes: Uint8Array): readonly [Array<number>, ReadonlyArray<RenderWarning>] => {
  const page = renderPage(loadDocument(bytes), 0, SIZE);
  return [[...page.rgba], page.warnings];
};

describe('readme remote-source example', () => {
  it('renders a page as from the bytes in memory, fetching each chunk the calls read once and no other', async () => {
    const bytes = remotePdf(20_000, 12_000, 0, 0);
    const fetched: Array<readonly [number, number]> = [];
    const page = await renderRemotePage(bytes.length, fetcher(bytes, fetched), 0, CHUNK, 16);
    expect([page.width, page.height, [...page.rgba.subarray(0, 4)], [...page.rgba.subarray(76, 80)], page.warnings.map(warning => warning.kind)]).toStrictEqual(
      [20, 10, [0, 0, 255, 255], [255, 0, 0, 255], ['content-unreadable']],
    );
    expect([[...page.rgba], page.warnings]).toStrictEqual(inMemory(bytes));
    const { chunks } = reference(bytes);
    expect(fetched.toSorted(([a], [b]) => a - b)).toStrictEqual(chunks.map(index => [index * CHUNK, Math.min(CHUNK, bytes.length - index * CHUNK)]));
    expect([chunks.length, Math.ceil(bytes.length / CHUNK)]).toStrictEqual([7, 8]);
  });

  it('renders with a cache of as many chunks as a call reads, and refuses the call with one fewer', async () => {
    // Each form's data is a read of a few bytes that holds a chunk of its own.
    const bytes = remotePdf(0, 0, 10, 5000);
    expect(reference(bytes).mostChunks).toBe(10);
    const page = await renderRemotePage(bytes.length, fetcher(bytes, []), 0, CHUNK, 10);
    expect([[...page.rgba], page.warnings]).toStrictEqual(inMemory(bytes));
    const refused = renderRemotePage(bytes.length, fetcher(bytes, []), 0, CHUNK, 9);
    await expect(refused).rejects.toThrow(CacheFullError);
    await expect(refused).rejects.toThrow(expect.objectContaining({ cacheChunks: 9 }));
  });

  it('passes on what the fetch rejects with', async () => {
    const bytes = remotePdf(0, 0, 0, 0);
    const failure = new TypeError('network error');
    await expect(renderRemotePage(bytes.length, () => Promise.reject(failure), 0, CHUNK, 16)).rejects.toBe(failure);
  });

  it('refuses a fetched range whose length is not the one it asked for', async () => {
    // A server that ignores Range answers every request with the whole file.
    const bytes = remotePdf(20_000, 0, 0, 0);
    await expect(renderRemotePage(bytes.length, () => Promise.resolve(bytes.slice(0)), 0, CHUNK, 16)).rejects.toThrow(RangeError);
  });

  describe('properties', () => {
    it('renders as from memory when the cache holds as many chunks as a call reads, and refuses the call otherwise', async () => {
      await fc.assert(
        fc.property(
          fc.integer({ min: 0, max: 20_000 }),
          fc.integer({ min: 0, max: 12_000 }),
          fc.integer({ min: 0, max: 12 }),
          fc.integer({ min: 0, max: 6000 }),
          fc.integer({ min: 2, max: 16 }),
          async (padding, unused, forms, gap, cacheChunks) => {
            const file = remotePdf(padding, unused, forms, gap);
            const outcome = await renderRemotePage(file.length, fetcher(file, []), 0, CHUNK, cacheChunks).then(
              page => [[...page.rgba], page.warnings],
              (error: unknown) => (error instanceof CacheFullError ? error.cacheChunks : error),
            );
            expect(outcome).toStrictEqual(cacheChunks >= reference(file).mostChunks ? inMemory(file) : cacheChunks);
          },
        ),
      );
    });
  });
});

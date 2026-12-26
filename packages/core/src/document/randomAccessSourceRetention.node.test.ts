import type { RandomAccessSource } from '../parse/sourcePages.ts';

import { expect, it } from 'vitest';

import { pt } from '../length/length.ts';
import { placePage } from '../place/placePage.ts';
import { renderPage } from '../render/renderPage.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const PAGE = 4096;

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collector = (): (() => void) => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  return gc;
};

// A WeakRef keeps its target until the job that made or read it has ended, so the references are read in a later task than the one that made them.
const nextTask = async (): Promise<void> => {
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
};

it('holds no more pages of the source than its cache after the load and after each render, however many it read', async () => {
  // Four pages whose content streams each span three pages of the source, with the page dictionaries and streams kept in the parsed-object cache.
  const pages = [3, 4, 5, 6];
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: `<</Type/Pages/Kids[${pages.map(number => `${String(2 * number - 3)} 0 R`).join(' ')}]/Count 4>>` },
        ...pages.flatMap(number => [
          { number: 2 * number - 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents ${String(2 * number - 2)} 0 R/Resources<<>>>>` },
          { number: 2 * number - 2, body: streamBody('', `0 0 1 rg 0 0 5 5 re f\n%${'p'.repeat(3 * PAGE)}\n1 0 0 rg 5 5 5 5 re f`) },
        ]),
      ],
    },
  ]);
  const read: Array<WeakRef<Uint8Array>> = [];
  const source: RandomAccessSource = {
    byteLength: bytes.length,
    read(offset, target) {
      // A page, or a range read for a stream that covers a whole page.
      if (offset % PAGE === 0 && target.length === Math.min(PAGE, bytes.length - offset)) {
        read.push(new WeakRef(target));
      }
      target.set(bytes.subarray(offset, offset + target.length));
      return target.length;
    },
  };
  // The pages a reference reaches once the job that read them has ended, counted after the load and after each page's render, each in a task of its own.
  const held = async (): Promise<number> => {
    await nextTask();
    collector()();
    return read.filter(reference => reference.deref() !== undefined).length;
  };
  const document = loadDocument(source, { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
  const counts = [await held()];
  for (let index = 0; index < document.pageCount; index++) {
    renderPage(document, index, { size: { kind: 'fit', width: 8, height: 8 } });
    counts.push(await held());
  }
  // The ranges read for the content streams' spans are gone with the renders, and only the two pages the cache keeps remain while the document does.
  expect([read.length > 2 * pages.length, counts, document.pageCount]).toStrictEqual([true, [2, 2, 2, 2, 2], 4]);
});

// The target holding the page placed by view, drawn on its page; the source's document is reachable only inside this call.
const placed = (input: RandomAccessSource | Uint8Array) => {
  const target = createDocument();
  const form = placePage(target, loadDocument(input, { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE }), 0);
  target.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(20)) }).draw(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
  });
  return target;
};

it("keeps no page of a source alive through a target holding its stream data by view once the source's document is collected, and saves the target as before", async () => {
  // A page that draws an unfiltered image of 30,000 bytes, its data across eight pages of the source.
  const samples = Uint8Array.from({ length: 30_000 }, (_, index) => (index * 7) % 251);
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents 4 0 R/Resources<</XObject<</Im 5 0 R>>>>>>' },
        { number: 4, body: streamBody('', 'q 10 0 0 20 0 0 cm /Im Do Q') },
        { number: 5, body: streamBody('/Type/XObject/Subtype/Image/Width 100/Height 300/ColorSpace/DeviceGray/BitsPerComponent 8', latin1Text(samples)) },
      ],
    },
  ]);
  const read: Array<WeakRef<Uint8Array>> = [];
  const source: RandomAccessSource = {
    byteLength: bytes.length,
    read(offset, target) {
      if (offset % PAGE === 0 && target.length === Math.min(PAGE, bytes.length - offset)) {
        read.push(new WeakRef(target));
      }
      target.set(bytes.subarray(offset, offset + target.length));
      return target.length;
    },
  };
  const target = placed(source);
  await nextTask();
  collector()();
  // The source's cache kept two pages, which a target holding the cache would keep alive.
  expect([read.length >= 2, read.filter(reference => reference.deref() !== undefined).length]).toStrictEqual([true, 0]);
  expect(target.save().toBytes()).toStrictEqual(placed(bytes).save().toBytes());
});

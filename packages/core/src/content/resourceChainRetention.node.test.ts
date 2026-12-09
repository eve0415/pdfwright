import type { LoadedDocument } from '../document/loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { renderPage } from '../render/renderPage.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The heap and ArrayBuffer bytes still held after two collections; the node project starts its workers with --expose-gc.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (!isCollector(gc) || typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must expose gc and process.memoryUsage');
  }
  gc();
  gc();
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || !('arrayBuffers' in usage)) {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  const { heapUsed, arrayBuffers } = usage;
  if (typeof heapUsed !== 'number' || typeof arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return heapUsed + arrayBuffers;
};

const SENTINEL = 9999;
const INNER = 9998;
const FORMS = 8;
const ENTRIES = 2000;
const entries = Array.from({ length: ENTRIES }, (_, index) => `/P${index.toString(36)}<<>>`).join('');

type Call = (document: LoadedDocument) => void;

const render: Call = document => {
  renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
};
const walk: Call = document => {
  walkPaints(document, 0, () => undefined, { forms: 'once-per-state' });
};

// The bytes held while `call` reads image 9999, after the page has drawn eight forms, against the bytes held before the call. Each form has its own Resources and draws an inner form that extends its resource chain and fills a square. The parsed-object cache keeps nothing, so a form's dictionaries are dropped once its draw ends unless the call keeps them. With `kept`, each Resources holds 2,000 empty property lists; otherwise the same lists sit beside Resources, under a key nothing reads.
const heldAfterForms = (kept: boolean, call: Call): number => {
  let sampled: number | undefined;
  const xobjects = `/XObject<</Inner ${String(INNER)} 0 R>>`;
  const objects = Array.from({ length: FORMS }, (_, index) => ({
    number: 100 + index,
    body: streamBody(
      `/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<${xobjects}${kept ? `/Properties<<${entries}>>` : ''}>>${kept ? '' : `/Unread<<${entries}>>`}`,
      '/Inner Do',
    ),
  }));
  const names = objects.map(({ number }) => `/X${String(number)} ${String(number)} 0 R`).join('');
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          content: `${objects.map(({ number }) => `/X${String(number)} Do`).join(' ')} /S Do`,
          resources: `/XObject<<${names}/S ${String(SENTINEL)} 0 R>>`,
          mediaBox: '0 0 1 1',
        },
      ],
      objects: [
        ...objects,
        { number: INNER, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', '0 0 1 1 re f') },
        { number: SENTINEL, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080') },
      ],
    }),
    {
      parsedObjectCacheBytes: 0,
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL && sampled === undefined) {
          sampled = heldBytes();
        }
      },
    },
  );
  const before = heldBytes();
  call(document);
  if (sampled === undefined) {
    throw new Error('the call did not read the image');
  }
  return sampled - before;
};

// What the page with heavy Resources holds beyond the page with empty ones, from five samples of each taken in turn after one call of each, which compiles code and fills caches that later calls find. The least sample of each is taken, since collection and compilation only ever add to what a sample reads.
const growth = (call: Call): number => {
  heldAfterForms(true, call);
  heldAfterForms(false, call);
  const samples = Array.from({ length: 5 }, () => [heldAfterForms(true, call), heldAfterForms(false, call)] as const);
  return Math.min(...samples.map(([held]) => held)) - Math.min(...samples.map(([, held]) => held));
};

const KIBIBYTE = 1024;

// The eight Resources hold 16,000 empty dictionaries, about 4.5 MiB once parsed, so 1 MiB separates holding them from not.
describe('what a call holds of the forms a page has drawn', () => {
  it('holds none of the resource dictionaries the parsed-object cache dropped when it renders the page', () => {
    expect(growth(render) < 1024 * KIBIBYTE).toBe(true);
  });

  it('holds none of the resource dictionaries the parsed-object cache dropped when it walks the paints of the page', () => {
    expect(growth(walk) < 1024 * KIBIBYTE).toBe(true);
  });
});

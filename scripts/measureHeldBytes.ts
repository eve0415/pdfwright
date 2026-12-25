// Measures what a render holds against what its held-bytes ledger counts, on pages that drive the holders `maxHeldBytes` counts, and prints one JSON line for each page and a last one with the largest excess.
// Run with `pnpm exec node --expose-gc scripts/measureHeldBytes.ts`. It is a benchmark, not a test: its heap figures depend on the engine and are not part of the gate.
import type { RenderedPage } from '../packages/core/src/render/renderPage.ts';
import type { TestObject } from '../packages/core/src/testing/pdfBuilder.ts';

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';

import { createBudget } from '../packages/core/src/document/budget.ts';
import { loadDocument } from '../packages/core/src/document/loadDocument.ts';
import { HeldBytes } from '../packages/core/src/operation/heldBytes.ts';
import { renderPage, renderPageInterpreted } from '../packages/core/src/render/renderPage.ts';
import { buildPdf, streamBody } from '../packages/core/src/testing/pdfBuilder.ts';

// A page of `content` with `resources` beside the document's other `objects`, numbered from 10.
const page = (content: string, resources = '', objects: ReadonlyArray<TestObject> = []): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

const HELVETICA = '/Font<</F 10 0 R>>';
const HELVETICA_OBJECT: TestObject = { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' };
const GLYPHS = 390_000;
const range = (count: number): Array<number> => Array.from({ length: count }, (_, index) => index);

// Each page drives one family of holders: the shown glyphs of one string and of many, the operands before an operator, the copies of a shared dash array, the drawing buffers of transparency groups and an image, and the content interpreter's fonts.
const FIXTURES: Record<string, () => Uint8Array> = {
  empty: () => page(''),
  'one-string': () => page(`BT /F 1 Tf 10 10 Td (${'a'.repeat(GLYPHS)}) Tj ET`, HELVETICA, [HELVETICA_OBJECT]),
  'tj-runs': () => page(`BT /F 1 Tf 10 10 Td ${`[(${'a'.repeat(50)}) -20 (${'a'.repeat(50)})] TJ `.repeat(GLYPHS / 100)}ET`, HELVETICA, [HELVETICA_OBJECT]),
  operands: () =>
    page(`${`[${'[]'.repeat(60)}] `.repeat(11_000)}/X Do`, '/XObject<</X 10 0 R>>', [
      // The form runs past the 256 operations between two polls, so that a poll samples the operands while it runs.
      { number: 10, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 1 1 re f '.repeat(512)) },
    ]),
  'dash-copies': () =>
    page(
      `${range(1000)
        .map(index => `/G${String(index)} gs`)
        .join(' ')} 0 0 m 100 100 l S`,
      `/ExtGState<<${range(1000)
        .map(index => `/G${String(index)} ${String(20 + index)} 0 R`)
        .join('')}>>`,
      [{ number: 10, body: `[${range(7000).join(' ')}]` }, ...range(1000).map(index => ({ number: 20 + index, body: '<</D[10 0 R 0]>>' }))],
    ),
  transparency: () =>
    page('/A gs /X1 Do', '/ExtGState<</A<</ca 0.5/CA 0.5>>>>/XObject<</X1 10 0 R>>', [
      {
        number: 10,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 595 842]/Group<</S/Transparency>>/Resources<</ExtGState<</A<</ca 0.5>>>>/XObject<</X2 11 0 R>>>>',
          '/A gs /X2 Do',
        ),
      },
      {
        number: 11,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 595 842]/Group<</S/Transparency>>/Resources<</XObject<</Im 12 0 R>>>>',
          '1 0 0 rg 0 0 595 842 re f q 400 0 0 400 100 200 cm /Im Do Q',
        ),
      },
      {
        number: 12,
        body: streamBody(
          '/Type/XObject/Subtype/Image/Width 256/Height 256/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/ASCIIHexDecode',
          `${'0080FF'.repeat(256 * 256)}>`,
        ),
      },
    ]),
  fonts: () =>
    page(
      `BT ${range(3000)
        .map(index => `/F${String(index)} 1 Tf (abc) Tj`)
        .join(' ')} ET`,
      `/Font<<${range(3000)
        .map(index => `/F${String(index)} ${String(10 + index)} 0 R`)
        .join('')}>>`,
      range(3000).map(index => ({
        number: 10 + index,
        body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[32 ${range(100)
          .map(name => `/g${String(name)}`)
          .join('')}]>>>>`,
      })),
    ),
};

const heapBytes = (): number => {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
};

interface Peak {
  // The most heap and ArrayBuffer bytes held above the baseline, sampled after a collection at each poll of the call and once it returns.
  readonly held: number;
  // The same samples before the collection, which include garbage not yet collected.
  readonly beforeCollection: number;
}

// Renders the first page of `bytes`, loaded inside the measurement, with `render`, collecting at each poll of the call, and gives the peaks above the heap held before the load.
const measured = (bytes: Uint8Array, collect: () => void, render: (document: ReturnType<typeof loadDocument>) => RenderedPage): Peak => {
  collect();
  collect();
  const baseline = heapBytes();
  let held = 0;
  let beforeCollection = 0;
  const sample = (): void => {
    beforeCollection = Math.max(beforeCollection, heapBytes() - baseline);
    collect();
    held = Math.max(held, heapBytes() - baseline);
  };
  const document = loadDocument(bytes);
  const budget = createBudget([document], {
    shouldStop: () => {
      sample();
      return false;
    },
  });
  const rendered = budget.run(() => render(document));
  sample();
  if (rendered.rgba.length === 0) {
    throw new Error('the page has no pixels');
  }
  return { held, beforeCollection };
};

const measure = (name: string): void => {
  const fixture = FIXTURES[name];
  const { gc } = globalThis;
  if (fixture === undefined || gc === undefined) {
    throw new Error(`run as node --expose-gc scripts/measureHeldBytes.ts, with a fixture of ${Object.keys(FIXTURES).join(', ')}`);
  }
  const collect = (): void => {
    gc();
  };
  const bytes = fixture();
  // The counted peak P, from a ledger whose bound nothing reaches, so that every holder counts at its multiplier and no cache drops anything, as at maxHeldBytes: P.
  const ledger = new HeldBytes({ maxBytes: Number.MAX_SAFE_INTEGER, reason: 'max-held-bytes', call: 'renderPage' });
  const counting = measured(bytes, collect, document => renderPageInterpreted(document, 0, {}, () => undefined, undefined, ledger));
  const counted = ledger.peakBytes;
  const bounded = measured(bytes, collect, document => renderPage(document, 0, { maxHeldBytes: counted }));
  console.log(
    JSON.stringify({
      fixture: name,
      counted,
      held: counting.held,
      beforeCollection: counting.beforeCollection,
      heldAtBound: bounded.held,
      excess: Math.max(counting.held, bounded.held) - counted,
    }),
  );
};

if (process.argv[2] === '--measure') {
  measure(process.argv[3] ?? '');
} else {
  let largest: { readonly fixture: string; readonly excess: number } | undefined;
  for (const name of Object.keys(FIXTURES)) {
    // Each page runs in a process of its own, so that no page's heap or compiled code is in another's baseline.
    const child = spawn(process.execPath, ['--expose-gc', import.meta.filename, '--measure', name]);
    const [output, errors, closed] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
    if (closed[0] !== 0) {
      throw new Error(`${name}: ${errors}`);
    }
    const line = output.trim();
    const result: unknown = JSON.parse(line);
    if (typeof result !== 'object' || result === null || !('excess' in result) || typeof result.excess !== 'number') {
      throw new TypeError(`${name}: unexpected output ${line}`);
    }
    process.stdout.write(`${line}\n`);
    if (largest === undefined || result.excess > largest.excess) {
      largest = { fixture: name, excess: result.excess };
    }
  }
  process.stdout.write(`${JSON.stringify({ largestExcess: largest })}\n`);
}

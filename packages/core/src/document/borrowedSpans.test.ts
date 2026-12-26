import type { SegmentedStreamBytes } from '../index.ts';
import type { PagePaint } from '../inspect.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, loadDocument, PdfDictionaryEntries, pdfReference, readContentOperations } from '../index.ts';
import { walkPaints } from '../inspect.ts';
import { hostileSpan, spanCuts, spanKinds } from '../testing/hostileSpans.ts';
import { buildPdf, latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';
import { atCuts } from '../testing/streamCuts.ts';

const content = '0 0 m 10 10 l S 0 0 5 5 re f\n';
const paintBytes = latin1Bytes(content);
const reference = pdfReference(4, 0);

const page = (operations: string): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', operations) },
      ],
    },
  ]).bytes;

const paints = (document: ReturnType<typeof loadDocument>) => {
  const output: Array<PagePaint> = [];
  walkPaints(document, 0, paint => {
    output.push(paint);
    return undefined;
  });
  return output;
};

const detached = (read: () => void): void => {
  expect(read).toThrow(InvalidArgumentError);
  expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
};

it('reads paints from a page stream whose first span misreports its length', { timeout: 3000 }, () => {
  const base = page(content);
  const edited = loadDocument(base);
  edited.set(reference, {
    kind: 'stream',
    dictionary: new PdfDictionaryEntries(),
    data: { byteLength: paintBytes.length, spans: [hostileSpan(paintBytes.subarray(0, 8), 'length'), paintBytes.subarray(8)] },
  });
  expect(paints(edited)).toStrictEqual(paints(loadDocument(base)));
});

it('refuses a detached load segment used by a previously walked page', { timeout: 3000 }, () => {
  const bytes = page(' '.repeat(130_000) + content);
  const first = bytes.slice(0, 65_536);
  const second = hostileSpan(bytes.slice(65_536, 131_072), 'detached');
  const document = loadDocument([first, second, bytes.slice(131_072)]);
  expect(paints(document)).toStrictEqual(paints(loadDocument(bytes)));
  second.buffer.transfer();
  detached(() => paints(document));
});

const readDetachedOperations = (): void => {
  const first = hostileSpan(paintBytes.subarray(0, 8), 'detached');
  const operations = readContentOperations({ byteLength: paintBytes.length, spans: [first, paintBytes.subarray(8)] });
  first.buffer.transfer();
  operations.next();
};

it('refuses content detached before the operation iterator starts', { timeout: 3000 }, () => {
  expect(readDetachedOperations).toThrow(InvalidArgumentError);
  expect(readDetachedOperations).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});

const withSpans = (cuts: ReadonlyArray<number>, run: (layout: SegmentedStreamBytes) => void): void => {
  const layout = atCuts(paintBytes, cuts);
  if (!('spans' in layout)) {
    throw new Error('expected several spans');
  }
  run(layout);
};

describe('properties', () => {
  it.each(spanKinds)('reads a %s span at every position in a content stream', { timeout: 3000 }, async kind => {
    const base = page(content);
    const expectedPaints = paints(loadDocument(base));
    const expectedOperations = [...readContentOperations(paintBytes)];
    await fc.assert(
      fc.property(spanCuts, cuts => {
        withSpans(cuts, layout => {
          for (const [position, bytes] of layout.spans.entries()) {
            const span = hostileSpan(bytes, kind);
            const data = { byteLength: layout.byteLength, spans: layout.spans.map((piece, index) => (index === position ? span : piece)) };
            const document = loadDocument(base);
            document.set(reference, { kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
            expect([...readContentOperations(data)]).toStrictEqual(expectedOperations);
            expect(document.decodeStream(reference).data).toStrictEqual(paintBytes);
            expect(paints(document)).toStrictEqual(expectedPaints);
          }
        });
      }),
    );
  });

  it('refuses a detached span at every position in a content stream', { timeout: 3000 }, async () => {
    const base = page(content);
    await fc.assert(
      fc.property(spanCuts, cuts => {
        withSpans(cuts, layout => {
          for (const [position, bytes] of layout.spans.entries()) {
            const span = hostileSpan(bytes, 'detached');
            const data = { byteLength: layout.byteLength, spans: layout.spans.map((piece, index) => (index === position ? span : piece)) };
            const operations = readContentOperations(data);
            const document = loadDocument(base);
            document.set(reference, { kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
            span.buffer.transfer();
            const reads = {
              create: () => readContentOperations(data),
              iterate: () => operations.next(),
              decode: () => document.decodeStream(reference),
              paint: () => paints(document),
            };
            for (const read of Object.values(reads)) {
              let failure: unknown;
              try {
                read();
              } catch (error: unknown) {
                failure = error;
              }
              expect(failure).toBeInstanceOf(InvalidArgumentError);
              expect(failure).toMatchObject({ reason: 'detached-input' });
            }
          }
        });
      }),
    );
  });
});

it('refuses to join a saved PDF after a borrowed source segment is detached', { timeout: 3000 }, () => {
  const bytes = page(content);
  const first = bytes.slice(0, 16);
  const second = bytes.slice(16);
  const saved = loadDocument([first, second]).save({ mode: 'incremental' });
  expect(saved.toBytes()).toStrictEqual(bytes);
  first.buffer.transfer();
  const read = () => saved.toBytes();
  expect(read).toThrow(InvalidArgumentError);
  expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});

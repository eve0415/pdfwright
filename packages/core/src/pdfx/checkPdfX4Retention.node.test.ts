import type { LoadedDocument } from '../document/loadDocument.ts';

import { expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { heldHeap } from '../testing/heldHeap.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { checkPdfX4 } from './checkPdfX4.ts';

const OBJECTS = 400;
const INTEGERS = Array.from({ length: 300 }, (_, index) => String(index)).join(' ');

// Each integer of an array is an object of at least 24 bytes, so the parsed objects together take at least 2,880,000 bytes.
const MOST = 1024 * 1024;

const document = (body: string, shouldStop: () => boolean): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R/Extra[${Array.from({ length: OBJECTS }, (_, index) => `${String(index + 4)} 0 R`).join(' ')}]>>` },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/TrimBox[0 0 10 10]/Resources<<>>>>' },
          ...Array.from({ length: OBJECTS }, (_, index) => ({ number: index + 4, body })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    { parsedObjectCacheBytes: 0, shouldStop },
  );

it.each([
  ['arrays', `[${INTEGERS}]`],
  ['actions', `<</S/URI/D[${INTEGERS}]>>`],
  ['annotations with appearances', `<</Subtype/Square/AP<<>>/D[${INTEGERS}]>>`],
  ['forms', streamBody(`/Subtype/Form/BBox[0 0 1 1]/D[${INTEGERS}]`, 'q Q')],
])('holds one of many %s at a time', (_, body) => {
  let before = Infinity;
  let most = 0;
  let calls = 0;
  const input = document(body, () => {
    calls++;
    // The check asks some hundreds of times, and each measurement collects twice.
    if (calls % 16 === 0) {
      most = Math.max(most, heldHeap() - before);
    }
    return false;
  });
  calls = 0;
  before = heldHeap();
  const report = checkPdfX4(input);
  expect(report.findings.find(finding => finding.rule === 'X4-LZW')?.status).toBe('passed');
  expect(calls).toBeGreaterThan(320);
  expect(most).toBeLessThanOrEqual(MOST);
});

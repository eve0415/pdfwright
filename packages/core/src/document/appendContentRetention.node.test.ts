import type { LoadedDocument } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';

import { internalsOf } from './documentInternals.ts';
import { pageContent } from './inspectSaved.ts';
import { loadDocument } from './loadDocument.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  // A WeakRef keeps its target until the job that made or read it has ended, so each collection runs in a later task.
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

const load = (): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 20 20]>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<<>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', '1 w') },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

describe('what a document holds of the content streams an append isolated', () => {
  it('lets go of an edited stream once another edit replaces it, and of no stream still in use', async () => {
    const document = load();
    const page = document.page(0);
    // The page's own stream as edited, 4, the first drawn stream, 5, with the q and Q around the page's own, 6 and 7, and the second drawn stream, 8.
    document.replaceStreamData(pdfReference(4, 0), latin1Bytes('2 w'), { filter: 'FlateDecode' });
    for (const width of [3, 4]) {
      page.appendContent(content => {
        content.lineWidth(width);
      });
    }
    // Only weak references to the edits leave this function.
    const edits = (): Array<WeakRef<object>> =>
      [4, 5, 8].map(number => {
        const change = internalsOf(document)?.objects.changes.get(number);
        if (change === undefined) {
          throw new Error(`object ${String(number)} has no edit`);
        }
        return new WeakRef(change);
      });
    const references = edits();
    for (const number of [4, 5]) {
      document.replaceStreamData(pdfReference(number, 0), latin1Bytes('5 w'), { filter: 'FlateDecode' });
    }
    await collect();
    // Reading the page's content afterwards keeps the document reachable until here.
    expect([references.map(reference => reference.deref() !== undefined), pageContent(document, 0)]).toStrictEqual([
      [false, false, true],
      'q\n5 w\nQ\n5 wq\n4 w\nQ\n',
    ]);
  });
});

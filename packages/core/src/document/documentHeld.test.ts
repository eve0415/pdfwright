import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { RenderPageOptions } from '../render/renderPage.ts';
import type { ObjectChange } from './editedObjects.ts';

import { describe, expect, it } from 'vitest';

import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { renderPage, renderPageInterpreted } from '../render/renderPage.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { createBudget } from './budget.ts';
import { editedObjectsHeldBytes } from './documentHeld.ts';
import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';

const OPTIONS: RenderPageOptions = { size: { kind: 'resolution', pixelsPerInch: 72 } };

// A bound no page here comes near, with a reason no limit of these pages uses, so that the ledger refuses nothing and every holder takes through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-processed-bytes', call: 'renderPage' } as const;

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, character => character.charCodeAt(0));

// What a render of page `pageIndex` of `document` under `maxHeldBytes` draws and warns of, or the holder its refusal names.
const outcome = (
  document: ReturnType<typeof loadDocument>,
  pageIndex: number,
  maxHeldBytes: number,
): readonly [Array<number>, Array<readonly [string, string | undefined]>] | string | undefined => {
  try {
    const page = renderPage(document, pageIndex, { ...OPTIONS, maxHeldBytes });
    return [[...page.rgba], page.warnings.map(({ kind, reason }) => [kind, reason] as const)];
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return /^(.+?) would hold more than /u.exec(error.message)?.[1];
  }
};

// What each holder took at its peak in a render of the first page of `document` under `held`.
const peaks = (document: ReturnType<typeof loadDocument>, held: HeldBytes): Record<string, number> => {
  createBudget([document]).run(() => renderPageInterpreted(document, 0, OPTIONS, () => undefined, undefined, held));
  return Object.fromEntries(held.accounts.map(({ holder, peakBytes }) => [holder, peakBytes]));
};

describe('editedObjectsHeldBytes', () => {
  it('counts each edit, its value as an operand is counted, a stream with its data, and items several values share once', () => {
    const shared: Array<PdfDirectObject> = [{ kind: 'integer', value: 1 }];
    const changes = new Map<number, ObjectChange>([
      // 128 for the entry alone.
      [1, { generation: 0, deleted: true }],
      // 128, and 16 + 80 for the integer.
      [2, { generation: 0, value: { kind: 'integer', value: 5 } }],
      // 128, 16 + 256 + 3 × 16 for the array, 16 + 320 + 1 for /A, 16 + 256 + 16 and 16 + 80 for the shared array and its integer, and 16 for the shared array's second slot alone.
      [
        3,
        {
          generation: 0,
          value: {
            kind: 'array',
            items: [
              { kind: 'name', bytes: latin1('A') },
              { kind: 'array', items: shared },
              { kind: 'array', items: shared },
            ],
          },
        },
      ],
      // 128 and 3 bytes of data, and 16 + 512 for the dictionary, 192 + 320 + 2 × 6 for its key Length and 16 + 80 for its value.
      [
        4,
        {
          generation: 0,
          value: { kind: 'stream', dictionary: parsedDictionaryEntries([[latin1('Length'), { kind: 'integer', value: 3 }]]), data: latin1('abc') },
        },
      ],
    ]);
    const source = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }] })))?.objects.store.source;
    expect(source === undefined ? undefined : editedObjectsHeldBytes(changes, source)).toBe(128 + 224 + 1185 + 1279);
  });

  it('counts an array of a million items, wider than the arguments one call can take', () => {
    const count = 1_000_000;
    const items = Array.from({ length: count }, (): PdfDirectObject => ({ kind: 'integer', value: 1 }));
    const changes = new Map<number, ObjectChange>([[1, { generation: 0, value: { kind: 'array', items } }]]);
    const source = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }] })))?.objects.store.source;
    // 128 for the entry, 16 + 256 + n × 16 for the array and 16 + 80 for each integer.
    expect(source === undefined ? undefined : editedObjectsHeldBytes(changes, source)).toBe(128 + 16 + 256 + count * 16 + count * 96);
  });
});

describe('what a render counts of the document', () => {
  it('counts the cross-reference index, the warnings and the edited objects at the start of the call', () => {
    // The page has no Resources, which loading warns of once.
    const document = loadDocument(textPdfBytes({ pages: [{ content: '' }] }));
    document.object({ kind: 'integer', value: 7 });
    const counted = peaks(document, new HeldBytes(LARGE));
    expect([document.warnings.length, internalsOf(document)?.objects.store.index.size]).toStrictEqual([1, 5]);
    expect([counted['The cross-reference index'], counted['The document warnings'], counted['The edited objects']]).toStrictEqual([16 * 5, 1280, 224]);
  });

  it('counts the pages a random-access source keeps, and reads them again where the bound has the cache drop them', () => {
    const file = textPdfBytes({ pages: [{ content: `0 g 0 0 1 1 re f ${'% '.repeat(6000)} 1 0 0 rg 1 0 1 1 re f`, entries: '/CropBox[0 0 4 2]' }] });
    // A source of the file, read in pages of 4,096 bytes with two of them kept, that counts its reads.
    const paged = (): { readonly document: ReturnType<typeof loadDocument>; readonly reads: () => number } => {
      let reads = 0;
      const source = {
        byteLength: file.length,
        read: (offset: number, target: Uint8Array): number => {
          reads++;
          target.set(file.subarray(offset, offset + target.length));
          return target.length;
        },
      };
      return { document: loadDocument(source, { sourcePageBytes: 4096, sourceCacheBytes: 8192 }), reads: () => reads };
    };
    expect(peaks(paged().document, new HeldBytes(LARGE))['The source page cache']).toBe(8192);
    // The reads each render makes after the load, and what it draws, at the counted peak of 18,800 bytes and at 9,800, where the pages kept make room for the rest.
    const read = (maxBytes: number): readonly [number, Array<number>] => {
      const { document, reads } = paged();
      const loaded = reads();
      const page = renderPageInterpreted(
        document,
        0,
        OPTIONS,
        () => undefined,
        undefined,
        new HeldBytes({ maxBytes, reason: 'max-processed-bytes', call: 'renderPage' }),
      );
      return [reads() - loaded, [...page.rgba]];
    };
    const [atPeak, below] = [read(18_800), read(9800)];
    expect([atPeak[0], below[0], below[1]]).toStrictEqual([3, 18, atPeak[1]]);
  });

  it('counts what the index of endstream keywords keeps, and keeps only what fits under the bound, drawing the same', () => {
    // The content stream's Length of 3 does not hold, so reading the page finds its end through the index.
    const text = new TextDecoder('latin1').decode(textPdfBytes({ pages: [{ content: '0 g 0 0 1 1 re f', resources: '', entries: '/CropBox[0 0 4 2]' }] }));
    const document = (): ReturnType<typeof loadDocument> => loadDocument(latin1(text.replace('/Length 16', '/Length 3 ')));
    const kept = (maxBytes: number): readonly [number | undefined, Array<number>] => {
      const held = new HeldBytes({ maxBytes, reason: 'max-processed-bytes', call: 'renderPage' });
      const page = renderPageInterpreted(document(), 0, OPTIONS, () => undefined, undefined, held);
      return [held.accounts.find(({ holder }) => holder === 'The endstream index')?.peakBytes, [...page.rgba]];
    };
    const [all, part] = [kept(7346), kept(7345)];
    expect([all[0], part[0], part[1]]).toStrictEqual([450, 322, all[1]]);
  });

  it('counts only the warnings the load recorded, so that a warning an earlier call added changes nothing', () => {
    // The content stream's Length of 3 does not hold, which each read of it warns of.
    const text = new TextDecoder('latin1').decode(textPdfBytes({ pages: [{ content: '0 g 0 0 1 1 re f', resources: '', entries: '/CropBox[0 0 4 2]' }] }));
    const document = (): ReturnType<typeof loadDocument> => loadDocument(latin1(text.replace('/Length 16', '/Length 3 ')));
    const warm = document();
    renderPage(warm, 0, OPTIONS);
    // 946 bytes is the least this page renders at on a fresh load, its fill skipped.
    const cold = outcome(document(), 0, 946);
    expect([warm.warnings.length, outcome(warm, 0, 946)]).toStrictEqual([1, cold]);
    expect(cold).toMatchObject([expect.any(Array), [['paint-not-drawn', 'max-held-bytes']]]);
  });

  it('drops the endstream keywords an earlier call kept for another page before refusing, rendering as a fresh load does', () => {
    // The second page's content stream has a Length of 3 that does not hold, which a render of it finds the end of through the index.
    const text = new TextDecoder('latin1').decode(
      textPdfBytes({
        pages: [
          { content: '0 g 0 0 1 1 re f', resources: '', entries: '/CropBox[0 0 4 2]' },
          { content: '1 0 0 rg 0 0 1 1 re f', resources: '', entries: '/CropBox[0 0 4 2]' },
        ],
      }),
    );
    const document = (): ReturnType<typeof loadDocument> => loadDocument(latin1(text.replace('/Length 21', '/Length 3 ')));
    // A fresh load on which a render of the second page has filled the index.
    const warm = (): ReturnType<typeof loadDocument> => {
      const loaded = document();
      renderPage(loaded, 1, OPTIONS);
      return loaded;
    };
    expect(internalsOf(warm())?.objects.store.endstreams.keptBytes).toBe(452);
    // 528 bytes is the least the first page renders at on a fresh load, its fill skipped, and 1,432 the least it draws its fill at.
    const cold = [528, 1432].map(maxHeldBytes => outcome(document(), 0, maxHeldBytes));
    expect([528, 1432].map(maxHeldBytes => outcome(warm(), 0, maxHeldBytes))).toStrictEqual(cold);
    expect(cold).toMatchObject([
      [expect.any(Array), [['paint-not-drawn', 'max-held-bytes']]],
      [expect.any(Array), []],
    ]);
  });
});

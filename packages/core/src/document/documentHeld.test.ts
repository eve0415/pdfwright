import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { RenderPageOptions } from '../render/renderPage.ts';
import type { EditedObjects } from './editedObjects.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { renderPage, renderPageInterpreted } from '../render/renderPage.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { createBudget } from './budget.ts';
import { editedObjectsHeldBytes } from './documentHeld.ts';
import { internalsOf } from './documentInternals.ts';
import { objectText } from './inspectSaved.ts';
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

const editsOf = (): EditedObjects => {
  const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }] })));
  if (internals === undefined) {
    throw new TypeError('the document was not loaded by this library');
  }
  return internals.objects;
};

// Runs `run` as part of a run that fails after it.
const undone = (objects: EditedObjects, run: () => void): void => {
  const failure = new RangeError('stop');
  try {
    objects.undoneOnFailure(() => {
      run();
      throw failure;
    });
  } catch (error: unknown) {
    if (error !== failure) {
      throw error;
    }
  }
};

// A page that draws one square, whose Resources is an object of its own, after an entry is added to it through the page, which asks whether another page has it, or by an edit of the object.
const namedResource = (through: 'page' | 'object'): ReturnType<typeof loadDocument> => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 4 2]>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources 4 0 R/Contents 5 0 R>>' },
          { number: 4, body: '<<>>' },
          { number: 5, body: streamBody('', '0 g 0 0 1 1 re f') },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  if (through === 'page') {
    document.page(0).addResource('Properties', { kind: 'null' });
  } else {
    const names = parsedDictionaryEntries([[latin1('Pr1'), { kind: 'null' }]]);
    document.set(
      { kind: 'reference', objectNumber: 4, generation: 0 },
      { kind: 'dictionary', entries: parsedDictionaryEntries([[latin1('Properties'), { kind: 'dictionary', entries: names }]]) },
    );
  }
  return document;
};

describe('editedObjectsHeldBytes', () => {
  it('counts each edit, its value as an operand is counted, a stream with its data, and items several values share once', () => {
    const shared: Array<PdfDirectObject> = [{ kind: 'integer', value: 1 }];
    const objects = editsOf();
    const array = objects.add({ kind: 'null' });
    // 128 for the entry alone.
    objects.delete(objects.add({ kind: 'null' }));
    // 128, and 16 + 80 for the integer.
    objects.add({ kind: 'integer', value: 5 });
    // 128, 16 + 256 + 3 × 16 for the array, 16 + 320 + 1 for /A, 16 + 256 + 16 and 16 + 80 for the shared array and its integer, and 16 for the shared array's second slot alone.
    objects.setOwned(array, {
      kind: 'array',
      items: [
        { kind: 'name', bytes: latin1('A') },
        { kind: 'array', items: shared },
        { kind: 'array', items: shared },
      ],
    });
    // 128 and 3 bytes of data, and 16 + 512 for the dictionary, 192 + 320 + 2 × 6 for its key Length and 16 + 80 for its value.
    objects.add({ kind: 'stream', dictionary: parsedDictionaryEntries([[latin1('Length'), { kind: 'integer', value: 3 }]]), data: latin1('abc') });
    expect(editedObjectsHeldBytes(objects)).toBe(128 + 224 + 1185 + 1279);
  });

  it('counts an array of a million items, wider than the arguments one call can take', () => {
    const count = 1_000_000;
    const objects = editsOf();
    objects.add({ kind: 'array', items: Array.from({ length: count }, (): PdfDirectObject => ({ kind: 'integer', value: 1 })) });
    // 128 for the entry, 16 + 256 + n × 16 for the array and 16 + 80 for each integer.
    expect(editedObjectsHeldBytes(objects)).toBe(128 + 16 + 256 + count * 16 + count * 96);
  });

  it('walks a value once however often the figure is asked for, and again only when its object changes', () => {
    let walks = 0;
    class Items extends Array<PdfDirectObject> {
      override [Symbol.iterator](): ArrayIterator<PdfDirectObject> {
        walks++;
        return super[Symbol.iterator]();
      }
    }
    const objects = editsOf();
    const [kept, replaced] = [objects.add({ kind: 'null' }), objects.add({ kind: 'null' })];
    for (const reference of [kept, replaced]) {
      objects.setOwned(reference, { kind: 'array', items: new Items({ kind: 'null' }) });
    }
    // 128, 16 + 256 + 16 for the array and 16 + 80 for its item.
    const asked = [editedObjectsHeldBytes(objects), editedObjectsHeldBytes(objects), walks];
    objects.set(replaced, { kind: 'null' });
    expect([asked, editedObjectsHeldBytes(objects), walks]).toStrictEqual([[1024, 1024, 2], 512 + 224, 3]);
  });

  describe('properties', () => {
    // Containers that several values share, each holding those before it, so that a part can leave one value and stay in another.
    const containers: Array<PdfDirectObject> = [];
    for (let index = 0; index < 5; index++) {
      const parts: Array<PdfDirectObject> = [...containers.slice(-2), { kind: 'integer', value: index }];
      containers.push(
        index % 2 === 0
          ? { kind: 'array', items: parts }
          : { kind: 'dictionary', entries: parsedDictionaryEntries(parts.map((part, place) => [latin1(`K${String(place)}`), part] as const)) },
      );
    }
    const step = fc.record({
      edit: fc.constantFrom('set', 'set twice', 'stream', 'delete', 'add', 'fail', 'adopt', 'trailer'),
      number: fc.nat({ max: 5 }),
      value: fc.nat({ max: containers.length - 1 }),
      ask: fc.boolean(),
    });

    it('gives, asked at any time, what a document that made the same edits gives when first asked', async () => {
      await fc.assert(
        fc.property(fc.array(step, { maxLength: 20 }), steps => {
          const objects = editsOf();
          const added = Array.from({ length: 6 }, () => objects.add({ kind: 'null' }));
          for (const { edit, number, value, ask } of steps) {
            const reference = added[number];
            const container = containers[value];
            if (reference === undefined || container === undefined) {
              throw new Error('the step names an object and a container');
            }
            const inUse = objects.generationOf(reference.objectNumber) !== undefined;
            if (edit === 'adopt') {
              const fork = objects.fork();
              fork.add(container);
              objects.adopt(fork);
            } else if (edit === 'trailer') {
              objects.setTrailerEntry(latin1('Custom'), { kind: 'null' });
            } else if (edit === 'add' || !inUse) {
              objects.setOwned(objects.add({ kind: 'null' }), container);
            } else if (edit === 'delete') {
              objects.delete(reference);
            } else if (edit === 'fail') {
              undone(objects, () => {
                objects.setOwned(reference, container);
                editedObjectsHeldBytes(objects);
              });
            } else if (edit === 'stream') {
              objects.setOwned(reference, {
                kind: 'stream',
                dictionary: container.kind === 'dictionary' ? container.entries : parsedDictionaryEntries([]),
                data: new Uint8Array(number),
              });
            } else {
              objects.setOwned(reference, container);
              if (edit === 'set twice') {
                objects.setOwned(reference, { kind: 'array', items: [container, container] });
              }
            }
            if (ask) {
              editedObjectsHeldBytes(objects);
            }
          }
          expect(editedObjectsHeldBytes(objects)).toBe(editedObjectsHeldBytes(objects.fork()));
        }),
      );
    });
  });
});

// Sixty pages that each draw a square, with a Resources and an ExtGState of their own.
const sixtyPages = (): Uint8Array => {
  const pages = Array.from({ length: 60 }, (_, index) => 10 + index);
  return buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: `<</Type/Pages/Kids[${pages.map(number => `${String(number)} 0 R`).join(' ')}]/Count 60/MediaBox[0 0 9 9]>>` },
        { number: 3, body: streamBody('', '0 0 1 1 re f') },
        ...pages.map(number => ({ number, body: `<</Type/Page/Parent 2 0 R/Contents 3 0 R/Resources ${String(number + 60)} 0 R>>` })),
        ...pages.map(number => ({ number: number + 60, body: `<</ExtGState ${String(number + 120)} 0 R>>` })),
        ...pages.map(number => ({ number: number + 120, body: '<<>>' })),
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
};

const addState = (document: ReturnType<typeof loadDocument>, index: number): void => {
  document.page(index).addResource('ExtGState', { kind: 'dictionary', entries: parsedDictionaryEntries([]) });
};

describe('adding a resource to every page of a document under a bound', () => {
  const file = sixtyPages();
  const indexes = Array.from({ length: 60 }, (_, index) => index);

  it.each<[string, ReadonlyArray<number>, (document: ReturnType<typeof loadDocument>, maxHeldBytes: number | undefined) => void]>([
    [
      'inside one walk',
      [24_000, 60_000, 200_000],
      (document, maxHeldBytes): void => {
        walkPaints(
          document,
          0,
          () => {
            for (const index of indexes) {
              addState(document, index);
            }
          },
          maxHeldBytes === undefined ? {} : { maxHeldBytes },
        );
      },
    ],
    [
      'each before a walk of the page',
      [130_000, 160_000, 200_000],
      (document, maxHeldBytes): void => {
        for (const index of indexes) {
          addState(document, index);
          walkPaints(document, index, () => undefined, maxHeldBytes === undefined ? {} : { maxHeldBytes });
        }
      },
    ],
  ])('changes each page in place as without a bound, reading the pages a few times over at most, %s', (_, bounds, edit) => {
    const [unbounded, ...bounded] = [undefined, ...bounds].map(maxHeldBytes => {
      const document = loadDocument(file);
      // Reading all sixty pages again for each one takes more than 5,900,000.
      createBudget([document], { maxProcessedBytes: 2_000_000 }).run(() => {
        edit(document, maxHeldBytes);
      });
      return document.save().toBytes();
    });
    expect(bounded).toStrictEqual(bounds.map(() => unbounded));
    const reloaded = loadDocument(unbounded ?? new Uint8Array());
    expect(indexes.map(index => objectText(reloaded.get({ kind: 'reference', objectNumber: 130 + index, generation: 0 })))).toStrictEqual(
      indexes.map(() => '<</GS1<<>>>>'),
    );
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

  it('counts the table of shared resources an edit filled, and drops it before refusing', () => {
    const filled = namedResource('page');
    // 24 for the page, 48 and 8 for the one object it reaches, and 56 for the page and for the object.
    const table = 24 + 48 + 8 + 2 * 56;
    expect([internalsOf(filled)?.sharing.heldBytes, peaks(filled, new HeldBytes(LARGE))['The table of shared resources']]).toStrictEqual([table, table]);
    // The least bound at which the page renders whole when the same edit asks nothing of the table.
    const plain = namedResource('object');
    let bound = 0;
    while (outcome(plain, 0, bound)?.[1]?.length !== 0) {
      bound++;
    }
    expect([internalsOf(plain)?.sharing.heldBytes, outcome(namedResource('page'), 0, bound)]).toStrictEqual([0, outcome(plain, 0, bound)]);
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

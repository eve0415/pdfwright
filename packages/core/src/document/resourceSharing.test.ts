import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PageEntry } from './pageTree.ts';

import * as fc from 'fast-check';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { withOperation } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { ObjectStore } from './objectStore.ts';
import { ResourceSharing } from './resourceSharing.ts';

const RESOURCES = pdfName('Resources').bytes;

const partsOf = (document: LoadedDocument): { objects: EditedObjects; pages: ReadonlyArray<PageEntry> } => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('expected a loaded document');
  }
  return internals;
};

const load = (objects: ReadonlyArray<TestObject>, options?: Parameters<typeof loadDocument>[1]): LoadedDocument =>
  loadDocument(
    buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }, ...objects], trailer: '/Root 1 0 R' }]).bytes,
    options,
  );

// Pages 10 to 13, two under node 3 and two under the root node 2, with the objects 20 to 23 for their Resources, 21 of which does not parse, and 30 and 31 for categories. Number 25 is used by no object.
const objects = [
  { number: 2, body: '<</Type/Pages/Kids[3 0 R 12 0 R 13 0 R]/Count 4/MediaBox[0 0 10 10]>>' },
  { number: 3, body: '<</Type/Pages/Parent 2 0 R/Kids[10 0 R 11 0 R]/Count 2/Resources 20 0 R>>' },
  ...[10, 11].map(number => ({ number, body: '<</Type/Page/Parent 3 0 R>>' })),
  ...[12, 13].map(number => ({ number, body: `<</Type/Page/Parent 2 0 R/Resources ${String(number + 9)} 0 R>>` })),
  { number: 20, body: '<</ColorSpace 30 0 R>>' },
  { number: 21, body: '<</ColorSpace 30 0 R/A [ 1' },
  { number: 22, body: '<</ColorSpace 30 0 R/Font 31 0 R>>' },
  { number: 23, body: '<<>>' },
  { number: 30, body: '<<>>' },
  { number: 31, body: '<<>>' },
];

// The Resources of one page or page tree node read afresh: its reference and dictionary, 'damaged', or undefined for none.
const holding = (edited: EditedObjects, holder: PdfReference): { value: PdfDirectObject; object: PdfObject } | 'damaged' | undefined => {
  try {
    const dictionary = edited.resolve(holder.objectNumber, holder.generation);
    const value = dictionary.kind === 'dictionary' ? dictionary.entries.get(RESOURCES) : undefined;
    const object = edited.deref(value);
    return value === undefined || object === undefined || object.kind === 'null' ? undefined : { value, object };
  } catch {
    return 'damaged';
  }
};

// Whether a page other than `page` reaches object `number`, by reading every page.
const readAgain = (edited: EditedObjects, pages: ReadonlyArray<PageEntry>, page: PageEntry, number: number, category?: 'ColorSpace' | 'Font'): boolean =>
  pages.some(other => {
    if (other === page) {
      return false;
    }
    let found = holding(edited, other.reference);
    for (let node = other.parent; node !== undefined && found === undefined; node = node.parent) {
      found = holding(edited, node.reference);
    }
    if (found === undefined || found === 'damaged') {
      return found === 'damaged' && category !== undefined && !edited.added(number);
    }
    const named = category === undefined ? found.value : dictionaryOf(found.object)?.get(pdfName(category).bytes);
    return named?.kind === 'reference' && named.objectNumber === number;
  });

describe('which pages share a resource object', () => {
  it('counts the pages that name an object and those that inherit it, apart from the page asked about', () => {
    const { objects: edited, pages } = partsOf(load(objects.map(object => (object.number === 21 ? { number: 21, body: '<<>>' } : object))));
    const sharing = new ResourceSharing(edited, pages);
    const [first, , third, fourth] = pages;
    if (first === undefined || third === undefined || fourth === undefined) {
      throw new Error('expected four pages');
    }
    expect(
      inOperation(() => [
        sharing.resources(first, pdfReference(20, 0)),
        sharing.resources(third, pdfReference(20, 0)),
        sharing.resources(third, pdfReference(21, 0)),
        // Another generation is another reference.
        sharing.resources(third, pdfReference(20, 1)),
        sharing.category(first, 'ColorSpace', pdfReference(30, 0)),
        sharing.category(fourth, 'Font', pdfReference(31, 0)),
        sharing.category(first, 'Font', pdfReference(31, 0)),
        // The same object as another category.
        sharing.category(first, 'Shading', pdfReference(31, 0)),
      ]),
    ).toStrictEqual([true, true, false, false, true, false, true, false]);
  });

  // With no parsed-object cache every read of a page is a parse.
  it.each([10, 40])('reads each of %i pages once over a question about every page', count => {
    const numbers = Array.from({ length: count }, (_, index) => 100 + index);
    const { objects: edited, pages } = partsOf(
      load(
        [
          { number: 2, body: `<</Type/Pages/Kids[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(count)}/MediaBox[0 0 9 9]>>` },
          ...numbers.map(number => ({ number, body: `<</Type/Page/Parent 2 0 R/Resources ${String(number + 100)} 0 R>>` })),
          ...numbers.map(number => ({ number: number + 100, body: '<<>>' })),
        ],
        { parsedObjectCacheBytes: 0 },
      ),
    );
    const sharing = new ResourceSharing(edited, pages);
    const parse = vi.spyOn(ObjectStore.prototype, 'parse');
    onTestFinished(() => {
      parse.mockRestore();
    });
    const shared = inOperation(() => pages.map(page => sharing.resources(page, pdfReference(page.reference.objectNumber + 100, 0))));
    const read = parse.mock.calls.map(([number]) => number).toSorted((left, right) => left - right);
    expect([shared, read]).toStrictEqual([numbers.map(() => false), [...numbers, ...numbers.map(number => number + 100)]]);
  });

  it('reads the pages again after a question the budget ended', () => {
    const { objects: edited, pages } = partsOf(load(objects, { parsedObjectCacheBytes: 0 }));
    const sharing = new ResourceSharing(edited, pages);
    const [first, , , fourth] = pages;
    if (first === undefined || fourth === undefined) {
      throw new Error('expected four pages');
    }
    const ask = (page: PageEntry): boolean => sharing.resources(page, pdfReference(23, 0));
    for (const maxProcessedBytes of [1024, 2048, 4096]) {
      expect(() => withOperation([], { maxProcessedBytes, maxImageBytes: 0 }, () => ask(first))).toThrow(
        expect.objectContaining({ constructor: ResourceLimitError, reason: 'max-processed-bytes' }),
      );
    }
    expect([inOperation(() => ask(first)), inOperation(() => ask(fourth))]).toStrictEqual([false, false]);
  });

  it('counts what it keeps, forgets the pages where they do not fit, and answers the same', () => {
    const { objects: edited, pages } = partsOf(load(objects));
    const [first, , third] = pages;
    if (first === undefined || third === undefined) {
      throw new Error('expected four pages');
    }
    // 144 for each of four pages. Pages 10 and 11 reach 20 and its colour space through node 3, page 12 is damaged, and page 13 reaches 22, the same colour space and a font: 7 keys and 2 objects read for them, 48 each, 4 different keys at 72 and the 2 objects at 224; node 3 at 96, and the numbers 3, 20 and 21 at 40.
    const all = 4 * 144 + 9 * 48 + 4 * 72 + 2 * 224 + 96 + 3 * 40;
    const asked = (maxBytes: number): readonly [boolean, number, number, number] => {
      const sharing = new ResourceSharing(edited, pages);
      const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'test' });
      const release = sharing.holdIn(
        held.elastic('The table', () => {
          sharing.dropHeld();
        }),
      );
      const answer = inOperation(() => sharing.resources(third, pdfReference(21, 0)));
      const kept = held.usedBytes;
      // Another holder that needs the whole bound.
      held.reserve(maxBytes, 'another');
      const left = sharing.heldBytes;
      held.release(maxBytes);
      release();
      return [answer, kept, left, held.usedBytes];
    };
    expect([asked(all), asked(all - 1)]).toStrictEqual([
      [false, all, 0, 0],
      // The reading that keeps no page still keeps node 3 and the three numbers.
      [false, 96 + 3 * 40, 0, 0],
    ]);
  });

  describe('properties', () => {
    it('answers after any edits as a reading of every page does', async () => {
      const resources = fc.constantFrom<PdfDirectObject | undefined>(
        undefined,
        { kind: 'null' },
        ...[20, 21, 22, 23, 25].map(number => pdfReference(number, 0)),
        pdfDictionary(new PdfDictionaryEntries([[pdfName('ColorSpace').bytes, pdfReference(30, 0)]])),
        pdfArray([]),
      );
      const holderEdit = fc.record({ holder: fc.constantFrom(2, 3, 10, 11, 12, 13), resources });
      const categories = fc.record({
        number: fc.constantFrom(20, 21, 22, 23),
        space: fc.constantFrom(undefined, 30, 31),
        font: fc.constantFrom(undefined, 30, 31),
      });
      const step = fc.oneof(holderEdit, categories, fc.record({ deleted: fc.constantFrom(20, 21, 22, 23) }), fc.constant('add'), fc.constant('trailer'));
      const question = fc.record({
        page: fc.nat({ max: 3 }),
        number: fc.constantFrom(20, 21, 22, 23, 30, 31, 32),
        category: fc.constantFrom(undefined, 'ColorSpace', 'Font'),
      });
      // The bytes a bounded call has room for while it asks, from none to more than every page kept takes; undefined for no such call.
      const room = fc.constantFrom(undefined, 0, 400, 1000, 1500, 10_000);
      await fc.assert(
        fc.property(fc.array(fc.tuple(step, question, room), { minLength: 5, maxLength: 30 }), steps => {
          const { objects: edited, pages } = partsOf(load(objects));
          const sharing = new ResourceSharing(edited, pages);
          const answers = inOperation(() =>
            steps.map(([edit, asked, maxBytes]) => {
              if (edit === 'trailer') {
                edited.setTrailerEntry(pdfName('Note').bytes, pdfInteger(1));
              } else if (edit === 'add') {
                edited.add(pdfDictionary(new PdfDictionaryEntries([[pdfName('ColorSpace').bytes, pdfReference(30, 0)]])));
              } else if ('deleted' in edit) {
                if (edited.generationOf(edit.deleted) !== undefined) {
                  edited.delete(pdfReference(edit.deleted, 0));
                }
              } else if ('holder' in edit) {
                const holder = edited.get(pdfReference(edit.holder, 0));
                const entries = dictionaryOf(holder) ?? new PdfDictionaryEntries();
                entries.delete(RESOURCES);
                if (edit.resources !== undefined) {
                  entries.set(RESOURCES, edit.resources);
                }
                edited.set(pdfReference(edit.holder, 0), pdfDictionary(entries));
              } else if (edited.generationOf(edit.number) !== undefined) {
                const entries = new PdfDictionaryEntries();
                for (const [name, number] of [
                  ['ColorSpace', edit.space],
                  ['Font', edit.font],
                ] as const) {
                  if (number !== undefined) {
                    entries.set(pdfName(name).bytes, pdfReference(number, 0));
                  }
                }
                edited.set(pdfReference(edit.number, 0), pdfDictionary(entries));
              }
              const page = pages[asked.page];
              if (page === undefined) {
                throw new Error('expected four pages');
              }
              const reference = pdfReference(asked.number, 0);
              const held = maxBytes === undefined ? undefined : new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'test' });
              const release = held === undefined ? undefined : sharing.holdIn(held.elastic('The table', () => undefined));
              const answer = asked.category === undefined ? sharing.resources(page, reference) : sharing.category(page, asked.category, reference);
              // What the table keeps is what the call counts, which its bound admits.
              const kept = [sharing.heldBytes, held?.usedBytes ?? sharing.heldBytes] as const;
              release?.();
              return [
                [answer, kept[0]],
                [readAgain(edited, pages, page, asked.number, asked.category), kept[1]],
              ];
            }),
          );
          expect(answers.map(([answer]) => answer)).toStrictEqual(answers.map(([, again]) => again));
        }),
      );
    });
  });
});

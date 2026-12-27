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
import { chargeSourceRead, currentMeter, withOperation } from '../operation/operation.ts';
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

// Whether a page other than `page` reaches the object the reference names, by reading every page.
const readAgain = (
  edited: EditedObjects,
  pages: ReadonlyArray<PageEntry>,
  page: PageEntry,
  { objectNumber, generation }: PdfReference,
  category?: 'ColorSpace' | 'Font',
): boolean =>
  pages.some(other => {
    if (other === page) {
      return false;
    }
    let found = holding(edited, other.reference);
    for (let node = other.parent; node !== undefined && found === undefined; node = node.parent) {
      found = holding(edited, node.reference);
    }
    if (found === undefined || found === 'damaged') {
      return found === 'damaged' && category !== undefined && !edited.added(objectNumber);
    }
    const named = category === undefined ? found.value : dictionaryOf(found.object)?.get(pdfName(category).bytes);
    return named?.kind === 'reference' && named.objectNumber === objectNumber && named.generation === generation;
  });

// A Resources whose Font category is the object `number`.
const fontResources = (number: number): PdfObject => pdfDictionary(new PdfDictionaryEntries([[pdfName('Font').bytes, pdfReference(number, 0)]]));

// Has a call of `held` hold the table, with nothing to make room for it unless `claim` does.
const holdTable = (sharing: ResourceSharing, held: HeldBytes, claim: (bytes: number) => boolean = () => false): (() => void) =>
  sharing.holdIn(
    held.elastic('The table', () => {
      sharing.dropHeld();
    }),
    claim,
  );

// Pages 3 to 62, each with an object of its own as its Resources, 103 to 162, whose body is `<<>>` unless `resources` gives another entry for the page or `last` another body for the object 162.
// With no parsed-object cache every read of a page is a parse.
const sixtyPages = (change: { readonly resources?: ReadonlyMap<number, number>; readonly last?: string } = {}) => {
  const indexes = Array.from({ length: 60 }, (_, index) => index);
  const { objects: edited, pages } = partsOf(
    load(
      [
        { number: 2, body: `<</Type/Pages/Kids[${indexes.map(index => `${String(3 + index)} 0 R`).join(' ')}]/Count 60/MediaBox[0 0 9 9]>>` },
        ...indexes.map(index => ({
          number: 3 + index,
          body: `<</Type/Page/Parent 2 0 R/Resources ${String(change.resources?.get(index) ?? 103 + index)} 0 R>>`,
        })),
        ...indexes.map(index => ({ number: 103 + index, body: index === 59 ? (change.last ?? '<<>>') : '<<>>' })),
      ],
      { parsedObjectCacheBytes: 0 },
    ),
  );
  const sharing = new ResourceSharing(edited, pages);
  const pageAt = (index: number): PageEntry => {
    const page = pages[index];
    if (page === undefined) {
      throw new Error('expected a page');
    }
    return page;
  };
  // Has a bounded call hold the table, with room for the whole of it unless `maxBytes` says otherwise.
  const hold = (maxBytes = 8192): { readonly press: () => void; readonly release: () => void } => {
    const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'test' });
    const release = holdTable(sharing, held);
    return {
      // Has another holder take the whole bound for a moment.
      press: () => {
        held.reserve(maxBytes, 'another');
        held.release(maxBytes);
      },
      release,
    };
  };
  return {
    edited,
    hold,
    // Whether another page has the object `number`, the page's own unless given, as its Resources.
    ask: (index: number, number = 103 + index): boolean => sharing.resources(pageAt(index), pdfReference(number, 0)),
    askFont: (index: number, number: number): boolean => sharing.category(pageAt(index), 'Font', pdfReference(number, 0)),
    setResources: (index: number, number: number): void => {
      const page = dictionaryOf(edited.get(pdfReference(3 + index, 0))) ?? new PdfDictionaryEntries();
      page.set(RESOURCES, pdfReference(number, 0));
      edited.set(pdfReference(3 + index, 0), pdfDictionary(page));
    },
    // Runs `run`, calling `seen` once, when object `number` is first read.
    whenRead: <T>(number: number, seen: () => void, run: () => T): T => {
      let waiting = true;
      return edited.store.watch(read => {
        if (waiting && read === number) {
          waiting = false;
          seen();
        }
      }, run);
    },
  };
};

// How often each page is parsed from when it is called until the function returned is.
const countReads = (): (() => ReadonlyArray<number>) => {
  const parse = vi.spyOn(ObjectStore.prototype, 'parse');
  onTestFinished(() => {
    parse.mockRestore();
  });
  return () => Array.from({ length: 60 }, (_, index) => parse.mock.calls.filter(([number]) => number === 3 + index).length);
};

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

  it('tells an object of another generation apart, and reads again the pages that read one an edit changes', () => {
    const { objects: edited, pages } = partsOf(
      load([
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3/MediaBox[0 0 10 10]>>' },
        ...[3, 4].map(number => ({ number, body: '<</Type/Page/Parent 2 0 R/Resources 20 1 R>>' })),
        { number: 5, body: '<</Type/Page/Parent 2 0 R/Resources<</Font 21 1 R>>>>' },
        { number: 20, generation: 1, body: '<</Font 21 1 R>>' },
        { number: 21, generation: 1, body: '<<>>' },
      ]),
    );
    const sharing = new ResourceSharing(edited, pages);
    const [first, second, third] = pages;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error('expected three pages');
    }
    const ask = (): ReadonlyArray<boolean> => [
      sharing.resources(first, pdfReference(20, 1)),
      sharing.resources(first, pdfReference(20, 0)),
      sharing.category(third, 'Font', pdfReference(21, 1)),
      sharing.category(third, 'Font', pdfReference(21, 0)),
    ];
    const answers = inOperation(() => {
      const before = ask();
      edited.set(second.reference, pdfDictionary(new PdfDictionaryEntries([[RESOURCES, pdfDictionary()]])));
      const between = ask();
      edited.set(pdfReference(20, 1), pdfDictionary());
      return [before, between, ask()];
    });
    expect(answers).toStrictEqual([
      [true, false, true, false],
      [false, false, true, false],
      [false, false, false, false],
    ]);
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

  // 2,048 for the table, and 200 and 4 for each of the four pages for the objects pages reach as their Resources, that a damaged one is read through, that are damage, as ColorSpace and as Font.
  // Then 56 for each run of 32 object numbers with one that only one page reaches, as Resources, the object read, damage and a font, or with one that a page tree node names or that does not parse, and for the two objects that several pages reach, and 160 for node 3.
  const WHOLE = 2048 + 5 * (200 + 4 * 4) + (4 + 1 + 1 + 2) * 56 + 160;

  it('keeps every page or, one byte short of the room for them, none, and answers the same', () => {
    const { objects: edited, pages } = partsOf(load(objects));
    const [, , third] = pages;
    if (third === undefined) {
      throw new Error('expected four pages');
    }
    const asked = (maxBytes: number): readonly [boolean, number, number, number] => {
      const sharing = new ResourceSharing(edited, pages);
      const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'test' });
      const release = holdTable(sharing, held);
      const answer = inOperation(() => sharing.resources(third, pdfReference(21, 0)));
      const kept = held.usedBytes;
      // Another holder that needs the whole bound.
      held.reserve(maxBytes, 'another');
      const left = sharing.heldBytes;
      held.release(maxBytes);
      release();
      return [answer, kept, left, held.usedBytes];
    };
    expect([asked(WHOLE), asked(WHOLE - 1)]).toStrictEqual([
      [false, WHOLE, 0, 0],
      [false, 0, 0, 0],
    ]);
  });

  it('has other holders make room until the calls that hold it have spent what reading the pages did, and gives way from then on', () => {
    const { objects: edited, pages } = partsOf(load(objects));
    const [, , third] = pages;
    if (third === undefined) {
      throw new Error('expected four pages');
    }
    const sharing = new ResourceSharing(edited, pages);
    // A second question also keeps the places of the four pages by their object numbers.
    const places = 200 + 4 * 4;
    const maxBytes = WHOLE + places;
    const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'test' });
    const cache = held.account('A cache');
    // Runs `run` in a call that holds the table once a cache has taken the whole bound, and gives what the table and the cache then keep.
    const inCall = (run: () => void): readonly [number, number] => {
      cache.reserve(maxBytes - cache.rawBytes);
      const release = holdTable(sharing, held, bytes => {
        cache.release(bytes);
        return true;
      });
      run();
      const kept = [sharing.heldBytes, cache.rawBytes] as const;
      release();
      return kept;
    };
    const ask = (): void => {
      sharing.resources(third, pdfReference(21, 0));
    };
    const kept = inOperation(() => {
      const meter = currentMeter();
      const before = meter.used;
      const first = inCall(ask);
      const cost = meter.used - before;
      return [
        first,
        inCall(() => {
          meter.charge(cost - 1);
          // A question begins the count again.
          ask();
          meter.charge(cost - 2);
        }),
        inCall(() => {
          meter.charge(1);
        }),
        inCall(() => {
          chargeSourceRead(1);
        }),
        inCall(() => undefined),
      ];
    });
    expect(kept).toStrictEqual([
      [WHOLE, places],
      [maxBytes, 0],
      [maxBytes, 0],
      [maxBytes, 0],
      [0, maxBytes],
    ]);
  });

  it('remembers the page tree nodes read last, at most 64', () => {
    const numbers = Array.from({ length: 70 }, (_, index) => 100 + index);
    const { objects: edited, pages } = partsOf(
      load([
        { number: 2, body: `<</Type/Pages/Kids[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]/Count 70/MediaBox[0 0 9 9]>>` },
        ...numbers.map(number => ({ number, body: `<</Type/Pages/Parent 2 0 R/Kids[${String(number + 100)} 0 R]/Count 1/Resources<<>>>>` })),
        ...numbers.map(number => ({ number: number + 100, body: `<</Type/Page/Parent ${String(number)} 0 R>>` })),
      ]),
    );
    const sharing = new ResourceSharing(edited, pages);
    const [first] = pages;
    if (first === undefined) {
      throw new Error('expected a page');
    }
    const answer = inOperation(() => sharing.resources(first, pdfReference(1, 0)));
    // 2,048 for the table, 160 for each of the 6 nodes after the first 64, and 56 for each of the three runs of 32 object numbers that hold those of all 70.
    expect([answer, sharing.heldBytes]).toStrictEqual([false, 2048 + 6 * 160 + 3 * 56]);
  });

  describe('of sixty pages', () => {
    it.each([
      ['in order', (place: number) => place],
      ['from the last back', (place: number) => 59 - place],
      ['in booklet order', (place: number) => (place % 2 === 0 ? place / 2 : 59 - (place - 1) / 2)],
      ['cut into four stacks', (place: number) => 15 * (place % 4) + Math.floor(place / 4)],
    ])('reads every page once, and again after its edit, about pages asked %s', (_, order) => {
      const { edited, hold, ask, setResources } = sixtyPages();
      const made = Array.from({ length: 60 }, () => edited.add(pdfDictionary()).objectNumber);
      const reads = countReads();
      const { release } = hold();
      const shared = inOperation(() =>
        Array.from({ length: 60 }, (__, place) => {
          const index = order(place);
          const answer = ask(index);
          // The edit that follows: of the object, or giving the page one made before the first question or now.
          if (index % 3 === 0) {
            edited.set(pdfReference(103 + index, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('Note').bytes, pdfInteger(index)]])));
          } else {
            setResources(index, index % 3 === 1 ? (made[index] ?? 0) : edited.add(pdfDictionary()).objectNumber);
          }
          return answer;
        }).concat(ask(order(0), 102)),
      );
      release();
      expect([shared, reads()]).toStrictEqual([shared.map(() => false), Array.from({ length: 60 }, () => 2)]);
    });

    it('reads every page for each question while they do not fit', () => {
      const { hold, ask } = sixtyPages({ resources: new Map([[59, 105]]) });
      const reads = countReads();
      const { release } = hold(2047);
      const answers = inOperation(() => [ask(0), ask(1), ask(2)]);
      release();
      expect([answers, reads()]).toStrictEqual([[false, false, true], Array.from({ length: 60 }, () => 3)]);
    });

    it('reads again only the pages that read an object edited, wherever they are', () => {
      // Pages 20 and 40 have the object 123, and page 2 the object 105.
      const { edited, ask, askFont } = sixtyPages({ resources: new Map([[40, 123]]) });
      const answers = inOperation(() => {
        const before = [ask(0), askFont(0, 150), askFont(0, 151)];
        edited.set(pdfReference(123, 0), fontResources(150));
        edited.set(pdfReference(105, 0), fontResources(151));
        const reads = countReads();
        return [before, [askFont(0, 150), askFont(20, 150), askFont(0, 151), askFont(2, 151)], reads()];
      });
      expect(answers).toStrictEqual([
        [false, false, false],
        [true, true, true, false],
        Array.from({ length: 60 }, (_, index) => ([2, 20, 40].includes(index) ? 1 : 0)),
      ]);
    });

    it('looks at every page kept for an edit of what neither the page asked about nor the one before it reads', () => {
      const processed = [15, 16, 40].map(index => {
        const { edited, ask } = sixtyPages();
        return inOperation(() => {
          const { used } = currentMeter();
          ask(15);
          edited.set(pdfReference(103 + index, 0), pdfDictionary());
          ask(16);
          return currentMeter().used - used;
        });
      });
      const [last, asked, other] = processed;
      expect([last === asked, (other ?? 0) - (asked ?? 0)]).toStrictEqual([true, 60]);
    });

    it('finds the page whose object an edit gives another', () => {
      const { hold, ask, setResources } = sixtyPages();
      const { release } = hold();
      const answers = inOperation(() => {
        const before = ask(0);
        setResources(0, 162);
        return [before, ask(0, 162)];
      });
      release();
      expect(answers).toStrictEqual([false, true]);
    });

    it('reads every page again once another holder had it dropped while it read an edited one again', () => {
      const { hold, ask, setResources, whenRead } = sixtyPages({
        resources: new Map([
          [10, 104],
          [15, 103],
        ]),
      });
      const { press, release } = hold();
      const answers = inOperation(() => {
        const before = [ask(0), ask(5)];
        setResources(15, 118);
        const after = whenRead(18, press, () => ask(0));
        return [...before, after, ask(1)];
      });
      release();
      expect(answers).toStrictEqual([true, false, false, true]);
    });

    it('answers as before once it was dropped while it read the pages for the first time', () => {
      const { hold, ask, askFont, whenRead } = sixtyPages({ last: '<</A [ 1' });
      const { press, release } = hold();
      const answers = inOperation(() => {
        const answer = whenRead(43, press, () => ask(0));
        release();
        // No page but the last is damaged, which may name any object of the file.
        return [answer, askFont(59, 103), askFont(59, 103), askFont(0, 103)];
      });
      expect(answers).toStrictEqual([false, false, false, true]);
    });

    it('leaves the pages kept as they are for a question asked while another reads one again', () => {
      const { edited, hold, ask, whenRead } = sixtyPages({ resources: new Map([[59, 143]]) });
      const { release } = hold();
      const nested: Array<boolean> = [];
      const answers = inOperation(() => {
        const before = ask(0);
        edited.set(pdfReference(106, 0), pdfDictionary(new PdfDictionaryEntries()));
        const outer = whenRead(
          6,
          () => {
            nested.push(ask(40));
          },
          () => ask(3),
        );
        return [before, outer, ask(3), ask(43), ask(40)];
      });
      release();
      expect([nested, answers]).toStrictEqual([[true], [false, false, false, false, true]]);
    });
  });

  describe('properties', () => {
    // The document above with two pages more under node 2, one with Resources of its own and one with those of page 13.
    const wide = [
      { number: 2, body: '<</Type/Pages/Kids[3 0 R 12 0 R 13 0 R 14 0 R 15 0 R]/Count 6/MediaBox[0 0 10 10]>>' },
      ...objects.slice(1),
      { number: 14, body: '<</Type/Page/Parent 2 0 R/Resources 24 0 R>>' },
      { number: 15, body: '<</Type/Page/Parent 2 0 R/Resources 22 0 R>>' },
      { number: 24, body: '<</ColorSpace 31 0 R>>' },
    ];

    it('answers after any edits as a reading of every page does', async () => {
      const resources = fc.constantFrom<PdfDirectObject | undefined>(
        undefined,
        { kind: 'null' },
        ...[20, 21, 22, 23, 24, 25].map(number => pdfReference(number, 0)),
        ...[0, 1].map(generation => pdfDictionary(new PdfDictionaryEntries([[pdfName('ColorSpace').bytes, pdfReference(30, generation)]]))),
        pdfArray([]),
      );
      const holderEdit = fc.record({ holder: fc.constantFrom(2, 3, 10, 11, 12, 13, 14, 15), resources });
      const categories = fc.record({
        number: fc.constantFrom(20, 21, 22, 23, 24),
        space: fc.constantFrom(undefined, 30, 31),
        font: fc.constantFrom(undefined, 30, 31),
      });
      const step = fc.oneof(holderEdit, categories, fc.record({ deleted: fc.constantFrom(20, 21, 22, 23, 24) }), fc.constant('add'), fc.constant('trailer'));
      const question = fc.record({
        page: fc.nat({ max: 5 }),
        number: fc.constantFrom(20, 21, 22, 23, 24, 30, 31, 32),
        generation: fc.constantFrom(0, 0, 1),
        category: fc.constantFrom(undefined, 'ColorSpace', 'Font'),
      });
      // The bytes a bounded call has room for while it asks, from none to more than every page takes, those of them that a cache takes, which gives them up for the table, and those that another holder takes for a moment as each object is read; undefined for no such call.
      const room = fc.option(
        fc.record({
          maxBytes: fc.constantFrom(0, 2000, 3000, 4000, 5000, 100_000),
          cached: fc.constantFrom(0, 2000, 100_000),
          pressing: fc.constantFrom(0, 0, 1000, 5000),
        }),
        { nil: undefined },
      );
      await fc.assert(
        fc.property(fc.array(fc.tuple(step, question, room), { minLength: 5, maxLength: 60 }), steps => {
          const { objects: edited, pages } = partsOf(load(wide));
          const sharing = new ResourceSharing(edited, pages);
          const answers = inOperation(() =>
            steps.map(([edit, asked, bound]) => {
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
                throw new Error('expected six pages');
              }
              const reference = pdfReference(asked.number, asked.generation);
              const held = bound === undefined ? undefined : new HeldBytes({ maxBytes: bound.maxBytes, reason: 'max-held-bytes', call: 'test' });
              const cache = held?.elastic('A cache', bytes => {
                cache?.release(Math.min(bytes, cache.rawBytes));
              });
              cache?.reserve(Math.min(bound?.cached ?? 0, bound?.maxBytes ?? 0));
              const release =
                held === undefined || cache === undefined
                  ? undefined
                  : holdTable(sharing, held, bytes => {
                      const fits = bytes <= cache.rawBytes;
                      cache.release(fits ? bytes : 0);
                      return fits;
                    });
              const pressing = Math.min(bound?.pressing ?? 0, bound?.maxBytes ?? 0);
              const answer = edited.store.watch(
                () => {
                  held?.reserve(pressing, 'another');
                  held?.release(pressing);
                },
                () => (asked.category === undefined ? sharing.resources(page, reference) : sharing.category(page, asked.category, reference)),
              );
              // What the table keeps is what the call counts beside the cache, which its bound admits.
              const kept = [sharing.heldBytes, held === undefined || cache === undefined ? sharing.heldBytes : held.usedBytes - cache.countedBytes] as const;
              release?.();
              return [
                [answer, kept[0]],
                [readAgain(edited, pages, page, reference, asked.category), kept[1]],
              ];
            }),
          );
          expect(answers.map(([answer]) => answer)).toStrictEqual(answers.map(([, again]) => again));
        }),
      );
    });
  });
});

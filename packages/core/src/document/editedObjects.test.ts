import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { TestPdf } from '../testing/pdfBuilder.ts';
import type { SaveHook } from './editedObjects.ts';
import type { LoadedDocument, LoadOptions } from './loadDocument.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { WorkBudget } from '../error/workBudget.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { EndstreamIndex } from '../parse/endstreamIndex.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { ObjectIndex } from '../xref/objectIndex.ts';

import { internalsOf } from './documentInternals.ts';
import { EditedObjects } from './editedObjects.ts';
import { loadDocument } from './loadDocument.ts';
import { ObjectStore } from './objectStore.ts';
import { keys } from './testing/inspectSaved.ts';

const source = (): TestPdf =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
        { number: 5, generation: 2, body: '(five)' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]);

const load = (options: LoadOptions = {}): LoadedDocument => loadDocument(source().bytes, options);

const dataOf = (value: PdfObject): Uint8Array => (value.kind === 'stream' ? contiguousStreamBytes(value.data) : new Uint8Array());

const entriesOf = (value: PdfObject): PdfDictionaryEntries => {
  if (value.kind !== 'dictionary') {
    throw new TypeError(`expected a dictionary, not a ${value.kind}`);
  }
  return value.entries;
};

const itemsOf = (value: PdfObject | undefined): Array<PdfDirectObject> => {
  if (value?.kind !== 'array') {
    throw new TypeError(`expected an array, not ${value === undefined ? 'nothing' : `a ${value.kind}`}`);
  }
  return value.items;
};

const editsOf = (document: LoadedDocument): EditedObjects => {
  const objects = internalsOf(document)?.objects;
  if (objects === undefined) {
    throw new TypeError('the document was not loaded by this library');
  }
  return objects;
};

const withObjectStream = (): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }],
        objectStreams: [{ number: 5, members: [{ number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' }] }],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

const name = (text: string): Uint8Array => pdfName(text).bytes;

const ref = (number: number, generation = 0): PdfReference => pdfReference(number, generation);

describe('object changes', () => {
  it('shares the actual name arrays held by edits until their last edited object is replaced or deleted', () => {
    const objects = editsOf(load());
    const added = objects.add(pdfName('Added'));
    const stored = objects.resolve(added.objectNumber, added.generation);
    if (stored.kind !== 'name') {
      throw new Error('the added object is not a name');
    }
    const known = (edits: EditedObjects): Array<boolean> => [edits.sharesName(stored.bytes), edits.sharesName(name('Added'))];
    const initial = known(objects);
    const fork = objects.fork();
    const inherited = known(fork);
    objects.adopt(fork);
    const holder = ref(5, 2);
    fork.setOwned(holder, { kind: 'stream', dictionary: new PdfDictionaryEntries([[name('Names'), pdfArray([stored, stored])]]), data: new Uint8Array() });
    fork.delete(added);
    const forked = known(fork);
    const original = known(objects);
    objects.adopt(fork);
    const adopted = known(objects);
    objects.set(holder, pdfName('Replacement'));
    expect([initial, inherited, forked, original, adopted, known(objects), known(fork)]).toStrictEqual([
      [true, false],
      [true, false],
      [true, false],
      [true, false],
      [true, false],
      [false, false],
      [true, false],
    ]);
    fork.delete(holder);
    expect(known(fork)).toStrictEqual([false, false]);
  });

  it('walks each container an edited object holds once, at the first question after the edit, and walks no replaced or deleted value', () => {
    let arrayWalks = 0;
    let dictionaryWalks = 0;
    class Items extends Array<PdfDirectObject> {
      override [Symbol.iterator](): ArrayIterator<PdfDirectObject> {
        arrayWalks++;
        return super[Symbol.iterator]();
      }
    }
    class Entries extends PdfDictionaryEntries {
      override entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
        dictionaryWalks++;
        return super.entries();
      }
    }
    const leaf = pdfName('Leaf');
    const items = new Items(leaf);
    const entries = new Entries([[name('Leaf'), leaf]]);
    const value = pdfArray([
      { kind: 'array', items },
      { kind: 'dictionary', entries },
      { kind: 'array', items },
      { kind: 'dictionary', entries },
    ]);
    const objects = editsOf(load());
    const holder = ref(5, 2);
    objects.setOwned(holder, value);
    const stored = [arrayWalks, dictionaryWalks, objects.sharesName(leaf.bytes)];
    const fork = objects.fork();
    const snapshot = [arrayWalks, dictionaryWalks];
    const discarded = objects.fork();
    discarded.delete(holder);
    const afterDiscard = [discarded.sharesName(leaf.bytes), arrayWalks, dictionaryWalks];
    objects.delete(holder);
    const released = [arrayWalks, dictionaryWalks, objects.sharesName(leaf.bytes)];
    const forkShares = fork.sharesName(leaf.bytes);
    expect([stored, snapshot, afterDiscard, released, [forkShares, fork.sharesName(leaf.bytes), arrayWalks, dictionaryWalks]]).toStrictEqual([
      [0, 0, true],
      [1, 1],
      [false, 1, 1],
      [1, 1, false],
      [true, true, 2, 2],
    ]);
  });

  it('walks nothing while edits are made and, at the next question, only the values stored then', () => {
    let walks = 0;
    class Items extends Array<PdfDirectObject> {
      override [Symbol.iterator](): ArrayIterator<PdfDirectObject> {
        walks++;
        return super[Symbol.iterator]();
      }
    }
    const objects = editsOf(load());
    const holders = [ref(5, 2), objects.add(pdfInteger(0))];
    const leaves = Array.from({ length: 1000 }, (_, index) => pdfName(`Leaf${String(index)}`));
    const first = objects.sharesName(leaves[0]?.bytes ?? new Uint8Array());
    for (const leaf of leaves) {
      for (const holder of holders) {
        objects.setOwned(holder, { kind: 'array', items: new Items(leaf) });
      }
    }
    const beforeQuestion = walks;
    const last = leaves.at(-1)?.bytes ?? new Uint8Array();
    const answers = [objects.sharesName(leaves[0]?.bytes ?? new Uint8Array()), objects.sharesName(last)];
    const afterQuestion = walks;
    objects.setOwned(holders[0] ?? ref(5, 2), { kind: 'array', items: new Items(leaves[0] ?? pdfName('Leaf0')) });
    const afterEdit = walks;
    const again = [objects.sharesName(leaves[0]?.bytes ?? new Uint8Array()), objects.sharesName(last)];
    expect([first, beforeQuestion, answers, afterQuestion, afterEdit, again, walks]).toStrictEqual([false, 0, [false, true], 2, 2, [true, true], 3]);
  });

  it('recognises assigned object numbers at both ends of the added range, including deleted additions', () => {
    const objects = editsOf(load());
    const before = [5, 6, 7].map(number => objects.added(number));
    const first = objects.add(pdfInteger(17));
    const second = objects.add(pdfInteger(29));
    objects.delete(first);
    expect([before, first, second, [5, 6, 7, 8].map(number => objects.added(number))]).toStrictEqual([
      [false, false, false],
      ref(6),
      ref(7),
      [false, true, true, false],
    ]);
  });

  it('notifies the store watcher when reading replaced, added and deleted objects', () => {
    const objects = editsOf(load());
    objects.set(ref(5, 2), pdfInteger(17));
    const added = objects.add(pdfInteger(29));
    const seen: Array<number> = [];
    const values = objects.store.watch(
      number => seen.push(number),
      () => {
        const replaced = objects.get(ref(5, 2));
        const created = objects.get(added);
        objects.delete(ref(5, 2));
        return [replaced, created, objects.get(ref(5, 2))];
      },
    );
    expect([seen, values]).toStrictEqual([
      [5, 6, 5],
      [pdfInteger(17), pdfInteger(29), { kind: 'null' }],
    ]);
  });

  it('judges a replaced object by its source spelling, while a new object has no source spelling', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 3, body: '(a\rb)' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const objects = editsOf(document);
    objects.set(ref(3), pdfInteger(17));
    const added = objects.add(pdfInteger(29));
    expect(inOperation(() => [objects.spelling(3), objects.spelling(added.objectNumber), objects.spelling(added.objectNumber + 1)])).toStrictEqual([
      { regular: true, carriageReturn: true },
      { regular: true, carriageReturn: false },
      { regular: false, carriageReturn: true },
    ]);
  });

  it('charges the nonempty chunks of a generated stream as one descriptor', () => {
    const document = load();
    const dictionary = new PdfDictionaryEntries();
    const spans = [Uint8Array.of(2, 3), Uint8Array.of(5), Uint8Array.of(7, 11, 13)];
    const reference = inOperation(() =>
      editsOf(document).addProduced(dictionary, function* () {
        yield spans[0] ?? new Uint8Array();
        yield new Uint8Array();
        yield* spans.slice(1);
      }),
    );
    const read = (maxProcessedBytes: number) =>
      withOperation([document], { maxProcessedBytes, maxImageBytes: 0 }, () => ({
        value: document.get(reference),
        charge: currentMeter().used,
      }));
    const cost = 128 + 256 * 3;
    expect(read(cost)).toStrictEqual({ value: { kind: 'stream', dictionary, data: { byteLength: 6, spans } }, charge: cost });
    const over = () => read(cost - 1);
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('keeps a replaced object apart from the caller value, and shows it to page views and to every read as a separate copy', () => {
    const document = load();
    const reference = pdfReference(3, 0);
    const box = pdfArray([0, 0, 20, 30].map(value => pdfInteger(value)));
    const page = pdfDictionary(
      new PdfDictionaryEntries([
        [pdfName('Type').bytes, pdfName('Page')],
        [pdfName('MediaBox').bytes, box],
      ]),
    );
    document.set(reference, page);
    box.items[2] = pdfInteger(99);
    page.entries.delete(pdfName('MediaBox').bytes);
    const read = entriesOf(document.get(reference));
    itemsOf(read.get(pdfName('MediaBox').bytes))[3] = pdfInteger(99);
    read.delete(pdfName('MediaBox').bytes);
    expect([document.page(0).boxes().MediaBox.rect, keys(document.get(reference))]).toStrictEqual([
      [0, 0, 20, 30],
      ['Type', 'MediaBox'],
    ]);
  });

  it('reports the warnings of a source object once however often it is read', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 3, body: '<</A 1/A 2>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    document.get(pdfReference(3, 0));
    document.get(pdfReference(3, 0));
    expect(document.warnings.map(warning => warning.code)).toStrictEqual(['duplicate-key']);
  });

  it('refuses to delete or replace an object stream that holds objects', () => {
    const packed = loadDocument(
      buildPdf([
        {
          xref: 'stream',
          objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }],
          objectStreams: [{ number: 5, members: [{ number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' }] }],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(() => {
      packed.delete(pdfReference(5, 0));
    }).toThrow(InvalidArgumentError);
    expect(() => {
      packed.set(pdfReference(5, 0), pdfInteger(1));
    }).toThrow(InvalidArgumentError);
  });

  it('numbers new objects above the listed objects, not above a larger trailer Size', () => {
    const sized = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ],
          trailer: '/Root 1 0 R/Size 1000000',
        },
      ]).bytes,
    );
    expect(sized.object(pdfInteger(1))).toStrictEqual(pdfReference(3, 0));
  });

  it('hands out copies of the structure and of stream data', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 3, body: '<</Length 3>>\nstream\nabc\nendstream' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    document.structure.trailer.set(pdfName('Root').bytes, pdfInteger(42));
    dataOf(document.get(pdfReference(3, 0))).fill(0x78);
    expect([document.structure.trailer.get(pdfName('Root').bytes), document.get(pdfReference(3, 0))]).toMatchObject([
      pdfReference(1, 0),
      { data: new TextEncoder().encode('abc') },
    ]);
  });

  it('deletes objects and numbers new objects above every number in use', () => {
    const document = load();
    document.delete(pdfReference(5, 2));
    expect(document.get(pdfReference(5, 2))).toStrictEqual({ kind: 'null' });
    expect([document.object(pdfInteger(1)), document.object(pdfInteger(2))]).toStrictEqual([pdfReference(6, 0), pdfReference(7, 0)]);
    expect(document.get(pdfReference(7, 0))).toStrictEqual(pdfInteger(2));
  });

  it('refuses to change objects that are not in use or under another generation', () => {
    const document = load();
    expect(() => {
      document.set(pdfReference(4, 0), pdfInteger(1));
    }).toThrow(InvalidArgumentError);
    expect(() => {
      document.set(pdfReference(5, 0), pdfInteger(1));
    }).toThrow(InvalidArgumentError);
    document.delete(pdfReference(5, 2));
    expect(() => {
      document.delete(pdfReference(5, 2));
    }).toThrow(InvalidArgumentError);
  });

  it('reads a set object at another generation under the generation policy, as an unedited one, and an added one as null', () => {
    const offset = source().offsets.get(5);
    const document = load();
    const objects = editsOf(document);
    // Object 5 has generation 2, unedited first.
    expect(() => objects.resolve(5, 0)).toThrow(expect.objectContaining({ constructor: GenerationMismatchError, offset }));
    objects.set(ref(5, 2), pdfInteger(7));
    const added = objects.add(pdfInteger(9));
    expect(() => objects.resolve(5, 0)).toThrow(expect.objectContaining({ constructor: GenerationMismatchError, offset }));
    expect([objects.resolve(5, 2), objects.resolve(added.objectNumber, 0), objects.resolve(added.objectNumber, 1), document.warnings]).toStrictEqual([
      pdfInteger(7),
      pdfInteger(9),
      { kind: 'null' },
      [],
    ]);
    const tolerantDocument = load({ generationMismatch: 'null' });
    const tolerant = editsOf(tolerantDocument);
    tolerant.set(ref(5, 2), pdfInteger(7));
    const tolerantAdded = tolerant.add(pdfInteger(9));
    expect([
      tolerant.resolve(5, 0),
      tolerant.resolve(tolerantAdded.objectNumber, 1),
      tolerantDocument.warnings.map(warning => [warning.code, warning.objectNumber]),
    ]).toStrictEqual([{ kind: 'null' }, { kind: 'null' }, [['generation-mismatch', 5]]]);
  });

  // The catalog's Extra entry names generation 1 of object 6, which nothing below reads; the page's content stream, its font and object 6 are changed and an object is added.
  it('loads, inspects and saves a document with edited objects as under the lenient policy, while nothing reads one at another generation', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Extra 6 1 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', 'BT /F1 12 Tf (Hi) Tj ET 0.5 g 0 0 10 10 re f') },
          { number: 5, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
          { number: 6, body: '(extra)' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const courier = pdfDictionary(
      new PdfDictionaryEntries([
        [name('Type'), pdfName('Font')],
        [name('Subtype'), pdfName('Type1')],
        [name('BaseFont'), pdfName('Courier')],
      ]),
    );
    const run = (generationMismatch: 'error' | 'null') => {
      const document = loadDocument(pdf.bytes, { generationMismatch });
      document.replaceStreamData(ref(4), latin1Bytes('1 0 0 rg BT /F1 12 Tf (Hello) Tj ET 0 0 20 20 re f'), { filter: 'FlateDecode' });
      document.set(ref(5), courier);
      document.set(ref(6), pdfInteger(6));
      const added = document.object(pdfInteger(7));
      const paints: Array<unknown> = [];
      const walk = walkPaints(document, 0, paint => {
        paints.push(paint);
      });
      const text = extractText(document, 0);
      const fonts = listFonts(document);
      const saved = [document.save({ mode: 'full' }).toBytes(), document.save({ mode: 'incremental' }).toBytes()].map(bytes => {
        const reloaded = loadDocument(bytes);
        return [reloaded.get(ref(5)), reloaded.get(ref(6)), reloaded.get(added)];
      });
      return {
        inspected: [walk, paints, text, listColorants(document), fonts, document.get(added)],
        text: text.glyphs.map(glyph => glyph.text).join(''),
        fontNames: fonts.fonts.map(font => (font.name === undefined ? undefined : latin1Text(font.name))),
        saved,
        warnings: document.warnings.map(warning => warning.code),
      };
    };
    const strict = run('error');
    expect(strict).toStrictEqual(run('null'));
    expect(strict.warnings).not.toContain('generation-mismatch');
    // The inspections and both saves see the edits.
    expect([strict.text, strict.fontNames, strict.saved]).toStrictEqual([
      'Hello',
      ['Courier'],
      [
        [courier, pdfInteger(6), pdfInteger(7)],
        [courier, pdfInteger(6), pdfInteger(7)],
      ],
    ]);
  });

  it('reads a deleted object as null at its own generation and any other under the default policy', () => {
    const document = load();
    const objects = editsOf(document);
    objects.delete(ref(5, 2));
    expect([objects.resolve(5, 2), objects.resolve(5, 0), objects.resolve(5, 3), document.warnings]).toStrictEqual([
      { kind: 'null' },
      { kind: 'null' },
      { kind: 'null' },
      [],
    ]);
  });

  it('reports the generation of file objects, compressed members and deleted objects', () => {
    const plain = editsOf(load());
    const compressed = editsOf(withObjectStream());
    const before = [plain.generationOf(5), plain.generationOf(4), compressed.generationOf(2), compressed.generationOf(5)];
    compressed.delete(ref(2));
    expect([...before, compressed.generationOf(2)]).toStrictEqual([2, undefined, 0, 0, undefined]);
  });

  it('numbers the first new object 1 when the source lists no objects', () => {
    const empty = new ByteSource(new Uint8Array());
    const context = {
      endstreams: new EndstreamIndex(empty),
      warn: (): void => undefined,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map<string, Uint8Array>(),
      maxNesting: 256,
      maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
      maxDecodedBytes: 1024,
      maxObjectStreamMembers: 1000,
      generationMismatch: 'error',
      parsedObjectCacheBytes: 1024,
      maxPinnedObjectStreamBytes: 1024,
    } as const;
    const objects = new EditedObjects(new ObjectStore(empty, ObjectIndex.fromSections([]), context));
    expect([objects.add(pdfInteger(1)), objects.size]).toStrictEqual([ref(1), 2]);
  });
});

const nested = (depth: number): PdfDirectObject => {
  let value: PdfDirectObject = pdfInteger(7);
  for (let level = 0; level < depth; level++) {
    value = pdfArray([value]);
  }
  return value;
};

// The levels of arrays around a value, counted without recursion.
const levelsOf = (value: PdfObject | undefined): number => {
  let levels = 0;
  for (let item = value; item?.kind === 'array'; item = item.items[0]) {
    levels++;
  }
  return levels;
};

describe('nesting of values an edit gives', () => {
  it('keeps values from add, set and setTrailerEntry nested deeper than a call stack holds', () => {
    const document = load();
    const objects = editsOf(document);
    const value = nested(100_000);
    const added = objects.add(value);
    objects.set(ref(5, 2), value);
    objects.setTrailerEntry(name('Custom'), value);
    expect([levelsOf(document.get(added)), levelsOf(document.get(ref(5, 2))), levelsOf(objects.trailerChanges[0]?.value)]).toStrictEqual([
      100_000, 100_000, 100_000,
    ]);
  });

  it('reads back a parsed object nested deeper than 256 levels under a larger maxNesting', () => {
    const body = `${'['.repeat(300)}7${']'.repeat(300)}`;
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 3, body },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
      { maxNesting: 300 },
    );
    const value = document.get(ref(3));
    expect(value).toStrictEqual(nested(300));
    expect(() => {
      document.set(ref(3), value);
    }).not.toThrow();
  });
});

const hole = (): PdfDirectObject => {
  const items = [pdfInteger(1)];
  items[2] = pdfInteger(3);
  return pdfArray([pdfArray(items)]);
};

const undefinedItem = (): PdfDirectObject => {
  const items = [pdfInteger(1), pdfInteger(2), pdfInteger(3)];
  Reflect.set(items, 1, undefined);
  return pdfArray([pdfArray(items)]);
};

describe('arrays an edit gives with missing items', () => {
  const edits: ReadonlyArray<readonly [string, (objects: EditedObjects, value: PdfDirectObject) => void]> = [
    [
      'add',
      (objects, value) => {
        objects.add(value);
      },
    ],
    [
      'set',
      (objects, value) => {
        objects.set(ref(5, 2), value);
      },
    ],
    [
      'setTrailerEntry',
      (objects, value) => {
        objects.setTrailerEntry(name('Custom'), value);
      },
    ],
  ];

  it.each(edits)('%s refuses an array with a hole or an undefined item and keeps the document as it was', (_, edit) => {
    const document = load();
    const before = document.save().toBytes();
    for (const value of [hole(), undefinedItem()]) {
      const run = (): void => {
        edit(editsOf(document), value);
      };
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'sparse-array' }));
    }
    expect(document.save().toBytes()).toStrictEqual(before);
  });
});

describe('trailer changes', () => {
  it.each(['Size', 'Prev', 'XRefStm', 'ID'])('refuses to set the trailer %s entry, which the save writes', key => {
    expect(() => {
      editsOf(load()).setTrailerEntry(name(key), pdfInteger(1));
    }).toThrow(InvalidArgumentError);
  });

  it('records copies in the order entries were last set, with undefined as a removal', () => {
    const objects = editsOf(load());
    const info = pdfDictionary(new PdfDictionaryEntries([[name('Title'), pdfInteger(1)]]));
    const key = name('Info');
    objects.setTrailerEntry(key, pdfInteger(0));
    objects.setTrailerEntry(name('Custom'), undefined);
    objects.setTrailerEntry(key, info);
    info.entries.set(name('Title'), pdfInteger(2));
    key.fill(0x58);
    expect(objects.trailerChanges).toStrictEqual([
      { key: name('Custom'), value: undefined },
      { key: name('Info'), value: pdfDictionary(new PdfDictionaryEntries([[name('Title'), pdfInteger(1)]])) },
    ]);
  });
});

describe('save requirements', () => {
  it('keeps the first reason a full rewrite is required', () => {
    const objects = editsOf(load());
    objects.requireFullRewrite('metadata-history');
    objects.requireFullRewrite('color-conversion');
    expect(objects.fullRewriteReason).toBe('metadata-history');
  });
});

const isThree = (number: number): boolean => number === 3;

const hook: SaveHook = () => undefined;

// Every kind of edit, made to the edits given.
const editAll = (objects: EditedObjects): void => {
  objects.set(ref(5, 2), pdfInteger(9));
  objects.delete(ref(3));
  objects.add(pdfInteger(10));
  objects.setProduced(ref(2), new PdfDictionaryEntries(), function* produce() {
    yield Uint8Array.of(1);
  });
  objects.setTrailerEntry(name('Info'), pdfInteger(1));
  objects.requireFullRewrite('metadata-history');
  objects.requireIncrementalSave();
  objects.setSaveHook(hook);
};

const snapshot = (objects: EditedObjects): Array<unknown> => [
  [...objects.changes],
  [...objects.producedStreams.keys()],
  objects.size,
  objects.trailerChanges,
  objects.fullRewriteReason,
  objects.needsIncrementalSave,
  objects.saveHook,
];

describe('forks', () => {
  it('leaves the original untouched by edits to a fork until it adopts them', () => {
    const original = editsOf(load());
    const untouched = snapshot(original);
    const fork = original.fork();
    editAll(fork);
    expect(snapshot(original)).toStrictEqual(untouched);
    original.adopt(fork);
    expect([snapshot(original), original.saveHook === hook]).toStrictEqual([snapshot(fork), true]);
  });
});

const produceNothing = function* produceNothing(): Generator<Uint8Array<ArrayBuffer>> {
  yield* [];
};

describe('runs undone when they fail', () => {
  it.each<{ name: string; run: (objects: EditedObjects) => void }>([
    { name: 'every kind of edit', run: editAll },
    {
      name: 'an adoption between edits',
      run: objects => {
        objects.set(ref(3), pdfInteger(1));
        const fork = objects.fork();
        editAll(fork);
        objects.adopt(fork);
        objects.set(ref(1), pdfInteger(2));
        objects.setTrailerEntry(name('Custom'), pdfInteger(3));
      },
    },
    {
      name: 'a run inside it that returned',
      run: objects => {
        objects.set(ref(3), pdfInteger(1));
        objects.undoneOnFailure(() => {
          editAll(objects);
        });
      },
    },
    {
      name: 'a run inside it that failed after an adoption',
      run: objects => {
        objects.set(ref(3), pdfInteger(1));
        expect(() => {
          objects.undoneOnFailure(() => {
            const fork = objects.fork();
            editAll(fork);
            objects.adopt(fork);
            throw new RangeError('inner');
          });
        }).toThrow(new RangeError('inner'));
        objects.add(pdfInteger(2));
      },
    },
  ])('leaves the edits, the order of the producers and the names held as they were before $name', ({ run }) => {
    const objects = editsOf(load());
    for (const reference of [ref(2), ref(5, 2)]) {
      objects.setProduced(reference, new PdfDictionaryEntries(), produceNothing);
    }
    const held = objects.add(pdfName('Held'));
    objects.setTrailerEntry(name('Info'), pdfInteger(7));
    const value = objects.resolve(held.objectNumber, 0);
    const before = snapshot(objects);
    const revision = objects.objectRevision;
    const fail = (): void => {
      objects.undoneOnFailure(() => {
        objects.delete(held);
        objects.sharesName(name('Held'));
        run(objects);
        throw new RangeError('stop');
      });
    };
    expect(fail).toThrow(new RangeError('stop'));
    expect([snapshot(objects), value.kind === 'name' && objects.sharesName(value.bytes)]).toStrictEqual([before, true]);
    expect(objects.changedSince(revision, isThree)).toBe(true);
  });

  it('keeps the edits of a run that returns, and those made before one that failed and was caught', () => {
    const objects = editsOf(load());
    const returned = objects.undoneOnFailure(() => {
      const kept = objects.add(pdfInteger(1));
      expect(() => {
        objects.undoneOnFailure(() => {
          objects.delete(kept);
          objects.add(pdfInteger(2));
          throw new RangeError('stop');
        });
      }).toThrow(RangeError);
      return kept;
    });
    expect([returned, [...objects.changes], objects.size]).toStrictEqual([ref(6), [[6, { generation: 0, value: pdfInteger(1) }]], 7]);
  });

  it('does not walk the edits made before it', () => {
    const document = load();
    const { changes } = editsOf(document);
    for (const value of [1, 2, 3]) {
      document.object(pdfInteger(value));
    }
    let walks = 0;
    const walk = changes[Symbol.iterator].bind(changes);
    changes[Symbol.iterator] = () => {
      walks++;
      return walk();
    };
    changes.entries = changes[Symbol.iterator];
    document.optionalContentGroup('Layer');
    document.page(0).appendContent(content => {
      content.path(path => path.rect(0, 0, 1, 1));
      content.fill('nonzero');
    });
    const after = walks;
    editsOf(document).fork();
    // A fork copies the edits, so the counter sees it.
    expect([after, walks > 0]).toStrictEqual([0, true]);
  });
});

describe('produced streams', () => {
  it('reads a produced stream by running its producer on every read, until a later set or delete drops it', () => {
    let calls = 0;
    const produce = function* produce(): Generator<Uint8Array<ArrayBuffer>> {
      calls++;
      yield Uint8Array.of(1, 2);
      yield Uint8Array.of(3);
    };
    const objects = editsOf(load());
    const dictionary = new PdfDictionaryEntries([[name('Type'), pdfName('XObject')]]);
    objects.setProduced(ref(5, 2), dictionary, produce);
    const reads = inOperation(() => [objects.get(ref(5, 2)), objects.get(ref(5, 2))]);
    const producers = [objects.producerFor(objects.resolve(5, 2)), objects.producerFor(reads[0] ?? { kind: 'null' })];
    expect([reads, calls, producers]).toStrictEqual([
      [
        { kind: 'stream', dictionary, data: { byteLength: 3, spans: [Uint8Array.of(1, 2), Uint8Array.of(3)] } },
        { kind: 'stream', dictionary, data: { byteLength: 3, spans: [Uint8Array.of(1, 2), Uint8Array.of(3)] } },
      ],
      2,
      [produce, undefined],
    ]);
    objects.set(ref(5, 2), pdfInteger(1));
    const added = objects.addProduced(dictionary, produce);
    objects.delete(added);
    expect([objects.get(ref(5, 2)), objects.get(added), [...objects.producedStreams.keys()], calls]).toStrictEqual([pdfInteger(1), { kind: 'null' }, [], 2]);
  });
});

type Operation =
  | { readonly kind: 'set'; readonly number: number; readonly value: number }
  | { readonly kind: 'delete'; readonly number: number }
  | { readonly kind: 'add'; readonly value: number }
  | { readonly kind: 'get'; readonly number: number }
  | { readonly kind: 'trailer'; readonly key: 'Info' | 'Custom'; readonly value: number | undefined };

// A dictionary holding an array, so that a copy that shares its array with the store is visible.
const valueOf = (value: number): PdfObject => pdfDictionary(new PdfDictionaryEntries([[name('V'), pdfArray([pdfInteger(value)])]]));

// Applies one operation, returning what a get read or the class of the error, and the reference an add returned.
const applyOutsideOperation = (objects: EditedObjects, generations: ReadonlyMap<number, number>, operation: Operation): PdfObject | string => {
  try {
    switch (operation.kind) {
      case 'set': {
        objects.set(ref(operation.number, generations.get(operation.number) ?? 0), valueOf(operation.value));
        return 'set';
      }
      case 'delete': {
        objects.delete(ref(operation.number, generations.get(operation.number) ?? 0));
        return 'deleted';
      }
      case 'add': {
        return objects.add(valueOf(operation.value));
      }
      case 'get': {
        return objects.get(ref(operation.number, generations.get(operation.number) ?? 0));
      }
      case 'trailer': {
        objects.setTrailerEntry(name(operation.key), operation.value === undefined ? undefined : pdfInteger(operation.value));
        return 'trailer';
      }
    }
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      return 'InvalidArgumentError';
    }
    throw error;
  }
};

const apply = (objects: EditedObjects, generations: ReadonlyMap<number, number>, operation: Operation): PdfObject | string =>
  inOperation(() => applyOutsideOperation(objects, generations, operation));

describe('properties', () => {
  const number = fc.integer({ min: 1, max: 12 });
  const value = fc.integer({ min: -3, max: 3 });
  const operation: fc.Arbitrary<Operation> = fc.oneof(
    fc.record({ kind: fc.constant('set'), number, value }),
    fc.record({ kind: fc.constant('delete'), number }),
    fc.record({ kind: fc.constant('add'), value }),
    fc.record({ kind: fc.constant('get'), number }),
    fc.record({ kind: fc.constant('trailer'), key: fc.constantFrom('Info', 'Custom'), value: fc.option(value, { nil: undefined }) }),
  );

  it('behaves as a map of numbered objects that never reuses a number and hands out copies', async () => {
    await fc.assert(
      fc.property(fc.array(operation, { maxLength: 30 }), operations => {
        const objects = editsOf(load());
        const generations = new Map([
          [1, 0],
          [2, 0],
          [3, 0],
          [5, 2],
        ]);
        const model = new Map(
          [...generations].map(([objectNumber, generation]) => [objectNumber, inOperation(() => objects.get(ref(objectNumber, generation)))]),
        );
        let next = 6;
        for (const step of operations) {
          const inUse = 'number' in step && model.has(step.number);
          let expected: PdfObject | string;
          if (step.kind === 'add') {
            expected = ref(next);
            model.set(next, valueOf(step.value));
            generations.set(next, 0);
            next++;
          } else if (step.kind === 'trailer') {
            expected = 'trailer';
          } else if (!inUse && step.kind !== 'get') {
            expected = 'InvalidArgumentError';
          } else if (step.kind === 'set') {
            expected = 'set';
            model.set(step.number, valueOf(step.value));
          } else if (step.kind === 'delete') {
            expected = 'deleted';
            model.delete(step.number);
          } else {
            expected = model.get(step.number) ?? { kind: 'null' };
          }
          const result = apply(objects, generations, step);
          expect(result).toStrictEqual(expected);
          // A read is a copy: changing it must not show in any later read.
          if (typeof result !== 'string' && result.kind === 'dictionary') {
            const inner = result.entries.get(name('V'));
            if (inner?.kind === 'array') {
              inner.items[0] = pdfInteger(-1);
            }
            result.entries.set(name('V'), pdfInteger(-1));
          }
        }
        expect(objects.size).toBe(next);
      }),
    );
  });

  it('undoes any edits of a failed run, runs inside it included', async () => {
    const steps = fc.array(operation, { maxLength: 8 });
    await fc.assert(
      fc.property(steps, steps, steps, steps, fc.boolean(), (before, outer, inner, last, innerFails) => {
        const generations = new Map([[5, 2]]);
        const objects = editsOf(load());
        const all = (operations: ReadonlyArray<Operation>): void => {
          for (const step of operations) {
            apply(objects, generations, step);
          }
        };
        all(before);
        const start = snapshot(objects);
        const middle: Array<Array<unknown>> = [];
        const fail = (): void => {
          objects.undoneOnFailure(() => {
            all(outer);
            middle.push(snapshot(objects));
            try {
              objects.undoneOnFailure(() => {
                all(inner);
                if (innerFails) {
                  throw new SyntaxError('inner');
                }
              });
            } catch {
              middle.push(snapshot(objects));
            }
            all(last);
            throw new RangeError('stop');
          });
        };
        expect(fail).toThrow(new RangeError('stop'));
        const [entered, left] = middle;
        expect([snapshot(objects), left]).toStrictEqual([start, innerFails ? entered : undefined]);
      }),
    );
  });

  it('gives a document that adopts a fork the same edits as one edited directly', async () => {
    await fc.assert(
      fc.property(fc.array(operation, { maxLength: 30 }), operations => {
        const generations = new Map([[5, 2]]);
        const direct = editsOf(load());
        const adopting = editsOf(load());
        const fork = adopting.fork();
        for (const step of operations) {
          apply(direct, generations, step);
          apply(fork, generations, step);
        }
        const untouched = [[...adopting.changes], adopting.size, adopting.trailerChanges];
        adopting.adopt(fork);
        expect([untouched, [...adopting.changes], adopting.size, adopting.trailerChanges]).toStrictEqual([
          [[], 6, []],
          [...direct.changes],
          direct.size,
          direct.trailerChanges,
        ]);
      }),
    );
  });
});

// `changedSince` from `revision`, with the numbers it asks about, in order, and whether any of `numbers` changed.
const asked = (objects: EditedObjects, revision: number, numbers: ReadonlyArray<number>): [boolean, Array<number>] => {
  const questions: Array<number> = [];
  const changed = objects.changedSince(revision, number => {
    questions.push(number);
    return numbers.includes(number);
  });
  return [changed, questions];
};

// Edits object 3 inside a call that keeps the history and ends it with `end`, then asks that call and a later one whether object 3 changed over the same revisions.
const seenByLaterCall = (end: () => void) => {
  const objects = editsOf(load());
  const before = objects.objectRevision;
  let edited = before;
  let inside = false;
  try {
    objects.withEditHistory(changedBetween => {
      objects.set(ref(3), pdfInteger(1));
      edited = objects.objectRevision;
      objects.set(ref(1), pdfInteger(1));
      inside = changedBetween(before, edited, isThree);
      end();
    });
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(SyntaxError);
  }
  const later = objects.withEditHistory(changedBetween => changedBetween(before, edited, isThree));
  return { inside, later };
};

describe('the objects edits changed since an object revision', () => {
  it('asks about each object changed since the revision once, latest change last, and about none when nothing changed', () => {
    const objects = editsOf(load());
    const start = objects.objectRevision;
    objects.set(ref(3), pdfInteger(1));
    const middle = objects.objectRevision;
    objects.set(ref(1), pdfInteger(1));
    objects.set(ref(3), pdfInteger(2));
    const added = objects.add(pdfInteger(3));
    objects.delete(ref(5, 2));
    expect([
      asked(objects, objects.objectRevision, [1, 3]),
      asked(objects, start, []),
      asked(objects, middle, []),
      asked(objects, middle, [3]),
      asked(objects, middle, [5]),
    ]).toStrictEqual([
      [false, []],
      [false, [1, 3, added.objectNumber, 5]],
      [false, [1, 3, added.objectNumber, 5]],
      [true, [1, 3]],
      [true, [1, 3, added.objectNumber, 5]],
    ]);
  });

  it('asks about an object changed 10,000 times once', () => {
    const objects = editsOf(load());
    const start = objects.objectRevision;
    for (let edit = 0; edit < 10_000; edit++) {
      objects.set(ref(3), pdfInteger(edit));
    }
    objects.set(ref(1), pdfInteger(1));
    expect(asked(objects, start, [])).toStrictEqual([false, [3, 1]]);
  });

  it('charges its meter one step for each entry of the log it reads, a superseded entry included, up to the entry whose object changed', () => {
    // Object 3 is changed, then 1, then 3 again, which supersedes the first entry: the log holds three entries after `start`.
    const objects = editsOf(load());
    const start = objects.objectRevision;
    objects.set(ref(3), pdfInteger(1));
    objects.set(ref(1), pdfInteger(1));
    objects.set(ref(3), pdfInteger(2));
    const steps = (numbers: ReadonlyArray<number>, revision = start): [boolean, number] => {
      const meter = new WorkBudget(100, 'max-processed-bytes', 'the test meter');
      return [objects.changedSince(revision, number => numbers.includes(number), meter), meter.used];
    };
    expect([steps([]), steps([1]), steps([3]), steps([1], objects.objectRevision)]).toStrictEqual([
      [false, 3],
      [true, 2],
      [true, 3],
      [false, 0],
    ]);
  });

  it('answers that anything may have changed after a trailer edit or an adoption, without asking, and asks only about changes after it', () => {
    const objects = editsOf(load());
    objects.set(ref(3), pdfInteger(1));
    const beforeTrailer = objects.objectRevision;
    objects.setTrailerEntry(name('Custom'), pdfInteger(1));
    const afterTrailer = objects.objectRevision;
    objects.set(ref(1), pdfInteger(1));
    const beforeAdoption = objects.objectRevision;
    objects.adopt(objects.fork());
    const afterAdoption = objects.objectRevision;
    objects.set(ref(5, 2), pdfInteger(1));
    expect([
      asked(objects, beforeTrailer, []),
      asked(objects, afterTrailer, []),
      asked(objects, beforeAdoption, []),
      asked(objects, afterAdoption, []),
    ]).toStrictEqual([
      [true, []],
      [true, []],
      [true, []],
      [false, [5]],
    ]);
  });

  it('keeps one entry for each of two objects changed in turn 10,000 times between two reads of the object revision within a scoped history', () => {
    const objects = editsOf(load());
    const questions: Array<number> = [];
    const changed = objects.withEditHistory(changedBetween => {
      const start = objects.objectRevision;
      for (let edit = 0; edit < 10_000; edit++) {
        objects.set(ref(3), pdfInteger(edit));
        objects.set(ref(1), pdfInteger(edit));
      }
      const read = objects.objectRevision;
      objects.set(ref(5, 2), pdfInteger(1));
      return changedBetween(start, read, number => {
        questions.push(number);
        return false;
      });
    });
    expect([changed, questions]).toStrictEqual([false, [3, 1]]);
  });

  it('tells apart the changes of an object on either side of a read of the object revision within a scoped history', () => {
    const objects = editsOf(load());
    const answers = objects.withEditHistory(changedBetween => {
      const start = objects.objectRevision;
      objects.set(ref(3), pdfInteger(1));
      const first = objects.objectRevision;
      objects.set(ref(1), pdfInteger(1));
      const second = objects.objectRevision;
      objects.set(ref(3), pdfInteger(2));
      const third = objects.objectRevision;
      objects.set(ref(5, 2), pdfInteger(1));
      return [changedBetween(start, first, isThree), changedBetween(first, second, isThree), changedBetween(second, third, isThree)];
    });
    expect(answers).toStrictEqual([true, false, true]);
  });

  it('keeps past edits across compaction, trailer changes and adoption within a scoped history', () => {
    const objects = editsOf(load());
    const before = objects.objectRevision;
    objects.withEditHistory(changedBetween => {
      objects.set(ref(3), pdfInteger(1));
      const first = objects.objectRevision;
      objects.withEditHistory(nested => {
        for (let index = 0; index < 10; index++) {
          objects.set(ref(3), pdfInteger(index));
        }
        const compacted = objects.objectRevision;
        objects.setTrailerEntry(name('Custom'), pdfInteger(1));
        const trailer = objects.objectRevision;
        objects.adopt(objects.fork());
        const adopted = objects.objectRevision;
        objects.set(ref(1), pdfInteger(1));
        const end = objects.objectRevision;
        expect([
          nested(before, first, number => number === 3),
          nested(first, compacted, () => false),
          nested(compacted, trailer, () => false),
          nested(trailer, adopted, () => false),
          nested(adopted, end, number => number === 3),
        ]).toStrictEqual([true, false, true, true, false]);
      });
      expect(changedBetween(before, first, number => number === 3)).toBe(true);
    });
  });

  it('ends the history with the call that kept it when the call returns', () => {
    expect(seenByLaterCall(() => undefined)).toStrictEqual({ inside: true, later: false });
  });

  it('ends the history with the call that kept it when the call throws', () => {
    expect(
      seenByLaterCall(() => {
        throw new SyntaxError('the call failed');
      }),
    ).toStrictEqual({ inside: true, later: false });
  });

  describe('properties', () => {
    const step: fc.Arbitrary<{ readonly kind: 'set' | 'trailer' | 'adopt'; readonly number: number }> = fc.record({
      kind: fc.constantFrom('set', 'set', 'set', 'trailer', 'adopt'),
      number: fc.constantFrom(1, 2, 3),
    });

    it('agrees with a record of every change, asking at most once for each object changed since the revision', async () => {
      await fc.assert(
        fc.property(fc.array(step, { maxLength: 40 }), fc.subarray([1, 2, 3]), (steps, numbers) => {
          const objects = editsOf(load());
          // The object revision after each step, and the number each step changed, or `all` for a trailer edit or an adoption, after which any object may resolve differently.
          const history: Array<{ readonly revision: number; readonly changed: number | 'all' | undefined }> = [
            { revision: objects.objectRevision, changed: undefined },
          ];
          for (const [index, { kind, number }] of steps.entries()) {
            if (kind === 'set') {
              objects.set(ref(number), pdfInteger(index));
            } else if (kind === 'trailer') {
              objects.setTrailerEntry(name('Custom'), pdfInteger(index));
            } else {
              objects.adopt(objects.fork());
            }
            history.push({ revision: objects.objectRevision, changed: kind === 'set' ? number : 'all' });
          }
          for (const [index, { revision }] of history.entries()) {
            const later = history.slice(index + 1);
            const expected = later.some(({ changed }) => changed === 'all' || (changed !== undefined && numbers.includes(changed)));
            const [changed, questions] = asked(objects, revision, numbers);
            expect([changed, new Set(questions).size === questions.length]).toStrictEqual([expected, true]);
          }
        }),
      );
    });

    it('agrees with a record of every change between any two reads of the object revision within a scoped history', async () => {
      await fc.assert(
        fc.property(fc.array(fc.tuple(step, fc.boolean()), { maxLength: 40 }), fc.subarray([1, 2, 3]), (steps, numbers) => {
          const objects = editsOf(load());
          objects.withEditHistory(changedBetween => {
            // Each read of the object revision, made only after the steps marked to read it, and what the steps since the read before it changed: a number, or `all` for a trailer edit or an adoption.
            const reads: Array<{ readonly revision: number; readonly changed: ReadonlyArray<number | 'all'> }> = [
              { revision: objects.objectRevision, changed: [] },
            ];
            let changed: Array<number | 'all'> = [];
            for (const [index, [{ kind, number }, read]] of steps.entries()) {
              if (kind === 'set') {
                objects.set(ref(number), pdfInteger(index));
              } else if (kind === 'trailer') {
                objects.setTrailerEntry(name('Custom'), pdfInteger(index));
              } else {
                objects.adopt(objects.fork());
              }
              changed.push(kind === 'set' ? number : 'all');
              if (read) {
                reads.push({ revision: objects.objectRevision, changed });
                changed = [];
              }
            }
            const answers: Array<boolean> = [];
            const expected: Array<boolean> = [];
            for (const [earlier, { revision: from }] of reads.entries()) {
              for (const [offset, { revision: to }] of reads.slice(earlier + 1).entries()) {
                answers.push(changedBetween(from, to, number => numbers.includes(number)));
                expected.push(
                  reads.slice(earlier + 1, earlier + offset + 2).some(({ changed: between }) => between.some(item => item === 'all' || numbers.includes(item))),
                );
              }
            }
            expect(answers).toStrictEqual(expected);
          });
        }),
      );
    });
  });
});

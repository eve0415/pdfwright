import type { FontModel } from '../font/fontModel.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { DrawClip } from './interpreter.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfName } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';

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

const ENCODING = pdfName('Encoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;

// The 100,000 items of a Differences array, each a reference to one of `targets` objects from object `first` on, in turn, of a generation cycling from 0 to `generations` − 1.
const referenceItems = (targets: number, generations = 1, first = 20): string =>
  Array.from({ length: 100_000 }, (_, index) => `${String(first + (index % targets))} ${String(index % generations)} R`).join(' ');

// Simple fonts whose direct Differences arrays hold 100,000 references to one object and to three.
const ONE_TARGET: ReadonlyArray<TestObject> = [
  {
    number: 10,
    body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65 ${referenceItems(1)}]>>/FirstChar 65/LastChar 65/Widths[667]>>`,
  },
  { number: 20, body: '/A' },
];
const THREE_TARGETS: ReadonlyArray<TestObject> = [
  {
    number: 10,
    body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65 ${referenceItems(3)}]>>/FirstChar 65/LastChar 65/Widths[667]>>`,
  },
  { number: 20, body: '/A' },
  { number: 21, body: '/B' },
  { number: 22, body: '/C' },
];

const PROGRAM = syntheticTrueType({ name: 'Kept', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] });

const TYPE_0: ReadonlyArray<TestObject> = [
  {
    number: 10,
    body: '<</Type/Font/Subtype/Type0/BaseFont/Cid/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/Cid/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 11 0 R/DW 1000>>]>>',
  },
  { number: 11, body: '<</Type/FontDescriptor/FontName/Cid/Flags 4/Ascent 800/Descent -200>>' },
];

// Font 10 of each kind, shown by `string`.
const KINDS: ReadonlyArray<readonly [string, string, ReadonlyArray<TestObject>]> = [
  ['a simple font', '(A)', [{ number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[667]>>' }]],
  [
    'a TrueType font',
    '(A)',
    [
      { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Kept/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>' },
      { number: 11, body: '<</Type/FontDescriptor/FontName/Kept/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
      { number: 12, body: streamBody('', latin1Text(PROGRAM)) },
    ],
  ],
  ['a Type 0 font', '<0041>', TYPE_0],
  ['a simple font whose direct Differences array holds 100,000 references to one object', '(A)', ONE_TARGET],
  ['a simple font whose direct Differences array holds 100,000 references to three objects', '(A)', THREE_TARGETS],
];

interface Interpreted {
  readonly clips: ReadonlyArray<DrawClip>;
  readonly models: ReadonlyArray<WeakRef<FontModel>>;
  readonly arrays: ReadonlyArray<WeakRef<object>>;
}

// Interprets a page whose text object adds `string` in font 10 to a clip, in a document that keeps no parsed object, with a draw handler that keeps every clip node it is given; the models the text handler is given and their Differences arrays are only weakly referenced.
const interpreted = (string: string, objects: ReadonlyArray<TestObject>): Interpreted => {
  const source = internalsOf(
    loadDocument(
      textPdfBytes({
        pages: [{ content: `BT /F 10 Tf 7 Tr ${string} Tj ET`, resources: '/Font<</F 10 0 R>>', mediaBox: '0 0 10 10' }],
        objects,
      }),
      { parsedObjectCacheBytes: 0, maxObjectValues: 200_000 },
    ),
  );
  if (source === undefined) {
    throw new Error('the document has no internals');
  }
  const clips: Array<DrawClip> = [];
  const models: Array<WeakRef<FontModel>> = [];
  const arrays: Array<WeakRef<object>> = [];
  inOperation(() =>
    interpretPage(source, 0, {
      draw: event => {
        if (event.kind === 'clip') {
          clips.push(event.clip);
        }
      },
      text: event => {
        models.push(new WeakRef(event.font));
        const encoding = event.font.dictionary.get(ENCODING);
        const differences = encoding?.kind === 'dictionary' ? encoding.entries.get(DIFFERENCES) : undefined;
        if (differences !== undefined) {
          arrays.push(new WeakRef(differences));
        }
      },
    }),
  );
  return { clips, models, arrays };
};

// The reference objects among the items of the reduced Differences array of the font of the clip's first glyph.
const referenceObjects = (clip: DrawClip | undefined): ReadonlyArray<PdfDirectObject> => {
  const encoding = clip?.kind === 'glyphs' ? clip.glyphs[0]?.font.outline.encoding : undefined;
  const array = encoding?.kind === 'dictionary' ? encoding.entries.get(DIFFERENCES) : undefined;
  return array?.kind === 'array' ? array.items.filter(item => item.kind === 'reference') : [];
};

describe('what a text clip given to a draw handler keeps of its fonts', () => {
  it.each(KINDS)('keeps no model of %s, nor its Differences array, while the clip node is kept', async (_, string, objects) => {
    const { clips, models, arrays } = interpreted(string, objects);
    await collect();
    expect({
      glyphs: clips.map(clip => (clip.kind === 'glyphs' ? clip.glyphs.map(glyph => glyph.font.key) : [])),
      models: models.map(model => model.deref() === undefined),
      arrays: arrays.map(array => array.deref() === undefined),
    }).toStrictEqual({ glyphs: [['10.0']], models: [true], arrays: objects.some(({ body }) => body.includes('Differences')) ? [true] : [] });
  });

  it('keeps only Ordering from a CIDSystemInfo dictionary written directly', () => {
    const [clip] = interpreted('<0041>', TYPE_0).clips;
    const info = clip?.kind === 'glyphs' ? clip.glyphs[0]?.font.cidSystemInfo : undefined;
    const entries =
      info?.kind === 'dictionary'
        ? Array.from(info.entries.entries(), ([name, value]) => [latin1Text(name), value.kind === 'string' ? latin1Text(value.bytes) : value])
        : info;
    expect(entries).toStrictEqual([['Ordering', 'Identity']]);
  });

  it('keeps one reference object for each object that the references of a Differences array name', () => {
    // References to object 30 of generations 0 and 1 name two objects, neither of which the document holds, so each is null (ISO 32000-1:2008, 7.3.10).
    const generations: ReadonlyArray<TestObject> = [
      {
        number: 10,
        body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65 ${referenceItems(1, 2, 30)}]>>/FirstChar 65/LastChar 65/Widths[667]>>`,
      },
    ];
    const counts = [ONE_TARGET, THREE_TARGETS, generations].map(objects => {
      const [first] = interpreted('(A)', objects).clips;
      const references = referenceObjects(first);
      return [references.length, new Set(references).size];
    });
    expect(counts).toStrictEqual([
      [100_000, 1],
      [100_000, 3],
      [100_000, 2],
    ]);
  });
});

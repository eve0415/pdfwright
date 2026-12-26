import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { SampledCmykFunction } from './sampleCmykFunction.ts';
import type { ConvertedCmykFunction, StitchedChildren, StitchedCmykFunction } from './stitchCmykFunction.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { ValidationError } from '../error/validationError.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { stitchCmykFunction as stitchCmykFunctionRaw, writeCmykFunction } from './stitchCmykFunction.ts';

const stitchCmykFunction = inOperationOf(stitchCmykFunctionRaw);

const documentWith = (objects: ReadonlyArray<TestObject>): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
          ...objects,
        ],
      },
    ]).bytes,
  );

const sampled = (marker: number): SampledCmykFunction => ({
  kind: 'sampled',
  dictionary: new PdfDictionaryEntries([[pdfName('FunctionType').bytes, pdfInteger(0)]]),
  data: Uint8Array.of(marker),
  maxDeltaE2000: 0,
});

interface Recorder {
  readonly children: Array<PdfObject>;
  readonly compose: (child: PdfObject) => SampledCmykFunction;
}

// Records each subfunction it is handed and returns a sampled function marked with its position.
const recorder = (): Recorder => {
  const children: Array<PdfObject> = [];
  return {
    children,
    compose: child => {
      children.push(child);
      return sampled(children.length);
    },
  };
};

const entry = (entries: PdfDictionaryEntries, name: string): PdfObject | undefined => entries.get(pdfName(name).bytes);

const dictionaryAt = (document: LoadedDocument, number: number): PdfDictionaryEntries => {
  const object = document.get(pdfReference(number, 0));
  if (object.kind !== 'dictionary') {
    throw new Error(`object ${String(number)} is not a dictionary`);
  }
  return object.entries;
};

const children = [
  { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 1 0]/N 1>>' },
  { number: 9, body: '<</FunctionType 2/Domain[0 1]/C0[0 1 0]/C1[0 0 1]/N 2>>' },
];

const wrapper = (functions: string): string => `<</FunctionType 3/Domain[0 1]/Functions ${functions}/Bounds[0.3 0.6]/Encode[0 1 0 1 0 1]>>`;

describe('stitched CMYK functions', () => {
  // ISO 32000-1:2008, 7.10.4 Table 41: a Type 3 function is a dictionary whose Functions array holds one or more subfunctions.
  it.each([
    ['an integer', '6'],
    ['a dictionary with no Functions', '<</FunctionType 3/Domain[0 1]/Bounds[]/Encode[0 1]>>'],
    ['a Functions entry that is not an array', '<</FunctionType 3/Domain[0 1]/Functions 8 0 R/Bounds[]/Encode[0 1]>>'],
    ['an empty Functions array', '<</FunctionType 3/Domain[0 1]/Functions[]/Bounds[]/Encode[0 1]>>'],
    ['an indirect empty Functions array', '<</FunctionType 3/Domain[0 1]/Functions 7 0 R/Bounds[]/Encode[0 1]>>'],
    ['a Functions array naming a missing object', '<</FunctionType 3/Domain[0 1]/Functions[99 0 R]/Bounds[]/Encode[0 1]>>'],
    ['a Functions array holding null', '<</FunctionType 3/Domain[0 1]/Functions[null]/Bounds[]/Encode[0 1]>>'],
  ])('refuses %s', (_, body) => {
    const document = documentWith([{ number: 6, body }, { number: 7, body: '[]' }, ...children]);
    const source = document.get(pdfReference(6, 0));
    const { children: composed, compose } = recorder();
    expect(() => stitchCmykFunction(document, source, { children: new Map(), key: '', channels: 3 }, compose)).toThrow(ValidationError);
    expect(() => stitchCmykFunction(document, source, { children: new Map(), key: '', channels: 3 }, compose)).toThrow(
      expect.objectContaining({ reason: 'color-space' }),
    );
    expect(composed).toStrictEqual([]);
  });

  it.each([
    ['a direct Functions array', '[8 0 R 9 0 R]'],
    ['an indirect Functions array', '7 0 R'],
  ])('composes each subfunction of %s in order', (_, functions) => {
    const document = documentWith([
      { number: 6, body: `<</FunctionType 3/Domain[0 1]/Functions ${functions}/Bounds[0.5]/Encode[0 1 0 1]>>` },
      { number: 7, body: '[8 0 R 9 0 R]' },
      ...children,
    ]);
    const { children: composed, compose } = recorder();
    const stitched = stitchCmykFunction(document, document.get(pdfReference(6, 0)), { children: new Map(), key: '', channels: 3 }, compose);
    expect(composed).toStrictEqual([document.get(pdfReference(8, 0)), document.get(pdfReference(9, 0))]);
    expect(stitched.functions).toStrictEqual([sampled(1), sampled(2)]);
  });

  it('keeps the source Domain, Bounds and Encode and declares a CMYK Range', () => {
    const document = documentWith([
      { number: 6, body: '<</FunctionType 3/Domain[0.2 0.9]/Functions[8 0 R 9 0 R]/Bounds 10 0 R/Encode[0 1 1 0]/Range[0 1 0 1 0 1]>>' },
      { number: 10, body: '[0.4]' },
      ...children,
    ]);
    const source = dictionaryAt(document, 6);
    const { dictionary } = stitchCmykFunction(document, document.get(pdfReference(6, 0)), { children: new Map(), key: '', channels: 3 }, recorder().compose);
    expect(['FunctionType', 'Domain', 'Bounds', 'Encode'].map(name => entry(dictionary, name))).toStrictEqual(
      ['FunctionType', 'Domain', 'Bounds', 'Encode'].map(name => entry(source, name)),
    );
    expect(entry(dictionary, 'Bounds')).toStrictEqual(pdfReference(10, 0));
    // ISO 32000-1:2008, 7.10.1 Table 38: Range holds a minimum and maximum for each of the four CMYK outputs.
    expect(entry(dictionary, 'Range')).toStrictEqual(pdfArray([0, 1, 0, 1, 0, 1, 0, 1].map(value => pdfInteger(value))));
  });

  it('writes one sampled stream per subfunction into the wrapper Functions array', () => {
    const document = documentWith([{ number: 6, body: '<</FunctionType 3/Domain[0 1]/Functions[8 0 R 9 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' }, ...children]);
    const stitched = stitchCmykFunction(document, document.get(pdfReference(6, 0)), { children: new Map(), key: '', channels: 3 }, recorder().compose);
    const written = writeCmykFunction(document, stitched, new Map());
    const functions = entry(dictionaryAt(document, written.objectNumber), 'Functions');
    if (functions?.kind !== 'array') {
      throw new Error('the written wrapper has no Functions array');
    }
    expect(
      functions.items.map(item => {
        const stream = item.kind === 'reference' ? document.get(item) : item;
        return stream.kind === 'stream' ? stream.data : stream;
      }),
    ).toStrictEqual([Uint8Array.of(1), Uint8Array.of(2)]);
    expect(entry(dictionaryAt(document, written.objectNumber), 'Bounds')).toStrictEqual(entry(dictionaryAt(document, 6), 'Bounds'));
  });

  it('composes and writes a subfunction once for each key however many Functions entries of however many functions name it', () => {
    const document = documentWith([{ number: 6, body: wrapper('[8 0 R 9 0 R 8 0 R]') }, { number: 7, body: wrapper('[9 0 R 9 0 R 8 0 R]') }, ...children]);
    const known: StitchedChildren = new Map();
    const { children: composed, compose } = recorder();
    const convert = (number: number, key: string): StitchedCmykFunction =>
      stitchCmykFunction(document, document.get(pdfReference(number, 0)), { children: known, key, channels: 3 }, compose);
    const [first, second, third] = [convert(6, 'a'), convert(7, 'a'), convert(6, 'b')];
    expect([first, second, third].map(({ functions }) => functions)).toStrictEqual([
      [sampled(1), sampled(2), sampled(1)],
      [sampled(2), sampled(2), sampled(1)],
      [sampled(3), sampled(4), sampled(3)],
    ]);
    expect(composed).toHaveLength(4);
    const written = new Map<ConvertedCmykFunction, PdfReference>();
    const references = [first, second].map(item => {
      const functions = entry(dictionaryAt(document, writeCmykFunction(document, item, written).objectNumber), 'Functions');
      return functions?.kind === 'array' ? functions.items : [];
    });
    const [one, two] = references[0] ?? [];
    expect(one).not.toStrictEqual(two);
    expect(references).toStrictEqual([
      [one, two, one],
      [two, two, one],
    ]);
  });

  // ISO 32000-1:2008, 7.10.1: a function clips its outputs to its Range, which converted colours from 0 to 1 pass whole when it takes them all in.
  it('hands the Range that clips the colours of its subfunctions over, and shares those of functions that clip them alike', () => {
    const range = (values: string): string => wrapper('[8 0 R 9 0 R 8 0 R]').replace('/Domain', `/Range ${values}/Domain`);
    const document = documentWith([
      { number: 6, body: wrapper('[8 0 R 9 0 R 8 0 R]') },
      { number: 7, body: range('[0 1 -1 2 0 1]') },
      { number: 10, body: range('[0 .5 .25 .75 0 1]') },
      { number: 11, body: range('12 0 R') },
      { number: 12, body: '[0 .5 .25 .75 0 1]' },
      ...children,
    ]);
    const known: StitchedChildren = new Map();
    const clipped: Array<ReadonlyArray<number>> = [];
    for (const number of [6, 7, 10, 11]) {
      stitchCmykFunction(document, document.get(pdfReference(number, 0)), { children: known, key: 'a', channels: 3 }, (_, given) => {
        clipped.push(given?.clip([0.9, 0.1, 0.9]) ?? []);
        return sampled(clipped.length);
      });
    }
    expect(clipped).toStrictEqual([[], [], [0.5, 0.25, 0.9], [0.5, 0.25, 0.9]]);
  });

  it.each(['[0 1]', '[0 1 0 1 0 1 0 1]', '[0 1 0 1 0 /A]', '[0 1 1 0 0 1]', '1'])('refuses a Range of %s for three outputs', range => {
    const document = documentWith([{ number: 6, body: wrapper('[8 0 R 9 0 R 8 0 R]').replace('/Domain', `/Range ${range}/Domain`) }, ...children]);
    const run = () => stitchCmykFunction(document, document.get(pdfReference(6, 0)), { children: new Map(), key: '', channels: 3 }, recorder().compose);
    expect(run).toThrow(ValidationError);
    expect(run).toThrow(expect.objectContaining({ reason: 'color-space' }));
  });

  it('writes a sampled function as one stream', () => {
    const document = documentWith([]);
    const written = document.get(writeCmykFunction(document, sampled(7), new Map()));
    expect(written.kind === 'stream' ? [entry(written.dictionary, 'FunctionType'), written.data] : written).toStrictEqual([pdfInteger(0), Uint8Array.of(7)]);
  });
});

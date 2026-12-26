import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { ResourceCopy } from './resourceCopies.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { PdfDictionaryEntries, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { ResourceCopies } from './resourceCopies.ts';

const OPTIONS = { outputProfile: parseIccProfile(fograBytes), sourceRgbProfile: parseIccProfile(srgbBytes) };

const dictionary = (entries: Readonly<Record<string, PdfDirectObject>>): PdfDictionaryEntries =>
  new PdfDictionaryEntries(Object.entries(entries).map(([name, value]) => [pdfName(name).bytes, value] as const));

const emptyDocument = (): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
        ],
      },
    ]).bytes,
  );

interface Plain {
  readonly [name: string]: Plain | number | string;
}

// What a value holds once every reference in it to an object that `document` holds is resolved: a dictionary by name, an integer or the number of a missing object, or else its kind.
const plain = (document: LoadedDocument, value: PdfObject | undefined): Plain | number | string => {
  if (value?.kind === 'reference') {
    const object = document.get(value);
    return object.kind === 'null' ? value.objectNumber : plain(document, object);
  }
  if (value?.kind === 'dictionary') {
    return Object.fromEntries([...value.entries.entries()].map(([name, item]) => [new TextDecoder().decode(name), plain(document, item)]));
  }
  return value?.kind === 'integer' ? value.value : (value?.kind ?? 'absent');
};

// Resources with two forms, F and G, one font and one graphics state.
const resources = (): PdfDictionaryEntries =>
  dictionary({
    XObject: pdfDictionary(dictionary({ F: pdfReference(50, 0), G: pdfReference(51, 0) })),
    Font: pdfDictionary(dictionary({ T: pdfReference(52, 0) })),
    ExtGState: pdfDictionary(dictionary({ S: pdfDictionary(dictionary({ OPM: pdfInteger(1) })) })),
  });
const states = { S: { OPM: 1 }, PWOPM0: { OPM: 0 }, PWOPM1: { OPM: 1 } };
const OVERPRINT = { off: 'PWOPM0', on: 'PWOPM1' };

const copyOf = (source: PdfDictionaryEntries, changes: Partial<ResourceCopy> = {}): ResourceCopy => ({
  resources: source,
  identity: undefined,
  forms: [],
  overprint: undefined,
  images: [],
  ...changes,
});
const named = (name: string, number: number): readonly [Uint8Array, ReturnType<typeof pdfReference>] => [pdfName(name).bytes, pdfReference(number, 0)];

// Plans and writes `copies` in one pass, and gives the document they are written to, the value of each and the bytes that planning them charged.
const written = (copies: ReadonlyArray<ResourceCopy>) => {
  const document = emptyDocument();
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('expected document internals');
  }
  return inOperation(() => {
    const pass = new ResourceCopies(document, internals, OPTIONS);
    const before = currentMeter().used;
    for (const copy of copies) {
      pass.plan(copy);
    }
    const charged = currentMeter().used - before;
    return { document, charged, values: copies.map(copy => pass.write(copy)) };
  });
};

describe('ResourceCopies', () => {
  it('writes a dictionary for a copy that no other is like, leaving the original as it was', () => {
    const source = resources();
    const { document, values, charged } = written([copyOf(source, { forms: [named('G', 60)], overprint: OVERPRINT })]);
    expect(values.map(value => value.kind)).toStrictEqual(['dictionary']);
    expect(plain(document, values[0])).toStrictEqual({ XObject: { F: 50, G: 60 }, Font: { T: 52 }, ExtGState: states });
    expect(plain(document, pdfDictionary(source))).toStrictEqual({ XObject: { F: 50, G: 51 }, Font: { T: 52 }, ExtGState: { S: { OPM: 1 } } });
    // The three categories, the two forms and the graphics state.
    expect(charged).toBe(6 * VALUE_WEIGHT);
  });

  it('writes one object, with its changed categories as objects, for copies that change one dictionary alike in any order, and charges it once', () => {
    const source = resources();
    const alike = [
      copyOf(source, { forms: [named('F', 60), named('G', 61)] }),
      copyOf(source, { forms: [named('G', 61), named('F', 60)] }),
      copyOf(source, { forms: [named('F', 60), named('G', 61)] }),
    ];
    const { document, values, charged } = written(alike);
    const [first] = values;
    expect(first?.kind).toBe('reference');
    expect(values).toStrictEqual([first, first, first]);
    const object = first?.kind === 'reference' ? document.get(first) : undefined;
    expect(object?.kind === 'dictionary' ? object.entries.get(pdfName('XObject').bytes)?.kind : undefined).toBe('reference');
    expect(plain(document, first)).toStrictEqual({ XObject: { F: 60, G: 61 }, Font: { T: 52 }, ExtGState: { S: { OPM: 1 } } });
    expect(charged).toBe(5 * VALUE_WEIGHT);
  });

  it('shares an object between two readings of one dictionary, and between none of two dictionaries', () => {
    const [shared, , other] = written([
      copyOf(resources(), { identity: 'page 1', overprint: OVERPRINT }),
      copyOf(resources(), { identity: 'page 1', overprint: OVERPRINT }),
      copyOf(resources(), { identity: 'page 2', overprint: OVERPRINT }),
    ]).values;
    expect([shared?.kind, other?.kind]).toStrictEqual(['reference', 'dictionary']);
  });

  it('keeps copies apart whose names, forms or overprint states differ', () => {
    const source = resources();
    const { document, values } = written([
      copyOf(source, { forms: [named('F', 60)] }),
      copyOf(source, { forms: [named('G', 60)] }),
      copyOf(source, { forms: [named('F', 61)] }),
      copyOf(source, { forms: [named('F', 60)], overprint: OVERPRINT }),
      copyOf(source),
    ]);
    const Font = { T: 52 };
    const ExtGState = { S: { OPM: 1 } };
    expect(values.map(value => plain(document, value))).toStrictEqual([
      { Font, ExtGState, XObject: { F: 60, G: 51 } },
      { Font, ExtGState, XObject: { F: 50, G: 60 } },
      { Font, ExtGState, XObject: { F: 61, G: 51 } },
      { Font, ExtGState: states, XObject: { F: 60, G: 51 } },
      { Font, ExtGState, XObject: { F: 50, G: 51 } },
    ]);
  });

  it('gives each copy that adds an image XObject a dictionary of its own', () => {
    const image = { name: 'PWIM0', replacement: '', width: 1, height: 1, bits: 8, data: new Uint8Array(), asXObject: true };
    const source = resources();
    const { document, values, charged } = written([copyOf(source, { images: [image] }), copyOf(source, { images: [image] })]);
    expect(values.map(value => value.kind)).toStrictEqual(['dictionary', 'dictionary']);
    expect(plain(document, values[1])).toStrictEqual({ XObject: { F: 50, G: 51, PWIM0: 'stream' }, Font: { T: 52 }, ExtGState: { S: { OPM: 1 } } });
    expect(charged).toBe(2 * 5 * VALUE_WEIGHT);
  });
});

import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ValidationError } from '../error/validationError.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { CategoryItems, CategoryWalk } from './categoryItems.ts';
import { convertToCmyk } from './convertToCmyk.ts';

const XOBJECT = pdfName('XObject').bytes;
const PATTERN = pdfName('Pattern').bytes;

const loaded = (resources: string, objects: ReadonlyArray<TestObject>) => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 9 9]>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources<<${resources}>>/Contents 4 0 R>>` },
          { number: 4, body: streamBody('', '') },
          ...objects,
        ],
      },
    ]).bytes,
  );
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('The document has no internals.');
  }
  return { document, internals };
};

// The objects of a document whose object 10 is a category, parsed already, so that only going through it is charged.
const objectsOf = (): DocumentInternals['objects'] => {
  const { objects } = loaded('', [{ number: 10, body: '<</A 20 0 R/B 21 0 R/C 22 0 R>>' }]).internals;
  inOperation(() => objects.deref(pdfReference(10, 0)));
  return objects;
};

const resourcesOf = (entries: Readonly<Record<string, PdfDirectObject>>): PdfDictionaryEntries =>
  new PdfDictionaryEntries(Object.entries(entries).map(([name, value]) => [pdfName(name).bytes, value]));

const numbered = (value: PdfDirectObject): number | undefined => (value.kind === 'reference' && value.objectNumber !== 21 ? value.objectNumber : undefined);

// What `run` returns, with the entries it was charged for.
const charged = <Result>(run: () => Result): readonly [Result, number] => {
  const before = currentMeter().used;
  const result = run();
  return [result, (currentMeter().used - before) / 128];
};

describe('CategoryWalk', () => {
  it('gives the entries of an indirect category once for each category it is named as, and those of a direct one each time', () => {
    const objects = objectsOf();
    const direct = resourcesOf({ XObject: { kind: 'dictionary', entries: resourcesOf({ D: pdfReference(23, 0) }) } });
    const steps = inOperation(() => {
      const walk = new CategoryWalk(objects);
      const step = (resources: PdfDictionaryEntries, key: Uint8Array) =>
        charged(() => [...walk.entries(resources, key)].map(([, value]) => (value.kind === 'reference' ? value.objectNumber : undefined)));
      const shared = (): PdfDictionaryEntries => resourcesOf({ XObject: pdfReference(10, 0), Pattern: pdfReference(10, 0) });
      return [
        step(shared(), XOBJECT),
        step(shared(), XOBJECT),
        step(shared(), PATTERN),
        step(direct, XOBJECT),
        step(direct, XOBJECT),
        step(resourcesOf({}), XOBJECT),
      ];
    });
    expect(steps).toStrictEqual([
      [[20, 21, 22], 3],
      [[], 0],
      [[20, 21, 22], 3],
      [[23], 1],
      [[23], 1],
      [[], 0],
    ]);
  });

  it('goes on after the entry a loop is at when the category is met again inside it', () => {
    const objects = objectsOf();
    const met = inOperation(() => {
      const walk = new CategoryWalk(objects);
      const order: Array<string> = [];
      const visit = (depth: number): void => {
        for (const [name] of walk.entries(resourcesOf({ XObject: pdfReference(10, 0) }), XOBJECT)) {
          order.push(`${String(depth)}${String.fromCodePoint(...name)}`);
          visit(depth + 1);
        }
      };
      visit(0);
      return order;
    });
    expect(met).toStrictEqual(['0A', '1B', '2C']);
  });
});

const directSpaces = (): PdfDirectObject => ({ kind: 'dictionary', entries: resourcesOf({}) });

describe('CategoryItems', () => {
  it('searches an indirect category once and gives its items once for each ColorSpace category', () => {
    const objects = objectsOf();
    const steps = inOperation(() => {
      const items = new CategoryItems(objects, XOBJECT, numbered);
      const step = (entries: Readonly<Record<string, PdfDirectObject>>) => charged(() => items.take(resourcesOf({ XObject: pdfReference(10, 0), ...entries })));
      return [
        step({}),
        step({}),
        step({ ColorSpace: pdfReference(11, 0) }),
        step({ ColorSpace: pdfReference(12, 0) }),
        step({ ColorSpace: pdfReference(11, 0) }),
        step({ ColorSpace: directSpaces() }),
        step({ ColorSpace: directSpaces() }),
      ];
    });
    expect(steps).toStrictEqual([
      [[20, 22], 3],
      [[], 0],
      [[20, 22], 2],
      [[20, 22], 2],
      [[], 0],
      [[20, 22], 2],
      [[20, 22], 2],
    ]);
  });

  it('searches a direct category each time', () => {
    const objects = objectsOf();
    const resources = resourcesOf({ XObject: { kind: 'dictionary', entries: resourcesOf({ A: pdfReference(20, 0), B: pdfReference(21, 0) }) } });
    const steps = inOperation(() => {
      const items = new CategoryItems(objects, XOBJECT, numbered);
      return [charged(() => items.take(resources)), charged(() => items.take(resources))];
    });
    expect(steps).toStrictEqual([
      [[20], 2],
      [[20], 2],
    ]);
  });
});

const calibrated = (white: string): string => `<</CS[/CalRGB<</WhitePoint[${white}]>>]>>`;

describe('convertToCmyk of resource dictionaries that share categories', () => {
  const options = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } };

  // How often a conversion looks up each object numbered from 20 to 24, one in each category that `count` forms share.
  const lookups = (count: number): ReadonlyArray<number> => {
    const categories = '/XObject 10 0 R/Pattern 11 0 R/Font 12 0 R/Shading 13 0 R/ColorSpace 14 0 R';
    const forms = Array.from({ length: count }, (_, index) => ({
      number: 30 + index,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<${categories}>>`, ''),
    }));
    const { document, internals } = loaded(categories, [
      { number: 10, body: `<<${forms.map(({ number }) => `/X${String(number)} ${String(number)} 0 R`).join('')}/A 20 0 R>>` },
      ...[11, 12, 13, 14].map(number => ({ number, body: `<</A ${String(number + 10)} 0 R>>` })),
      ...[20, 21, 22, 23].map(number => ({ number, body: '<<>>' })),
      { number: 24, body: '/DeviceCMYK' },
      ...forms,
    ]);
    const deref = vi.spyOn(internals.objects, 'deref');
    convertToCmyk(document, options);
    return [20, 21, 22, 23, 24].map(number => deref.mock.calls.filter(([value]) => value?.kind === 'reference' && value.objectNumber === number).length);
  };

  it('looks up what a shared category names as often however many dictionaries share it', () => {
    const two = lookups(2);
    expect(two.every(count => count > 0)).toBe(true);
    expect(lookups(5)).toStrictEqual(two);
  });

  // The images converted where a page and a form share the category of an image in a colour space each defines, the form's with this white point.
  const convert = (white: string) =>
    convertToCmyk(
      loaded('/XObject 10 0 R/ColorSpace 11 0 R', [
        { number: 10, body: '<</A 20 0 R/B 30 0 R>>' },
        { number: 11, body: calibrated('0.9505 1 1.089') },
        { number: 12, body: calibrated(white) },
        { number: 20, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/CS', 'abc') },
        { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</XObject 10 0 R/ColorSpace 12 0 R>>', '') },
      ]).document,
      options,
    ).images.converted;

  it('reads an image of a shared category in the colour spaces of each dictionary that names it', () => {
    expect(convert('0.9505 1 1.089')).toBe(1);
    const conflicting = () => convert('0.9642 1 0.8249');
    expect(conflicting).toThrow(ValidationError);
    expect(conflicting).toThrow(expect.objectContaining({ reason: 'color-space' }));
  });
});

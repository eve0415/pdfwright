import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfFunction } from '../function/pdfFunction.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { createColorTransform } from '../color/createColorTransform.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { decodedData as decodedDataRaw } from '../filter/readStream.ts';
import { pdfFunctionReader } from '../function/pdfFunction.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { pdfInteger, pdfName, pdfReference, pdfString } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { convertSpotSpaces as convertSpotSpacesRaw } from './convertSpots.ts';
import { convertToCmyk } from './convertToCmyk.ts';

const convertSpotSpaces = inOperationOf(convertSpotSpacesRaw);
const decodedData = inOperationOf(decodedDataRaw);

const source = parseIccProfile(srgbBytes);
const destination = parseIccProfile(fograBytes);
const rgbTransform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });

const SEPARATION_A = '[/Separation/A/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]';
const SEPARATION_B = '[/Separation/B/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>]';
const RGB_TINT = { number: 6, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ pop 1 exch sub dup dup }') };
const CMYK_TINT = { number: 6, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{ pop 0 0 0 }') };

const deviceNDocument = (resources: string, objects: ReadonlyArray<TestObject>, content = '/CS2 cs 1 0 scn 0 0 10 10 re f'): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<<${resources}>>>>` },
          { number: 4, body: streamBody('', content) },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

const cmykOf = (...rgb: ReadonlyArray<number>): Float64Array => {
  const output = new Float64Array(4);
  rgbTransform.convert(Float64Array.from(rgb), output);
  return output;
};

const close = (actual: ReadonlyArray<number>, expected: Float64Array): boolean =>
  actual.length === expected.length && actual.every((value, index) => Math.abs(value - (expected[index] ?? Number.NaN)) <= 0.005);

const functionOf = (document: LoadedDocument, value: PdfDirectObject | undefined): PdfFunction => {
  const internals = internalsOf(document);
  if (value === undefined || internals === undefined) {
    throw new Error('function is missing');
  }
  const resolve = (item: PdfDirectObject): PdfObject => {
    const object = item.kind === 'reference' ? document.get(item) : item;
    if (object.kind !== 'stream') {
      return object;
    }
    const data = decodedData(internals, object);
    if (typeof data === 'string') {
      throw new TypeError(data);
    }
    return { kind: 'stream', dictionary: object.dictionary, data };
  };
  return pdfFunctionReader(resolve)(resolve(value));
};

const pageSpace = (document: LoadedDocument, name: string, page = 0): ReadonlyArray<PdfDirectObject> => {
  const spaces = inOperation(() => internalsOf(document)?.objects.deref(document.page(page).resources().get(pdfName('ColorSpace').bytes)));
  const value = spaces?.kind === 'dictionary' ? inOperation(() => internalsOf(document)?.objects.deref(spaces.entries.get(pdfName(name).bytes))) : undefined;
  if (value?.kind !== 'array') {
    throw new Error(`${name} is missing`);
  }
  return value.items;
};

describe('DeviceN tint transforms', () => {
  const tint = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>';
  const withTint = (family: string, functionType: string, range = '') =>
    deviceNDocument(
      `/ColorSpace<</CS2[${family}/DeviceRGB 6 0 R]>>`,
      [
        { number: 6, body: `<</FunctionType ${functionType}${range}/Domain[0 1]/Functions[${tint}]/Bounds[]/Encode[0 1]>>` },
        { number: 7, body: '3' },
      ],
      '',
    );
  const options = { sourceRgbProfile: source, outputProfile: destination };

  it.each(['3', '7 0 R'])('refuses a one-colorant DeviceN stitching function of type %s as unsupported', functionType => {
    const run = () => convertSpotSpaces(withTint('/DeviceN[/A]', functionType), options);
    expect(run).toThrow(UnsupportedFeatureError);
    expect(run).toThrow(expect.objectContaining({ reason: 'device-n-stitching' }));
  });

  it('rejects a one-input stitching function for a two-colorant DeviceN as invalid', () => {
    const document = withTint('/DeviceN[/A/B]', '3');
    const run = () => convertSpotSpaces(document, options);
    expect(run).toThrow(ValidationError);
    expect(run).toThrow(expect.objectContaining({ reason: 'color-space' }));
  });

  it.each(['3', '7 0 R'])('converts the same stitching function of type %s for a Separation', functionType => {
    const document = withTint('/Separation/A', functionType);
    convertSpotSpaces(document, options);
    const [family, name, alternate, stitching] = pageSpace(document, 'CS2');
    expect([family, name, alternate]).toStrictEqual([pdfName('Separation'), pdfName('A'), pdfName('DeviceCMYK')]);
    const evaluate = functionOf(document, stitching);
    expect([close(evaluate([0]), cmykOf(1, 1, 1)), close(evaluate([1]), cmykOf(1, 0, 0))]).toStrictEqual([true, true]);
    // ISO 32000-1:2008, 7.10.4: a stitching function stays one, so that a step at one of its bounds stays where it is.
    const written = stitching?.kind === 'reference' ? document.get(stitching) : undefined;
    expect(written?.kind === 'dictionary' ? written.entries.get(pdfName('Functions').bytes)?.kind : written?.kind).toBe('array');
  });

  // ISO 32000-1:2008, 7.10.1 and 7.10.4.
  it('clips the colours of a Separation to the Range of its stitching function', () => {
    const document = withTint('/Separation/A', '3', '/Range[0 .5 .2 1 0 1]');
    convertSpotSpaces(document, options);
    const evaluate = functionOf(document, pageSpace(document, 'CS2')[3]);
    expect([close(evaluate([0]), cmykOf(0.5, 1, 1)), close(evaluate([1]), cmykOf(0.5, 0.2, 0))]).toStrictEqual([true, true]);
  });
});

const colorantsOf = (document: LoadedDocument, items: ReadonlyArray<PdfDirectObject>): PdfObject | undefined => {
  const internals = internalsOf(document);
  const attributes = inOperation(() => internals?.objects.deref(items.at(4)));
  return attributes?.kind === 'dictionary' ? inOperation(() => internals?.objects.deref(attributes.entries.get(pdfName('Colorants').bytes))) : undefined;
};

const colorant = (document: LoadedDocument, items: ReadonlyArray<PdfDirectObject>, name: string): ReadonlyArray<PdfDirectObject> => {
  const colorants = colorantsOf(document, items);
  const space =
    colorants?.kind === 'dictionary' ? inOperation(() => internalsOf(document)?.objects.deref(colorants.entries.get(pdfName(name).bytes))) : undefined;
  if (space?.kind !== 'array') {
    throw new Error(`Colorants ${name} is missing`);
  }
  return space.items;
};

const expectConvertedA = (document: LoadedDocument, items: ReadonlyArray<PdfDirectObject>): void => {
  const space = colorant(document, items, 'A');
  const tint = functionOf(document, space.at(3));
  expect(space.slice(0, 3)).toStrictEqual([pdfName('Separation'), pdfName('A'), pdfName('DeviceCMYK')]);
  expect([close(tint([0]), cmykOf(1, 1, 1)), close(tint([1]), cmykOf(1, 0, 0))]).toStrictEqual([true, true]);
};

// ISO 32000-1:2008, 8.6.6.5, Table 71: each Colorants entry is a Separation colour space for one of the DeviceN colorants.
describe('DeviceN Colorants', () => {
  it('converts an RGB Colorants entry of an RGB DeviceN and keeps a CMYK one', () => {
    const space = `[/DeviceN[/A/B]/DeviceRGB 6 0 R<</Colorants<</A ${SEPARATION_A}/B ${SEPARATION_B}>>>>]`;
    const document = deviceNDocument(`/ColorSpace<</CS2${space}>>`, [RGB_TINT]);
    const report = convertSpotSpaces(document, { sourceRgbProfile: source, outputProfile: destination });
    const items = pageSpace(document, 'CS2');
    expect({ deviceN: report.deviceN, separations: report.separations }).toStrictEqual({ deviceN: 1, separations: 1 });
    expect(items.at(2)).toStrictEqual(pdfName('DeviceCMYK'));
    expectConvertedA(document, items);
    const original = deviceNDocument(`/ColorSpace<</CS2${space}>>`, [RGB_TINT]);
    expect(colorant(document, items, 'B')).toStrictEqual(colorant(original, pageSpace(original, 'CS2'), 'B'));
  });

  it('converts an RGB Colorants entry of a DeviceN whose own alternate is already CMYK', () => {
    const document = deviceNDocument(`/ColorSpace<</CS2[/DeviceN[/A/B]/DeviceCMYK 6 0 R<</Colorants<</A ${SEPARATION_A}>>>>]>>`, [CMYK_TINT]);
    const report = convertSpotSpaces(document, { sourceRgbProfile: source, outputProfile: destination });
    const items = pageSpace(document, 'CS2');
    expect({ deviceN: report.deviceN, separations: report.separations }).toStrictEqual({ deviceN: 0, separations: 1 });
    expect(items.slice(2, 4)).toStrictEqual([pdfName('DeviceCMYK'), pdfReference(6, 0)]);
    expectConvertedA(document, items);
  });

  it.each([
    { family: 'Separation', space: SEPARATION_B },
    { family: 'DeviceN', space: '[/DeviceN[/A/B]/DeviceCMYK 6 0 R]' },
  ])('leaves a resource name that names a $family space needing no conversion', ({ space }) => {
    const document = deviceNDocument(`/ColorSpace<</CS2/Other/Other${space}>>`, [CMYK_TINT]);
    const report = convertSpotSpaces(document, { sourceRgbProfile: source, outputProfile: destination });
    expect({ deviceN: report.deviceN, separations: report.separations }).toStrictEqual({ deviceN: 0, separations: 0 });
  });

  it('converts a Colorants entry reached through an indirect attributes and Colorants dictionary', () => {
    const document = deviceNDocument('/ColorSpace<</CS2[/DeviceN[/A/B]/DeviceRGB 6 0 R 7 0 R]>>', [
      RGB_TINT,
      { number: 7, body: '<</Colorants 8 0 R>>' },
      { number: 8, body: '<</A 9 0 R>>' },
      { number: 9, body: SEPARATION_A },
    ]);
    expect(convertSpotSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).separations).toBe(1);
    expectConvertedA(document, pageSpace(document, 'CS2'));
  });

  it.each([
    { entry: 'an indirect null', objects: [{ number: 9, body: 'null' }] },
    { entry: 'a reference to a missing object', objects: [] },
  ])('skips a Colorants entry that is $entry and converts its sibling', ({ objects }) => {
    // ISO 32000-1:2008, 7.3.7: a dictionary entry whose value is null is treated as if it were absent, and 7.3.10 reads a reference to a missing object as null.
    const space = `[/DeviceN[/A/B]/DeviceCMYK 6 0 R<</Colorants<</B 9 0 R/A ${SEPARATION_A}>>>>]`;
    const document = deviceNDocument(`/ColorSpace<</CS2${space}>>`, [CMYK_TINT, ...objects]);
    expect(convertSpotSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).separations).toBe(1);
    const items = pageSpace(document, 'CS2');
    expectConvertedA(document, items);
    const colorants = colorantsOf(document, items);
    expect(colorants?.kind === 'dictionary' ? colorants.entries.get(pdfName('B').bytes) : undefined).toStrictEqual(pdfReference(9, 0));
  });

  it('converts a Colorants entry of a DeviceN image colour space', () => {
    const document = deviceNDocument(
      '/XObject<</Im 5 0 R>>',
      [
        {
          number: 5,
          body: streamBody(
            `/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/DeviceN[/A]/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>><</Colorants<</A ${SEPARATION_A}>>>>]`,
            String.fromCodePoint(128),
          ),
        },
      ],
      '/Im Do',
    );
    expect(convertSpotSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).separations).toBe(1);
    const image = document.get(pdfReference(5, 0));
    const space = image.kind === 'stream' ? image.dictionary.get(pdfName('ColorSpace').bytes) : undefined;
    expectConvertedA(document, space?.kind === 'array' ? space.items : []);
  });

  it('converts a DeviceN Colorants entry when the whole document is converted and saved', () => {
    const document = deviceNDocument(
      `/ColorSpace<</CS2[/DeviceN[/A]/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>><</Colorants<</A ${SEPARATION_A}>>>>]>>`,
      [],
      '/CS2 cs 1 scn 0 0 10 10 re f',
    );
    const report = convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
    const reloaded = loadDocument(document.save().toBytes());
    expect(report.spots.separations).toBe(1);
    expectConvertedA(reloaded, pageSpace(reloaded, 'CS2'));
  });
});

const SPOT_OPTIONS = { sourceRgbProfile: source, outputProfile: destination };
const SHARED = { number: 7, body: `[/DeviceN[/A/B]/DeviceRGB 6 0 R<</Colorants<</A ${SEPARATION_A}>>>>]` };
const sharedNames = (count: number): string => `/ColorSpace<<${Array.from({ length: count }, (_, index) => `/N${String(index)} 7 0 R`).join('')}>>`;
const spaceOf = (document: LoadedDocument, name: string): PdfDirectObject | undefined => {
  const spaces = document.page(0).resources().get(pdfName('ColorSpace').bytes);
  return spaces?.kind === 'dictionary' ? spaces.entries.get(pdfName(name).bytes) : undefined;
};

// What converting the spot spaces of a page with `count` names for the shared space charges.
const chargedNames = (count: number): number => {
  const document = deviceNDocument(sharedNames(count), [RGB_TINT, SHARED], '');
  return inOperation(() => {
    convertSpotSpacesRaw(document, SPOT_OPTIONS);
    return currentMeter().used;
  });
};

describe('a spot space that several names reach', () => {
  it('is written once for its names and the images in it, and counted for each', () => {
    const image = { number: 5, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace 7 0 R', 'ab') };
    const document = deviceNDocument(`${sharedNames(2)}/XObject<</Im 5 0 R>>`, [RGB_TINT, SHARED, image], '/Im Do');
    const report = convertSpotSpaces(document, SPOT_OPTIONS);
    const written = document.get(pdfReference(5, 0));
    const shared = written.kind === 'stream' ? written.dictionary.get(pdfName('ColorSpace').bytes) : undefined;
    expect(shared?.kind).toBe('reference');
    expect([spaceOf(document, 'N0'), spaceOf(document, 'N1')]).toStrictEqual([shared, shared]);
    expect([report.deviceN, report.separations]).toStrictEqual([3, 3]);
    expect(pageSpace(document, 'N0').at(2)).toStrictEqual(pdfName('DeviceCMYK'));
    expectConvertedA(document, pageSpace(document, 'N0'));
  });

  it('is sampled once however many names reach it', () => {
    // A grid of 17 by 17 samples (ISO 32000-1:2008, 7.10.2).
    const sampling = 17 * 17 * VALUE_WEIGHT;
    const [one, five] = [chargedNames(1), chargedNames(5)];
    expect([one > sampling, five - one < sampling]).toStrictEqual([true, true]);
  });

  it('is converted for each alternate that DeviceRGB stands for where a name reaches it', () => {
    const calibrated = '/DefaultRGB[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[2.2 1 1]>>]';
    const form = {
      number: 5,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</ColorSpace<</N0 7 0 R${calibrated}>>>>`, '/N0 cs 1 0 scn 0 0 10 10 re f'),
    };
    const document = deviceNDocument(`${sharedNames(1)}/XObject<</Fm 5 0 R>>`, [RGB_TINT, SHARED, form], '/Fm Do');
    convertSpotSpaces(document, SPOT_OPTIONS);
    const written = document.get(pdfReference(5, 0));
    const resources = written.kind === 'stream' ? written.dictionary.get(pdfName('Resources').bytes) : undefined;
    const spaces = resources?.kind === 'dictionary' ? resources.entries.get(pdfName('ColorSpace').bytes) : undefined;
    const inForm = spaces?.kind === 'dictionary' ? spaces.entries.get(pdfName('N0').bytes) : undefined;
    const formSpace = inForm?.kind === 'reference' ? document.get(inForm) : undefined;
    const tints = [pageSpace(document, 'N0').at(3), formSpace?.kind === 'array' ? formSpace.items.at(3) : undefined];
    const [onPage, onForm] = tints.map(tint => functionOf(document, tint)([0.5, 0]));
    expect(close(onPage ?? [], cmykOf(0.5, 0.5, 0.5))).toBe(true);
    expect(onForm).toHaveLength(4);
    expect(close(onForm ?? [], cmykOf(0.5, 0.5, 0.5))).toBe(false);
  });
});

const itemsOf = (document: LoadedDocument, value: PdfDirectObject | undefined): ReadonlyArray<PdfDirectObject> => {
  const found = value?.kind === 'reference' ? document.get(value) : value;
  return found?.kind === 'array' ? found.items : [];
};
const spotImage = (space: string): TestObject => ({
  number: 5,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace ${space}`, '\u0001'),
});

// ISO 32000-1:2008, 8.6.6.3: the base of an Indexed space can be a Separation or DeviceN space, whose tints the lookup holds.
describe('a spot space that an Indexed space has as its base', () => {
  const INDEXED = `[/Indexed ${SEPARATION_A} 1<00FF>]`;
  const LOOKUP = [pdfInteger(1), pdfString(Uint8Array.of(0, 255), 'hex')];
  const expectConverted = (document: LoadedDocument, value: PdfDirectObject | undefined): void => {
    const [family, base, ...lookup] = itemsOf(document, value);
    const [separation, name, alternate, tint] = itemsOf(document, base);
    expect([family, separation, name, alternate, lookup]).toStrictEqual([
      pdfName('Indexed'),
      pdfName('Separation'),
      pdfName('A'),
      pdfName('DeviceCMYK'),
      LOOKUP,
    ]);
    expect(close(functionOf(document, tint)([1]), cmykOf(1, 0, 0))).toBe(true);
  };

  it('is converted in a resource, under a Pattern space and in an image, and its lookup kept', () => {
    const document = deviceNDocument(
      `/ColorSpace<</I ${INDEXED}/P[/Pattern 8 0 R]>>/XObject<</Im 5 0 R>>`,
      [spotImage(INDEXED), { number: 8, body: INDEXED }],
      '',
    );
    expect(convertSpotSpaces(document, SPOT_OPTIONS)).toStrictEqual({ separations: 3, deviceN: 0, approximations: [] });
    expectConverted(document, spaceOf(document, 'I'));
    const [pattern, underlying] = itemsOf(document, spaceOf(document, 'P'));
    expect(pattern).toStrictEqual(pdfName('Pattern'));
    expectConverted(document, underlying);
    const written = document.get(pdfReference(5, 0));
    expectConverted(document, written.kind === 'stream' ? written.dictionary.get(pdfName('ColorSpace').bytes) : undefined);
  });

  it('is written once with the Indexed space for all the names and images that reach that one', () => {
    const document = deviceNDocument('/ColorSpace<</I 8 0 R/J 8 0 R>>/XObject<</Im 5 0 R>>', [spotImage('8 0 R'), { number: 8, body: INDEXED }], '');
    convertSpotSpaces(document, SPOT_OPTIONS);
    const written = document.get(pdfReference(5, 0));
    const shared = written.kind === 'stream' ? written.dictionary.get(pdfName('ColorSpace').bytes) : undefined;
    expect(shared?.kind).toBe('reference');
    expect([spaceOf(document, 'I'), spaceOf(document, 'J')]).toStrictEqual([shared, shared]);
    expectConverted(document, shared);
  });
});

const namedSeparation = (name: string, green: string): string =>
  `/${name}[/Separation/${name}/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 ${green} 0]/N 1>>]`;

describe('a tint transform written directly in the Resources of several pages', () => {
  const SPACES = `<</ColorSpace<<${namedSeparation('A', '0')}${namedSeparation('B', '0.5')}>>>>`;
  const pages = (count: number, resources: string): LoadedDocument => {
    const numbers = Array.from({ length: count }, (_, index) => 5 + index);
    return loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: `<</Type/Pages/Kids[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(count)}>>` },
            { number: 3, body: SPACES },
            { number: 4, body: streamBody('', '/A cs 1 scn 0 0 10 10 re f') },
            ...numbers.map(number => ({ number, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources ${resources}>>` })),
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
  };

  // The passes before this one can give each page a copy of the Resources its file shares. The report counts the spaces of each resource dictionary once.
  it.each([
    { holder: 'one Resources object', resources: '3 0 R', separations: 2 },
    { holder: 'Resources of each page alike', resources: SPACES, separations: 4 },
  ])('is sampled and written once for $holder', ({ resources, separations }) => {
    const document = pages(2, resources);
    expect(convertSpotSpaces(document, SPOT_OPTIONS).separations).toBe(separations);
    const [first, second] = [0, 1].map(page => ['A', 'B'].map(name => pageSpace(document, name, page).at(3)));
    expect(second).toStrictEqual(first);
    const colors = (first ?? []).map(tint => functionOf(document, tint)([1]));
    expect([close(colors[0] ?? [], cmykOf(1, 0, 0)), close(colors[1] ?? [], cmykOf(1, 0.5, 0))]).toStrictEqual([true, true]);
    const charged = (count: number): number => {
      const measured = pages(count, resources);
      return inOperation(() => {
        convertSpotSpacesRaw(measured, SPOT_OPTIONS);
        return currentMeter().used;
      });
    };
    // A one-colorant tint is sampled at 256 points or more.
    expect(charged(2) - charged(1)).toBeLessThan(256 * VALUE_WEIGHT);
  });
});

describe('tint transforms outside ISO 32000-1:2008, 7.10', () => {
  const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } };
  // A Separation with an RGB alternate whose tint transform is object 6: itself the function given, or a stitching function whose first subfunction it is.
  const LINEAR: TestObject = { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>' };
  const separation = (tint: string, nested: boolean): LoadedDocument =>
    deviceNDocument(
      '/ColorSpace<</CS2[/Separation/A/DeviceRGB 6 0 R]>>',
      [
        ...(nested
          ? [
              { number: 6, body: '<</FunctionType 3/Domain[0 1]/Functions[7 0 R 8 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
              { number: 7, body: tint },
            ]
          : [{ number: 6, body: tint }]),
        LINEAR,
      ],
      '/CS2 cs 0.25 scn 0 0 10 10 re f',
    );

  it.each([false, true])('converts a stitching function whose Bounds are not inside its Domain in increasing order, nested: %s', nested => {
    // 7.10.4 has Domain0 < Bounds0; Ghostscript 10.05.1 and Poppler 25.03 draw such a function.
    const document = separation('<</FunctionType 3/Domain[0 1]/Functions[8 0 R 8 0 R]/Bounds[0]/Encode[0 1 0 1]>>', nested);
    expect(convertToCmyk(document, OPTIONS).spots.separations).toBe(1);
  });

  it.each([false, true])('refuses a calculator tint transform with braces if and ifelse do not take, as renderers do, nested: %s', nested => {
    // 7.10.5.1: braces delimit only the expressions of if and ifelse; Ghostscript and Poppler draw nothing in such a space.
    const document = separation(streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{ dup dup { 0 } pop }'), nested);
    expect(() => convertToCmyk(document, OPTIONS)).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'calculator-syntax' }));
  });
});

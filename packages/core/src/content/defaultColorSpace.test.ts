import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { dictionaryOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { serializeValue } from '../serialize/serializeObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { colorSpaceFamily, componentCount, componentRanges, DefaultColorSpaces, IndexedPalettes } from './defaultColorSpace.ts';

// Object 100 is a page resource dictionary whose ColorSpace entry names spaces S0 to S9 and the defaults for DeviceGray and DeviceRGB, not DeviceCMYK.
const SPACES: ReadonlyArray<TestObject> = [
  {
    number: 100,
    body: [
      '<</ColorSpace<<',
      '/DefaultGray 101 0 R',
      '/DefaultRGB[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]',
      '/S0[/Indexed/DeviceGray 1<00FF>]',
      '/S1[/Pattern/DeviceRGB]',
      '/S2[/Separation/Spot/DeviceGray 102 0 R]',
      '/S3[/Indexed/DeviceCMYK 1<0000000000000000>]',
      '/S4[/Indexed/DeviceRGB 1<000000FF8000>]',
      '/S5[/Indexed/DeviceRGB 1<0000000080FF>]',
      '/S6[/Indexed[/Lab<</WhitePoint[0.9505 1 1.089]/Range[-50 50 -20 80]>>]0<00FF80>]',
      '/S7[/Indexed 101 0 R 1 103 0 R]',
      '/S8[/Indexed/DeviceRGB 1<000000FF80>]',
      '/S9[/ICCBased 104 0 R]',
      `/S10[/Indexed/DeviceGray 256<${'FF'.repeat(257)}>]`,
      '/S11[/Indexed/DeviceGray 1.0<FF00>]',
      '/S12[/DeviceGray]',
      '/S13[/Indexed[/DeviceRGB]0<FF0000>]',
      '/S14[/DeviceGray 0]',
      '>>>>',
    ].join(''),
  },
  { number: 101, body: '[/Separation/Spot/DeviceCMYK 102 0 R]' },
  { number: 102, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>' },
  { number: 103, body: streamBody('', '\u0000\u00c0') },
  { number: 104, body: streamBody('/N 3/Range[0 1 -0.5 0.5 0 2]', '') },
];

interface Fixture {
  readonly document: DocumentInternals;
  readonly resources: PdfDictionaryEntries | undefined;
  readonly space: (name: string) => PdfObject | undefined;
  readonly read: (value: PdfObject | undefined) => PdfObject | undefined;
}

const fixture = (): Fixture => {
  const document = textPdf({ pages: [{ content: '' }], objects: SPACES });
  const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
  const resources = dictionaryOf(read(pdfReference(100, 0)));
  const spaces = dictionaryOf(resources?.get(pdfName('ColorSpace').bytes));
  return { document, resources, read, space: name => read(spaces?.get(pdfName(name).bytes)) };
};

// A test body run inside an operation, as a public entry point runs these.
const inside =
  (body: () => void): (() => void) =>
  () => {
    inOperation(body);
  };

// Looks indexes up in the named spaces through one set of palettes, so that palettes kept for one space and read for another would show.
const palettes = (): ((name: string, index: number) => ReadonlyArray<number> | undefined) => {
  const { document, read, space } = fixture();
  const shared = new IndexedPalettes(document, read);
  return (name, index) => shared.lookup(space(name), index);
};

// A colour space as PDF syntax, with references kept as written.
const written = (space: PdfObject | undefined): string => (space === undefined ? 'undefined' : latin1Text(serializeValue(space, { fractionDigits: 5 })));

describe('default colour spaces', () => {
  it(
    'replaces a device space a paint uses, the base of an Indexed space and the underlying space of a Pattern space, from the current resources',
    inside(() => {
      const { resources, space, read } = fixture();
      const defaults = new DefaultColorSpaces(read);
      const painted = (value: PdfObject | undefined): string => {
        const used = defaults.painted(value, resources);
        return `${written(used)} ${String(used !== value)}`;
      };
      // ISO 32000-1:2008, 8.6.5.6: "If such an entry is present, its value shall be used as the colour space for the operation currently being performed", also for "The underlying colour space of a Pattern colour space" and "The base colour space of an Indexed colour space".
      expect(
        [pdfName('DeviceGray'), pdfName('DeviceRGB'), pdfName('DeviceCMYK'), space('S0'), space('S1'), space('S2'), space('S3'), space('S7')].map(value =>
          painted(value),
        ),
      ).toStrictEqual([
        '[/Separation /Spot /DeviceCMYK 102 0 R] true',
        '[/CalRGB <</WhitePoint[0.9505 1 1.089]>>] true',
        '/DeviceCMYK false',
        '[/Indexed 101 0 R 1 <00FF>] true',
        '[/Pattern [/CalRGB <</WhitePoint[0.9505 1 1.089]>>]] true',
        // 8.6.5.6 replaces an alternate space "only if the alternate colour space is actually selected", which a paint does not decide.
        '[/Separation /Spot /DeviceGray 102 0 R] false',
        '[/Indexed /DeviceCMYK 1 <0000000000000000>] false',
        '[/Indexed 101 0 R 1 103 0 R] false',
      ]);
    }),
  );

  it(
    'replaces an alternate space when asked to, and nothing without resources or a ColorSpace entry',
    inside(() => {
      const { resources, read, space } = fixture();
      const defaults = new DefaultColorSpaces(read);
      expect([
        written(defaults.device(pdfName('DeviceGray'), resources)),
        written(defaults.device(space('S0'), resources)),
        written(defaults.painted(pdfName('DeviceGray'), undefined)),
        written(defaults.painted(space('S0'), new PdfDictionaryEntries())),
      ]).toStrictEqual(['[/Separation /Spot /DeviceCMYK 102 0 R]', '[/Indexed /DeviceGray 1 <00FF>]', '/DeviceGray', '[/Indexed /DeviceGray 1 <00FF>]']);
    }),
  );

  it(
    'replaces a device space written as an array of its name alone (8.6.3) as it does the name, and no longer array',
    inside(() => {
      const { resources, read, space } = fixture();
      const defaults = new DefaultColorSpaces(read);
      expect([
        written(defaults.painted(space('S12'), resources)),
        written(defaults.device(space('S12'), resources)),
        written(defaults.painted(space('S13'), resources)),
        written(defaults.painted(space('S14'), resources)),
      ]).toStrictEqual([
        '[/Separation /Spot /DeviceCMYK 102 0 R]',
        '[/Separation /Spot /DeviceCMYK 102 0 R]',
        '[/Indexed [/CalRGB <</WhitePoint[0.9505 1 1.089]>>] 0 <FF0000>]',
        '[/DeviceGray 0]',
      ]);
    }),
  );

  it(
    'makes one space for each space and resources it replaces in',
    inside(() => {
      const { resources, read, space } = fixture();
      const defaults = new DefaultColorSpaces(read);
      const indexed = space('S0');
      expect(defaults.painted(indexed, resources)).toBe(defaults.painted(indexed, resources));
      expect(defaults.painted(indexed, resources)).not.toBe(indexed);
    }),
  );
});

describe('colour space families', () => {
  it('gives every family of ISO 32000-1:2008, 8.6.3, Table 62, written as a name or first in an array, and none for a longer name', () => {
    const families = ['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'CalGray', 'CalRGB', 'Lab', 'ICCBased', 'Indexed', 'Pattern', 'Separation', 'DeviceN'];
    const names = [...families, 'SeparationX', 'n'.repeat(1000)].map((family): PdfObject => ({ kind: 'name', bytes: latin1Bytes(family) }));
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? names[value.objectNumber - 1] : value);
    const known = [...families, undefined, undefined];
    expect(names.map(name => colorSpaceFamily(read, name))).toStrictEqual(known);
    expect(names.map((_, index) => colorSpaceFamily(read, pdfArray([pdfReference(index + 1, 0)])))).toStrictEqual(known);
  });
});

describe('component ranges', () => {
  it(
    'gives each component its range: device and spot components 0 to 1, Lab and ICCBased from Range, Indexed 0 to hival',
    inside(() => {
      const { read, space } = fixture();
      expect([
        componentRanges(read, pdfName('DeviceCMYK')),
        componentRanges(read, space('S2')),
        componentRanges(read, space('S0')),
        componentRanges(read, space('S9')),
        componentRanges(read, pdfName('Pattern')),
      ]).toStrictEqual([[0, 1, 0, 1, 0, 1, 0, 1], [0, 1], [0, 1], [0, 1, -0.5, 0.5, 0, 2], undefined]);
    }),
  );
});

// A PDF array of the numbers, integers where they are whole.
const numbers = (values: ReadonlyArray<number>) => pdfArray(values.map(value => (Number.isInteger(value) ? pdfInteger(value) : pdfReal(value))));
// A dictionary of the entries, keyed by name.
const dictionary = (entries: Readonly<Record<string, PdfDirectObject>>) =>
  new PdfDictionaryEntries(Object.entries(entries).map(([key, value]) => [pdfName(key).bytes, value]));

describe('component count', () => {
  // Objects 4 and 2 are ICCBased profiles of 4 and 2 components, each with a Range.
  const profile = (components: number): PdfObject => ({
    kind: 'stream',
    dictionary: dictionary({ N: pdfInteger(components), Range: numbers([0, 1, -0.5, 0.5, 0, 2, 0, 1].slice(0, components * 2)) }),
    data: new Uint8Array(),
  });
  const profiles = new Map([4, 2].map(components => [components, profile(components)]));
  const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? profiles.get(value.objectNumber) : value);
  const white = { WhitePoint: numbers([0.9505, 1, 1.089]) };
  // Spaces each giving a different count or none.
  const spaces: ReadonlyArray<PdfObject> = [
    pdfName('DeviceGray'),
    pdfArray([pdfName('CalRGB'), pdfDictionary(dictionary(white))]),
    pdfName('DeviceCMYK'),
    pdfArray([pdfName('Separation'), pdfName('Spot'), pdfName('DeviceGray'), pdfDictionary(dictionary({}))]),
    pdfArray([pdfName('DeviceN'), pdfArray([pdfName('A'), pdfName('B')]), pdfName('DeviceRGB'), pdfDictionary(dictionary({}))]),
    pdfArray([pdfName('DeviceN'), pdfArray([]), pdfName('DeviceRGB'), pdfDictionary(dictionary({}))]),
    pdfArray([pdfName('Lab'), pdfDictionary(dictionary({ ...white, Range: numbers([-50, 50, -20, 80]) }))]),
    pdfArray([pdfName('Lab')]),
    pdfArray([pdfName('ICCBased'), pdfReference(4, 0)]),
    pdfArray([pdfName('ICCBased'), pdfReference(2, 0)]),
    pdfArray([pdfName('Indexed'), pdfName('DeviceRGB'), pdfInteger(3), pdfName('X')]),
    pdfArray([pdfName('Indexed'), pdfName('DeviceRGB'), pdfInteger(-1), pdfName('X')]),
    pdfName('Pattern'),
    pdfName('Unknown'),
  ];

  it('counts the components componentRanges gives each space', () => {
    const counts = spaces.map(space => componentCount(read, space));
    expect(counts).toStrictEqual([1, 3, 4, 1, 2, undefined, 3, 3, 4, undefined, 1, undefined, undefined, undefined]);
    expect(counts).toStrictEqual(spaces.map(space => componentRanges(read, space)?.length).map(length => (length === undefined ? undefined : length / 2)));
  });

  // A Range one number short or one over is as unusable as one of 100,000, and gives the default its table states.
  it.each([
    ['ICCBased', 3, [0, 1, 0, 1, 0, 1], 5],
    ['ICCBased', 3, [0, 1, 0, 1, 0, 1], 7],
    ['Lab', 1, [0, 100, -100, 100, -100, 100], 3],
    ['Lab', 1, [0, 100, -100, 100, -100, 100], 5],
  ] as const)('gives the default ranges of an %s space, N %i, without reading an item of a Range of another length', (family, count, ranges, length) => {
    const range = numbers(Array.from({ length }, (_, index) => index + 7));
    const entries = dictionary({ N: pdfInteger(count), Range: range });
    const parameter: PdfObject = family === 'Lab' ? { kind: 'dictionary', entries } : { kind: 'stream', dictionary: entries, data: new Uint8Array() };
    const items = new Set<PdfObject | undefined>(range.items);
    let itemsRead = 0;
    const counting = (value: PdfObject | undefined): PdfObject | undefined => {
      itemsRead += items.has(value) ? 1 : 0;
      return value?.kind === 'reference' ? parameter : value;
    };
    expect([componentRanges(counting, pdfArray([pdfName(family), pdfReference(9, 0)])), itemsRead]).toStrictEqual([ranges, 0]);
  });

  it(
    'reads neither the Range of an ICCBased space nor the dictionary of a Lab space',
    inside(() => {
      const document = fixture();
      const followed: Array<PdfObject | undefined> = [];
      const reading = (value: PdfObject | undefined): PdfObject | undefined => {
        followed.push(value);
        return document.read(value);
      };
      // S9 is [/ICCBased 104 0 R], whose profile has N 3 and a Range, and object 101 an array, which a Lab dictionary would refuse.
      expect([componentCount(reading, document.space('S9')), followed.map(value => (value === undefined ? 'undefined' : written(value)))]).toStrictEqual([
        3,
        ['/ICCBased', '104 0 R', '3'],
      ]);
      followed.length = 0;
      expect([
        componentCount(reading, pdfArray([pdfName('Lab'), pdfReference(101, 0)])),
        followed.map(value => (value === undefined ? 'undefined' : written(value))),
      ]).toStrictEqual([3, ['/Lab']]);
    }),
  );
});

describe('indexed palettes', () => {
  it(
    'reads an index through its palette, scaled to the range of each base component',
    inside(() => {
      const lookup = palettes();
      // ISO 32000-1:2008, 8.6.6.3: each byte "shall be scaled to the range of the corresponding colour component in the base colour space; that is, 0 corresponds to the minimum value in the range for that component, and 255 corresponds to the maximum".
      expect([lookup('S4', 1), lookup('S5', 1), lookup('S4', 0), lookup('S6', 0), lookup('S7', 1)]).toStrictEqual([
        [1, 128 / 255, 0],
        [0, 128 / 255, 1],
        [0, 0, 0],
        [0, 50, -20 + (128 / 255) * 100],
        [192 / 255],
      ]);
    }),
  );

  it(
    'reads a fractional index as the nearest entry, rounding a half up, and an index from -1 to 0 as entry 0, as renderers paint them, and none below -1',
    inside(() => {
      const lookup = palettes();
      // Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 agree on each of these down to -1.49; Poppler truncates the index plus 0.5 toward 0 and paints black below entry 0, from -1.5.
      expect([
        lookup('S4', 0.49),
        lookup('S4', 0.5),
        lookup('S4', 1.4),
        lookup('S4', -0.3),
        lookup('S4', -1),
        lookup('S4', -1.01),
        lookup('S4', -2),
      ]).toStrictEqual([[0, 0, 0], [1, 128 / 255, 0], [1, 128 / 255, 0], [0, 0, 0], [0, 0, 0], undefined, undefined]);
    }),
  );

  it(
    'gives no colour for an index that rounds past hival, a hival past 255 or written as a real, or a palette too short for its hival, whichever entry is asked',
    inside(() => {
      const lookup = palettes();
      // 8.6.6.3 adjusts an index past hival "to the nearest value within that range", as Ghostscript 10.05.1 and MuPDF 1.25.1 paint it, but Poppler 25.03 paints black. 8.6.6.3 also says "hival shall be no greater than 255". The palette of S8 holds 5 bytes, one short of the second entry, and Poppler 25.03 refuses the whole palette.
      // 8.6.6.3: hival "shall be an integer"; Poppler 25.03 refuses a real one and paints black.
      expect([
        lookup('S4', 1.49),
        lookup('S4', 1.5),
        lookup('S4', Number.NaN),
        lookup('S10', 255),
        lookup('S8', 1),
        lookup('S8', 0),
        lookup('S11', 0),
        lookup('S0', 0),
      ]).toStrictEqual([[1, 128 / 255, 0], undefined, undefined, undefined, undefined, undefined, undefined, [0]]);
    }),
  );
});

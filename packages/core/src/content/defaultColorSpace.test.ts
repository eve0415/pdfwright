import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { dictionaryOf } from '../font/fontValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { componentRanges, DefaultColorSpaces, IndexedPalettes } from './defaultColorSpace.ts';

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
const written = (space: PdfObject | undefined): string => (space === undefined ? 'undefined' : latin1Text(serializeObject(space, { fractionDigits: 5 })));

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

import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TextPlates } from './plates.ts';

import { describe, expect, it } from 'vitest';

import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';
import { ALL_PLATES, blendedPlates, glyphPlates, PROCESS_PLATES, THE_PAGE } from './plates.ts';

const FONT = '/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
const STATES = '/ExtGState<</Over<</OP true/op true/OPM 1>>/Multiply<</BM/Multiply>>/Screen<</BM/Screen>>>>';
const [K, M, C] = [0b1000, 0b0010, 0b0001];
const SPOT = 0b10_0000;

// Plates that every renderer replaces where it changes them, unless `changes` says more.
const plates = (inks: number, replaces: number, changes = replaces, mixes = false): TextPlates => ({ inks, replaces, changes, mixes });

// The plates of each string the content of a page shows with a cover handler.
const platesOf = (
  content: string,
  resources = '',
  { objects = [], entries = '' }: { objects?: ReadonlyArray<TestObject>; entries?: string } = {},
): Array<TextPlates | undefined> => {
  const internals = textPdf({ pages: [{ content, resources: `${FONT}${STATES}${resources}`, entries }], objects });
  const shown: Array<TextPlates | undefined> = [];
  inOperation(() =>
    interpretPage(internals, 0, {
      cover: () => undefined,
      text: event => {
        shown.push(event.plates);
      },
    }),
  );
  return shown;
};

const icc = (number: number, components: number): TestObject => ({ number, body: streamBody(`/N ${String(components)}`, '') });

const TINT = '<</FunctionType 2/Domain[0 1]/N 1>>';

describe('the plates of text', () => {
  it('are those its render mode fills and strokes, each under its own overprint flag', () => {
    const shown = [0, 1, 2, 3].map(mode => `${String(mode)} Tr (A) Tj`).join(' ');
    expect(platesOf(`1 0 0 0 K 0 0 0 1 k BT /F 9 Tf ${shown} /Over gs ${shown} ET`)).toStrictEqual([
      plates(K, ALL_PLATES),
      plates(C, ALL_PLATES),
      plates(C | K, ALL_PLATES),
      plates(THE_PAGE, 0),
      plates(K, K),
      plates(C, C),
      // Neither plate is replaced by both paints.
      plates(C | K, 0, C | K),
      plates(THE_PAGE, 0),
    ]);
  });

  // ISO 32000-1:2008, 8.6.5.6: a Default space takes the place of a device space, and converts its colours to inks that are not known.
  it('are every process plate where a Default space replaces DeviceGray or DeviceCMYK, in the resources of the text or of what draws it', () => {
    const text = 'BT /F 9 Tf 0 g (A) Tj 0 0 0 1 k (A) Tj ET';
    const form = { number: 112, body: streamBody(`/Subtype/Form/BBox[0 0 9 9]/Resources<<${FONT}>>`, text) };
    const inks = (spaces: string): Array<number | undefined> =>
      platesOf(`${text} /Fm Do`, `/ColorSpace<<${spaces}>>/XObject<</Fm 112 0 R>>`, { objects: [icc(110, 1), icc(111, 4), form] }).map(shown => shown?.inks);
    expect([inks(''), inks('/DefaultGray[/ICCBased 110 0 R]'), inks('/DefaultCMYK[/ICCBased 111 0 R]')]).toStrictEqual([
      [K, K, K, K],
      [PROCESS_PLATES, K, PROCESS_PLATES, K],
      [K, PROCESS_PLATES, K, PROCESS_PLATES],
    ]);
  });

  it('are told apart for 26 spot colorants, and taken as one plate that no overprinting paint replaces for any further one and for a name past 127 bytes', () => {
    const spaces = [...Array.from({ length: 27 }, (_, index) => `S${String(index)}`), 'L'.repeat(127), 'L'.repeat(128)];
    const names = spaces.map((name, index) => `/C${String(index)}[/Separation/${name}/DeviceGray${TINT}]`).join('');
    const shown = (order: ReadonlyArray<number>): Array<TextPlates | undefined> =>
      platesOf(`/Over gs BT /F 9 Tf ${order.map(index => `/C${String(index)} cs (A) Tj`).join(' ')} ET`, `/ColorSpace<<${names}>>`);
    const other = plates(0b1_0000, 0, 0b1_0000);
    const own = Array.from({ length: 26 }, (_, index) => plates(1 << (5 + index), 1 << (5 + index)));
    expect(shown(Array.from({ length: 27 }, (_, index) => index))).toStrictEqual([...own, other]);
    expect(shown([27, 28, 27])).toStrictEqual([own[0], other, own[0]]);
  });

  // ISO 32000-1:2008, 8.6.7 and 11.7.4.5, Table 149, where Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 differ.
  it('change more than they surely replace where renderers differ on an overprinting colour', () => {
    const spaces = `/ColorSpace<</Icc[/ICCBased 110 0 R]/IndexedSpot[/Indexed[/Separation/Varnish/DeviceGray${TINT}]0<FF>]/All[/Separation/All/DeviceGray${TINT}]>>`;
    const shown = ['0 0 0 1 k', '/Icc cs 0 0 0 1 sc', '/IndexedSpot cs 0 sc', '/All cs 1 sc'].map(colour => `${colour} (A) Tj`).join(' ');
    expect(platesOf(`/Over gs BT /F 9 Tf ${shown} ET`, spaces, { objects: [icc(110, 4)] })).toStrictEqual([
      plates(K, K),
      plates(PROCESS_PLATES, K, PROCESS_PLATES),
      plates(SPOT, 0, PROCESS_PLATES | SPOT),
      plates(ALL_PLATES, 0, ALL_PLATES),
    ]);
  });

  it('are the process plates a paint of no ink changes, where it leaves a gap, and the page alone where it changes none', () => {
    expect([
      glyphPlates([plates(0, ALL_PLATES)]),
      glyphPlates([plates(0, SPOT)]),
      glyphPlates([plates(0, 0)]),
      glyphPlates([plates(0, ALL_PLATES), plates(SPOT, SPOT)]),
      glyphPlates([plates(0, 0), plates(0, 0, 0, true)]),
    ]).toStrictEqual([
      plates(PROCESS_PLATES, ALL_PLATES),
      plates(SPOT, SPOT),
      plates(THE_PAGE, 0),
      plates(SPOT, SPOT, ALL_PLATES),
      plates(THE_PAGE, 0, 0, true),
    ]);
  });

  // ISO 32000-1:2008, 11.3.5, with a source colour of no ink on a plate that the paint replaces, and of the backdrop on one that it overprints (11.7.4.5): what each mode makes of ink below text that has black, erases magenta, and erases cyan in some renderers alone.
  it.each([
    [['Normal'], K | M | C, false],
    [['Multiply', 'ColorBurn'], ~M, false],
    [['Darken'], K, false],
    [['Lighten'], K | M | C, true],
    [['Screen', 'Overlay', 'ColorDodge', 'HardLight', 'SoftLight', 'Difference', 'Exclusion'], ALL_PLATES, true],
    [['Hue', 'Saturation', 'Color', 'Luminosity'], ALL_PLATES, true],
  ])('in the modes %j change the plates %i', (modes, changes, mixes) => {
    const text = plates(K, K | M, K | M | C);
    expect(modes.map(mode => blendedPlates(mode, text))).toStrictEqual(modes.map(() => plates(K, (K | M) & changes, changes, mixes)));
  });

  it('are those the blend mode in force leaves, in a form too, and the page alone for white in Multiply', () => {
    const shown = 'BT /F 9 Tf 0 0 0 1 k (A) Tj 0 0 0 0 k (A) Tj ET';
    const form = { number: 112, body: streamBody(`/Subtype/Form/BBox[0 0 9 9]/Resources<<${FONT}>>`, shown) };
    expect(platesOf(`/Multiply gs ${shown} /Fm Do /Screen gs ${shown}`, '/XObject<</Fm 112 0 R>>', { objects: [form] })).toStrictEqual([
      plates(K, K),
      plates(THE_PAGE, 0),
      plates(K, K),
      plates(THE_PAGE, 0),
      plates(K, ALL_PLATES, ALL_PLATES, true),
      plates(PROCESS_PLATES, ALL_PLATES, ALL_PLATES, true),
    ]);
  });

  // Text that changes no plate of a group can still give the group its shape.
  it('are every process plate for text of no ink in a group that is isolated, and the page alone for text that is not painted', () => {
    const shown = 'BT /F 9 Tf /Multiply gs 0 0 0 0 k (A) Tj 3 Tr (A) Tj ET';
    const form = (number: number, attributes: string): TestObject => ({
      number,
      body: streamBody(`/Subtype/Form/BBox[0 0 9 9]/Resources<<${FONT}${STATES}>>/Group<</S/Transparency${attributes}>>`, shown),
    });
    const objects = [form(112, '/I true'), form(113, '')];
    expect(platesOf('/Isolated Do /Group Do', '/XObject<</Isolated 112 0 R/Group 113 0 R>>', { objects })).toStrictEqual([
      plates(PROCESS_PLATES, 0),
      plates(THE_PAGE, 0),
      plates(THE_PAGE, 0),
      plates(THE_PAGE, 0),
    ]);
  });

  it('are those of a spot colorant with the process plates changed too on a page that blends in DeviceRGB', () => {
    const colours = `/ColorSpace<</Varnish[/Separation/Varnish/DeviceGray${TINT}]>>`;
    const shown = (space: string): Array<TextPlates | undefined> =>
      platesOf('/Over gs BT /F 9 Tf /Varnish cs 1 sc (A) Tj 0 0 0 1 k (A) Tj ET', colours, { entries: `/Group<</S/Transparency/CS${space}>>` });
    expect([shown('/DeviceRGB'), shown('/DeviceCMYK')]).toStrictEqual([
      [plates(SPOT, SPOT, PROCESS_PLATES | SPOT), plates(K, K)],
      [plates(SPOT, SPOT), plates(K, K)],
    ]);
  });
});

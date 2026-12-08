import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { ColorantName } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// Drawn at 72 pixels per inch, the 4 by 2 point CropBox is 4 by 2 pixels.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

interface Outcome {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<RenderWarning>;
}

// The page painted green, then filled by `content` with the colour spaces `spaces` as resources.
const outcome = (content: string, spaces: string, omitColorants?: ReadonlyArray<ColorantName>, objects: ReadonlyArray<TestObject> = []): Outcome => {
  const bytes = textPdfBytes({
    pages: [{ content: `0 1 0 rg 0 0 4 2 re f ${content}`, resources: `/ColorSpace<<${spaces}>>`, entries: '/CropBox[0 0 4 2]' }],
    objects,
  });
  const page = renderPage(loadDocument(bytes), 0, omitColorants === undefined ? { size: PPI_72 } : { size: PPI_72, omitColorants });
  return { rgba: [...page.rgba], warnings: page.warnings };
};

// Every pixel of the 4 by 2 page in the opaque colour `rgb`.
const uniform = (rgb: readonly [number, number, number]): Array<number> => Array.from({ length: 8 }, () => [...rgb, 255]).flat();

// Columns 0 and 1 in `left` and columns 2 and 3 in `right`, each opaque, on both rows.
const halves = (left: readonly [number, number, number], right: readonly [number, number, number]): Array<number> =>
  Array.from({ length: 8 }, (_, index) => [...(index % 4 < 2 ? left : right), 255]).flat();

const GREEN = [0, 255, 0] as const;

// ISO 32000-1:2008, 7.10.5: a PostScript calculator function over `domain` giving three outputs in 0 to 1.
const calculator = (domain: string, program: string): string =>
  `<</FunctionType 4/Domain[${domain}]/Range[0 1 0 1 0 1]/Length ${String(program.length)}>>\nstream\n${program}\nendstream`;
// Three inputs (a, b, c) giving the DeviceRGB colour (1 − a, 1 − b, 1 − c), each output depending on one input alone.
const THREE = calculator('0 1 0 1 0 1', '{ 1 exch sub 3 1 roll 1 exch sub 3 1 roll 1 exch sub 3 1 roll }');
// Two inputs (a, b) giving (1 − a, 1 − b, 1 − b), over the Domain `domain`.
const two = (domain = '0 1 0 1'): string => calculator(domain, '{ 1 exch sub exch 1 exch sub exch dup }');

// At tints 0.6, 0.4 and 0.2 the three-input space gives (0.4, 0.6, 0.8), so (102, 153, 204); at 0.6 and 0.4 the two-input space gives (0.4, 0.6, 0.6), so (102, 153, 153).
const DRAWN_THREE = [102, 153, 204] as const;
const DRAWN_TWO = [102, 153, 153] as const;

// The attributes of an NChannel space whose Process dictionary has the ColorSpace `space` and the Components `components`.
const process = (space: string, components: string): string => `<</Subtype/NChannel/Process<</ColorSpace ${space}/Components[${components}]>>>>`;
const RGB = '/Red/Green/Blue';
const CMYK = '/Cyan/Magenta/Yellow/Black';
// An ICCBased stream of `n` components with no profile data, which only its N describes here.
const icc = (number: number, n: number): TestObject => ({ number, body: streamBody(`/N ${String(n)}`, '') });
// An object whose body cannot be parsed, so that reading it fails.
const unparseable = (number: number): TestObject => ({ number, body: '<< garbage' });

describe('DeviceN spaces whose components are all named', () => {
  it('leaves out a space whose every component is named and draws one whose components are not', () => {
    const spaces = '/N0[/DeviceN[/Spot/Other]/DeviceRGB 100 0 R]/N1[/DeviceN[/Third/Fourth]/DeviceRGB 100 0 R]';
    const objects = [{ number: 100, body: two() }];
    const content = '/N0 cs 0.6 0.4 scn 0 0 2 2 re f /N1 cs 0.6 0.4 scn 2 0 2 2 re f';
    expect(outcome(content, spaces, ['Spot', 'Other'], objects)).toStrictEqual({ rgba: halves(GREEN, DRAWN_TWO), warnings: [] });
    expect(outcome(content, spaces, undefined, objects)).toStrictEqual({ rgba: halves(DRAWN_TWO, DRAWN_TWO), warnings: [] });
  });

  it('leaves out a space whose every component other than None is named', () => {
    const spaces = '/N[/DeviceN[/Spot/Other/None]/DeviceRGB 100 0 R]';
    const objects = [{ number: 100, body: THREE }];
    expect(outcome('/N cs 0.6 0.4 0.2 scn 0 0 4 2 re f', spaces, ['Spot', 'Other'], objects)).toStrictEqual({ rgba: uniform(GREEN), warnings: [] });
  });

  it('never counts a component named All as named', () => {
    // ISO 32000-1:2008, 8.6.6.5 does not allow All in a DeviceN space, so naming it leaves Spot alone named, and the space is drawn with Spot at 0.
    const spaces = '/N[/DeviceN[/Spot/All]/DeviceRGB 100 0 R]';
    const objects = [{ number: 100, body: two() }];
    expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaces, ['Spot', 'All'], objects)).toStrictEqual({ rgba: uniform([255, 153, 153]), warnings: [] });
  });
});

describe('DeviceN spaces only some of whose components are named', () => {
  const spaces = '/N[/DeviceN[/Spot/Other/None]/DeviceRGB 100 0 R]';
  const objects = [{ number: 100, body: THREE }];

  it.each([
    ['Spot', [255, 153, 204]],
    ['Other', [102, 255, 204]],
  ] as const)('draws the colour the tint transform gives with %s at 0 and the other components as given', (name, rgb) => {
    // Naming a component sets its tint to 0 before the transform, which leaves the None component's 0.2 as it is: (1 − 0, 0.6, 0.8) or (0.4, 1 − 0, 0.8).
    expect(outcome('/N cs 0.6 0.4 0.2 scn 0 0 4 2 re f', spaces, [name], objects)).toStrictEqual({ rgba: uniform(rgb), warnings: [] });
    expect(outcome('/N cs 0.6 0.4 0.2 scn 0 0 4 2 re f', spaces, undefined, objects)).toStrictEqual({ rgba: uniform(DRAWN_THREE), warnings: [] });
  });

  it('sets the tint of every named component to 0 and keeps the unnamed one', () => {
    // Spot and Other at 0 and Third at 0.2 give (1, 1, 0.8).
    const three = '/N[/DeviceN[/Spot/Other/Third]/DeviceRGB 100 0 R]';
    expect(outcome('/N cs 0.6 0.4 0.2 scn 0 0 4 2 re f', three, ['Spot', 'Other'], objects)).toStrictEqual({ rgba: uniform([255, 255, 204]), warnings: [] });
  });

  describe('NChannel spaces', () => {
    it('draws a space whose RGB Process lists the named component as written, with one warning naming it, and zeroes a named component the Process does not list', () => {
      // N1 lists Red as a component of DeviceRGB, whose values are in their natural form (ISO 32000-1:2008, 8.6.6.5), so 0 would be full red; N2's Varnish is a spot colorant, which 0 leaves out.
      const both = `/N1[/DeviceN[/Red/Spot]/DeviceRGB 100 0 R ${process('/DeviceRGB', RGB)}]/N2[/DeviceN[/Varnish/Spot]/DeviceRGB 100 0 R ${process('/DeviceRGB', RGB)}]`;
      const content = '/N1 cs 0.6 0.4 scn 0 0 1 2 re f /N2 cs 0.6 0.4 scn 2 0 2 2 re f /N1 cs 0.6 0.4 scn 1 0 1 2 re f';
      const detail: unknown = expect.stringMatching(/\/N1\b.*Red|Red.*\/N1\b/u);
      expect(outcome(content, both, ['Red', 'Varnish'], [{ number: 100, body: two() }])).toStrictEqual({
        rgba: halves(DRAWN_TWO, [255, 153, 153]),
        warnings: [{ kind: 'colorant-not-omitted', detail }],
      });
    });

    it.each([
      ['DeviceRGB as a name', '/DeviceRGB', []],
      ['DeviceGray as a name', '/DeviceGray', []],
      ['an array of DeviceCMYK and more', '[/DeviceCMYK/DeviceCMYK]', []],
      ['an array of DeviceRGB alone', '[/DeviceRGB]', []],
      ['an ICCBased space whose N is 3', '[/ICCBased 101 0 R]', [icc(101, 3)]],
      ['a CalCMYK space whose second item is a stream with N 4', '[/CalCMYK 101 0 R]', [icc(101, 4)]],
    ] as const)('draws a space as written, with a warning, when its Process ColorSpace listing the named component is %s', (_name, space, extra) => {
      const spaceList = `/N[/DeviceN[/Cyan/Spot]/DeviceRGB 100 0 R ${process(space, CMYK)}]`;
      const page = outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, ['Cyan'], [{ number: 100, body: two() }, ...extra]);
      expect(page.rgba).toStrictEqual(uniform(DRAWN_TWO));
      expect(page.warnings.map(warning => warning.kind)).toStrictEqual(['colorant-not-omitted']);
    });

    it.each([
      ['DeviceCMYK as a name', '/DeviceCMYK', []],
      ['an array of DeviceCMYK alone', '[/DeviceCMYK]', []],
      ['an ICCBased space whose N is 4', '[/ICCBased 101 0 R]', [icc(101, 4)]],
    ] as const)('draws a space whose Process ColorSpace is %s with the named process component at 0', (_name, space, extra) => {
      const spaceList = `/N[/DeviceN[/Cyan/Spot]/DeviceRGB 100 0 R ${process(space, CMYK)}]`;
      expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, ['Cyan'], [{ number: 100, body: two() }, ...extra])).toStrictEqual({
        rgba: uniform([255, 153, 153]),
        warnings: [],
      });
    });

    it.each([
      ['four names, which it reads', CMYK, [255, 153, 153], 0],
      ['five names, which it does not', `${CMYK}/Orange`, DRAWN_TWO, 1],
    ] as const)('decides by a CMYK Process whose Components has %s', (_case, components, rgb, warned) => {
      // With four names Cyan is a CMYK process component, which 0 leaves out; Components longer than 4 is not read.
      const spaceList = `/N[/DeviceN[/Cyan/Spot]/DeviceRGB 100 0 R ${process('/DeviceCMYK', components)}]`;
      const detail: unknown = expect.stringMatching(/no Components of at most 4 names/u);
      expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, ['Cyan'], [{ number: 100, body: two() }])).toStrictEqual({
        rgba: uniform(rgb),
        warnings: Array.from({ length: warned }, () => ({ kind: 'colorant-not-omitted', detail })),
      });
    });

    it.each([
      ['its attributes are an object that cannot be parsed', '101 0 R', /attributes dictionary cannot be read/u],
      ['its Subtype is an object that cannot be parsed', '<</Subtype 101 0 R/Process<</ColorSpace/DeviceCMYK/Components[/Cyan]>>>>', /Subtype cannot be read/u],
      ['its Process is a number', '<</Subtype/NChannel/Process 5>>', /Process dictionary cannot be read/u],
      ['its Process is an object that cannot be parsed', '<</Subtype/NChannel/Process 101 0 R>>', /Process dictionary cannot be read/u],
      ['its Components is a name', '<</Subtype/NChannel/Process<</ColorSpace/DeviceCMYK/Components/Cyan>>>>', /no Components of at most 4 names/u],
      ['its Components holds a number', process('/DeviceCMYK', '/Cyan 5'), /no Components of at most 4 names/u],
      ['its Process has no ColorSpace', '<</Subtype/NChannel/Process<</Components[/Cyan]>>>>', /ColorSpace cannot be read/u],
      ['its Process ColorSpace is an object that cannot be parsed', process('101 0 R', CMYK), /ColorSpace cannot be read/u],
    ] as const)('draws a space as written, with a warning saying why, when %s', (_case, attributes, reason) => {
      // Object 101 cannot be parsed, and each Process ColorSpace that is given and readable is DeviceCMYK, in which Cyan at 0 would be left out.
      const spaceList = `/N[/DeviceN[/Cyan/Spot]/DeviceRGB 100 0 R ${attributes}]`;
      const objects = [{ number: 100, body: two() }, unparseable(101)];
      const detail: unknown = expect.stringMatching(reason);
      expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, ['Cyan'], objects)).toStrictEqual({
        rgba: uniform(DRAWN_TWO),
        warnings: [{ kind: 'colorant-not-omitted', detail }],
      });
      // The attributes are read only for a space left out in part.
      expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, undefined, objects)).toStrictEqual({ rgba: uniform(DRAWN_TWO), warnings: [] });
    });

    it.each([
      ['DeviceN', '/Subtype/DeviceN'],
      ['absent', ''],
    ] as const)('zeroes a named component that the Process lists when the Subtype is %s, since only NChannel gives process components', (_case, subtype) => {
      const spaceList = `/N[/DeviceN[/Red/Spot]/DeviceRGB 100 0 R<<${subtype}/Process<</ColorSpace/DeviceRGB/Components[${RGB}]>>>>]`;
      expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, ['Red'], [{ number: 100, body: two() }])).toStrictEqual({
        rgba: uniform([255, 153, 153]),
        warnings: [],
      });
    });

    it('zeroes a named spot component of a space whose RGB Process lists a component that is not named', () => {
      // Red is a process component but is not named, so only Spot is set to 0: (0.4, 1, 1).
      const spaceList = `/N[/DeviceN[/Red/Spot]/DeviceRGB 100 0 R ${process('/DeviceRGB', RGB)}]`;
      expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, ['Spot'], [{ number: 100, body: two() }])).toStrictEqual({
        rgba: uniform([102, 255, 255]),
        warnings: [],
      });
    });

    it('draws a space as written, with a warning, when its RGB Process lists a named component of 127 bytes, the longest name', () => {
      const long = 'L'.repeat(127);
      const spaceList = `/N[/DeviceN[/${long}/Spot]/DeviceRGB 100 0 R ${process('/DeviceRGB', `/${long}/Green/Blue`)}]`;
      const detail: unknown = expect.stringMatching(/Process dictionary lists L/u);
      expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, [long], [{ number: 100, body: two() }])).toStrictEqual({
        rgba: uniform(DRAWN_TWO),
        warnings: [{ kind: 'colorant-not-omitted', detail }],
      });
    });

    it('decides from the length of Components alone, so a Components array larger than the kept colour spaces may count draws the space as written, with a warning', () => {
      // 110,000 names would count about 17 MiB, more than the 16 MiB the colour resolver's kept spaces may count, were the attributes read whole; the array is longer than 4, so the space is drawn as written.
      const bytes = textPdfBytes({
        pages: [
          {
            content: '0 1 0 rg 0 0 4 2 re f /N cs 0.6 0.4 scn 0 0 4 2 re f',
            resources: '/ColorSpace<</N[/DeviceN[/Spot/Other]/DeviceRGB 100 0 R 101 0 R]>>',
            entries: '/CropBox[0 0 4 2]',
          },
        ],
        objects: [
          { number: 100, body: two() },
          { number: 101, body: `<</Subtype/NChannel/Process<</ColorSpace/DeviceCMYK/Components[${'/P '.repeat(110_000)}]>>>>` },
        ],
      });
      const page = renderPage(loadDocument(bytes, { maxObjectValues: 200_000 }), 0, { size: PPI_72, omitColorants: ['Spot'] });
      expect([...page.rgba]).toStrictEqual(uniform(DRAWN_TWO));
      expect(page.warnings.map(warning => warning.kind)).toStrictEqual(['colorant-not-omitted']);
    });

    it('zeroes a named component of an NChannel space with no Process dictionary', () => {
      // ISO 32000-1:2008, 8.6.6.5: "Any component not specified in the process dictionary shall be considered to be a spot colorant".
      const spaceList = '/N[/DeviceN[/Red/Spot]/DeviceRGB 100 0 R<</Subtype/NChannel>>]';
      expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaceList, ['Red'], [{ number: 100, body: two() }])).toStrictEqual({
        rgba: uniform([255, 153, 153]),
        warnings: [],
      });
    });
  });

  it.each([
    [['Spot'], 'a space one of whose components is named', ['colorant-not-omitted']],
    [['Third'], 'a space none of whose components is named', []],
  ] as const)('reads attributes that are not a dictionary, and so draws as written with a warning, for %j only in %s', (names, _case, kinds) => {
    const page = outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', '/N[/DeviceN[/Spot/Other]/DeviceRGB 100 0 R[1]]', names, [{ number: 100, body: two() }]);
    expect(page.rgba).toStrictEqual(uniform(DRAWN_TWO));
    expect(page.warnings.map(warning => warning.kind)).toStrictEqual(kinds);
  });

  it("leaves a tint transform's Domain of fewer than two numbers for each component to the function, drawn as without the option", () => {
    // A Domain of two numbers gives the function one input, so evaluating it with two fails and paints black, whether or not Spot's minimum of 0.2 is read; a Domain of an odd count of numbers builds no function at all.
    const spaces = '/N[/DeviceN[/Spot/Other]/DeviceRGB 100 0 R]';
    const objects = [{ number: 100, body: two('0.2 1') }];
    const detail: unknown = expect.stringMatching(/input dimension mismatch/u);
    const drawn = { rgba: uniform([0, 0, 0]), warnings: [{ kind: 'tint-transform-failed', detail }] };
    expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaces, ['Spot'], objects)).toStrictEqual(drawn);
    expect(outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', spaces, undefined, objects)).toStrictEqual(drawn);
  });

  it.each([
    ['Spot', 'its minimum is above 0', uniform(DRAWN_TWO), ['colorant-not-omitted']],
    ['Other', 'the minimum of another component is above 0', uniform([102, 255, 255]), []],
  ] as const)("decides by the tint transform's Domain for a named %s when %s", (name, _case, rgba, kinds) => {
    // Domain gives Spot a minimum of 0.2, to which 0 would be clipped (ISO 32000-1:2008, 7.10.1); Other's minimum is 0, so Other at 0 gives (0.4, 1, 1).
    const page = outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', '/N[/DeviceN[/Spot/Other]/DeviceRGB 100 0 R]', [name], [{ number: 100, body: two('0.2 1 0 1') }]);
    expect(page.rgba).toStrictEqual(rgba);
    expect(page.warnings.map(warning => warning.kind)).toStrictEqual(kinds);
  });

  it.each([
    ['the maximum is 0', '-1 0 0 1', [255, 153, 153], []],
    ['the maximum is below 0', '-1 -0.5 0 1', [255, 153, 153], ['colorant-not-omitted']],
  ] as const)("decides by the tint transform's Domain for a named Spot when %s", (_case, domain, rgb, kinds) => {
    // Spot's tint of 0.6 is clipped to the Domain's maximum of 0 or -0.5 (ISO 32000-1:2008, 7.10.1), so its output 1 - t passes 1 and is clipped to the Range, as it is at 0: the pixels are those drawn without the option either way, and only a Domain that does not contain 0 is warned of.
    const page = outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', '/N[/DeviceN[/Spot/Other]/DeviceRGB 100 0 R]', ['Spot'], [{ number: 100, body: two(domain) }]);
    expect(page.rgba).toStrictEqual(uniform(rgb));
    expect(page.warnings.map(warning => warning.kind)).toStrictEqual(kinds);
    expect(
      outcome('/N cs 0.6 0.4 scn 0 0 4 2 re f', '/N[/DeviceN[/Spot/Other]/DeviceRGB 100 0 R]', undefined, [{ number: 100, body: two(domain) }]).rgba,
    ).toStrictEqual(uniform(rgb));
  });
});
